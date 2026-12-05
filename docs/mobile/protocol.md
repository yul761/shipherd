# Shipherd 手机端协议 v1

桌面 Shipherd、中转（relay）、iPhone app 三方的约定。这份文档和 [`src/shared/mobile-protocol.ts`](../../src/shared/mobile-protocol.ts)（类型、常量、校验）以及 [`src/main/mobile/mobile-crypto.ts`](../../src/main/mobile/mobile-crypto.ts)（加解密的参考实现）一起是权威版本；三处不一致时以代码和它的测试为准，并改这份文档。

`mobile-protocol.ts` 不 import 任何东西，中转和 app 可以原样拷过去用。`mobile-crypto.ts` 只依赖 `tweetnacl`（纯 JS，Node、Cloudflare Workers、React Native 上结果一样）。

原则：**手机只是方便控制，不能给 Shipherd 带来任何限制。** 中转挂了、额度用完、手机没网，桌面 Shipherd 的行为一点都不变。

## 1. 总览

```
iPhone app ──WSS──▶ 中转（Cloudflare Worker + Durable Object，一个房间一个对象）◀──WSS── 桌面 Shipherd（手机桥）
                              │
                              └──▶ APNs（中转替桌面发推送）
```

- 一次配对 = 一个**房间**（room）：一台桌面、一台手机。再配一次就是新房间，旧房间删掉。
- 中转只做三件事：认 token、把一边的密文原样转给另一边、替桌面发 APNs 推送。它**看不到任何内容**：消息端到端加密，中转手里没有密钥，也推不出密钥。
- 中转存的只有：房间 id、两边 token 的 hash、配对码的 hash 和过期时间、手机的 APNs device token、限流计数。不存消息（另一边不在线时，消息直接丢掉）。
- 推送只带不含具体内容的话（「有 1 个问题等你回答」），具体内容只走加密通道。

v1 的四类消息：

| 类 | 方向 | 消息 |
| --- | --- | --- |
| 回答提问（ask_user） | 桌面 → 手机看问题；手机 → 桌面答 | `state.questions`、`answer` / `answer_result` |
| 「现在」摘要（只读） | 桌面 → 手机 | `state.now` |
| 给 session 捎话 | 手机 → 桌面 | `send` / `send_result` |
| 推送 | 桌面 → 中转 → APNs | `POST /v1/rooms/:room/push` |

## 2. 编码约定

- 所有二进制（密钥、nonce、token、房间 id、密文）用 **不带 `=` 的 base64url**（RFC 4648 §5）。长度固定：16 字节 → 22 个字符，24 字节 → 32 个字符，32 字节 → 43 个字符。
- 时间一律是毫秒 Unix 时间戳（整数）；HTTP 和 WebSocket 里的 `retryAfter` 是秒。
- JSON 一律 UTF-8。收到多余的字段忽略；收到不认识的帧、消息种类忽略（见各节）。
- 文本长度按 JS 的 `string.length`（UTF-16 码元）算。

## 3. 配对二维码

桌面「设置 → 手机」里点「配对」后显示一个二维码，内容是：

```
shipherd://pair?v=1&relay=<中转地址>&room=<房间 id>&pk=<桌面公钥>&ps=<配对密钥>&exp=<过期时间>
```

| 参数 | 内容 |
| --- | --- |
| `v` | 协议版本，`1` |
| `relay` | 中转根地址（URL 编码）。必须是 `https://`；本机测试允许 `http://127.0.0.1`、`http://localhost`、`http://[::1]`。不能带账号密码、query、hash |
| `room` | 房间 id，16 个随机字节 |
| `pk` | 桌面这次配对新生成的 X25519 公钥，32 字节 |
| `ps` | 一次性配对密钥，32 个随机字节。**只在二维码里**，不经过中转 |
| `exp` | 过期时间，生成时 + 10 分钟（`PAIRING_TTL_MS`） |

参考实现：`buildPairUri` / `parsePairUri` / `normalizeRelayUrl`。手机扫到以后先按自己的钟检查 `exp`，过期了提示「二维码过期了，在桌面上重新生成」。

## 4. 密钥

记号：`H(label, x₁, x₂, …) = SHA-512(utf8("shipherd-mobile/v1/" + label) ‖ 0x00 ‖ x₁ ‖ 0x00 ‖ x₂ …)` 取前 32 字节（`nacl.hash` 就是 SHA-512）。参考实现 `derive`。

| 名字 | 怎么来 | 谁知道 |
| --- | --- | --- |
| 配对密钥（手机 → 桌面） | `H("pair-p2d", ps)` | 桌面、手机 |
| 配对密钥（桌面 → 手机） | `H("pair-d2p", ps)` | 桌面、手机 |
| 配对 token | `H("pair-token", ps)` | 桌面、手机；中转只拿到它的 hash |
| token 的 hash | `tokenHash(t) = H("token-hash", t)` | 中转存这个 |
| 共享密钥 | `K = nacl.box.before(对方公钥, 自己私钥)`（X25519 + HSalsa20） | 桌面、手机 |
| 设备密钥（桌面 → 手机） | `H("d2p", K, room)`（`room` 是解码后的 16 字节） | 桌面、手机 |
| 设备密钥（手机 → 桌面） | `H("p2d", K, room)` | 桌面、手机 |
| 桌面 token、手机 token | 各 32 个随机字节 | 各自；中转只存 hash |

加密：`nacl.secretbox`（XSalsa20-Poly1305），每条消息一个新的 24 字节随机 nonce。参考实现 `sealFrame` / `openFrame`：

```
帧 = { t: "m", k: "pair" | "session", n: b64url(nonce), c: b64url(secretbox(utf8(JSON 明文), nonce, key)) }
```

- `k: "pair"`：用配对密钥加的，只用于 `pair_request` / `pair_accept` / `pair_reject`。
- `k: "session"`：用设备密钥加的，其余所有消息。
- 明文（JSON 的 UTF-8）最多 44 KiB（`MAX_PLAINTEXT_BYTES`），加密、base64 之后在中转的 64 KiB 帧上限以内。
- 解不开（MAC 不对）、不是 UTF-8、不是 JSON：整帧丢掉，不回任何东西。

为什么中转做不了中间人：中转不知道 `ps`，伪造不出用配对密钥加密的 `pair_request`，也就没法把自己的公钥塞给桌面；桌面公钥在二维码里，手机直接拿到。配对之后的设备密钥来自两边的私钥，中转更推不出。

### 测试向量

输入（字节全部相同的填充）：桌面私钥 `0x01 × 32`、手机私钥 `0x02 × 32`、`ps = 0x03 × 32`、`room = 0x04 × 16`。

| 值 | base64url |
| --- | --- |
| 桌面公钥 | `pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk` |
| 手机公钥 | `zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk` |
| 配对 token `H("pair-token", ps)` | `N7s3juxwst1HIJF7ZcNhsfCjKzvCcjZDPLXicqo--5o` |
| 配对密钥 p2d | `ycy9aEW3-J08fwQeJMrYMcPgYWe4LUacPXn9PuiVG3g` |
| 配对密钥 d2p | `HOga6tz1o7qALqRAGvTV4korH8mx0WBo6PfnN2jiFoI` |
| 设备密钥 d2p | `5_lJOgr99hvBbpUhrOFT5UTfk8OFBWxDf2SvtPAI4r0` |
| 设备密钥 p2d | `0nj341-ew059MGdsiWOFII771xpxYrNjrz9OAUdfRhk` |
| `tokenHash(0x05 × 32)` | `ghbPxaACj03F9FH9ccRnL43QvDt2den7TRG_vmKjqjI` |

加密：key `0x07 × 32`、nonce `0x08 × 24`、明文 `{"v":1,"type":"sync","seq":1,"ts":1800000000000,"body":{}}` →
`c = SlhvGnvKgIZQW2Rqiixhs2PkCd-_BarWin_Nec-C6zcNRtmyjnzb32Mrh8cIPJyJxOkVjGFe_hM91l8I95eh1dzOcH8xh9fhuds`

这些值在 `src/main/mobile/mobile-crypto.test.ts` 里有断言，app 和中转照着写一条一样的测试。

## 5. 配对流程

```
桌面                                   中转                                   手机
 │ 生成 room、桌面密钥对、ps、桌面 token
 │── POST /v1/rooms ───────────────────▶│ 记下 room、tokenHash(桌面 token)、
 │◀──────────────────────────── 201 ────│ tokenHash(配对 token)、过期时间
 │── WS hello(desktop, 桌面 token) ────▶│
 │◀──────────── welcome(peer: false) ───│
 │ 显示二维码                                                       扫码；检查 exp
 │                                                                   生成手机密钥对、手机 token
 │                                      │◀── WS hello(phone, 配对 token, tokenHash(手机 token)) ──│
 │                                      │ 核对配对 token 的 hash、没过期、没用过；
 │                                      │ 记下手机 token 的 hash；配对码作废
 │◀──────────── peer(online: true) ─────│───────────── welcome(peer: true) ──▶│
 │◀────────── m(k=pair, pair_request{手机公钥, 设备名, app 版本}) ────────────│
 │ 用配对密钥 p2d 解开；算设备密钥；把配对存下来；丢掉 ps
 │── m(k=pair, pair_accept{桌面名}) ───────────────────────────────────────▶│ 解开；存下配对；丢掉 ps
 │── m(k=session, state{…}) ───────────────────────────────────────────────▶│
```

- 桌面只接受**一个** `pair_request`：第一个解得开、格式对的那个。之后再来 `k: "pair"` 的帧一律丢掉。
- 桌面拒绝时（过期了、已经配过）回 `pair_reject{reason}`（用配对密钥 d2p 加密），然后删房间。
- 桌面这边配对窗口过了 10 分钟还没收到 `pair_request`：删房间（`DELETE /v1/rooms/:room`），二维码作废。
- 中转在手机拿配对 token 连上的那一刻就把配对码作废（不管后面握手成没成）。手机握手失败只能重新扫一个新码。
- 配好以后手机用 `hello(phone, 手机 token)` 连。手机在配好以后（以及 APNs token 变了的时候）调 `PUT /v1/rooms/:room/apns`。
- 一个房间同一时刻每个角色只有一条连接：同一角色的新连接进来，中转用 4001 关掉旧的。

## 6. 中转：HTTP

所有请求、响应都是 JSON（`Content-Type: application/json`），请求体最多 4 KiB。需要认证的接口用 `Authorization: Bearer <token>`（token 原文的 base64url；中转算 `tokenHash` 再比）。出错的响应体：`{ "error": <错误码>, "retryAfter"?: <秒> }`，429 同时带 `Retry-After` 头。

| 方法和路径 | 认证 | 请求 | 成功 | 出错 |
| --- | --- | --- | --- | --- |
| `GET /v1/health` | 无 | — | 200 `{ "ok": true, "v": 1 }` | — |
| `POST /v1/rooms` | 无（按 IP 限流） | `CreateRoomRequest`：`{ room, desktopTokenHash, pairTokenHash, pairExpiresAt }` | 201 `{}` | 400 `bad_request`（字段不对；`pairExpiresAt` 超过现在 + 10 分钟）、409 `room_exists`、429 |
| `DELETE /v1/rooms/:room` | 桌面或手机 token | — | 204 | 401 `auth_failed`、404 `room_not_found` |
| `PUT /v1/rooms/:room/apns` | 手机 token | `RegisterApnsRequest`：`{ token: <十六进制>, env: "sandbox" \| "production" }` | 204 | 400、401、404 |
| `DELETE /v1/rooms/:room/apns` | 手机 token | — | 204 | 401、404 |
| `POST /v1/rooms/:room/push` | 桌面 token | `PushRequest`：`{ kind, title, body, collapseId, badge? }` | 202 `{ "delivered": true }`；200 `{ "delivered": false, "reason": "no_device" }`（手机还没登记） | 400、401、404、429 `rate_limited` / `quota_exceeded`、502 `internal`（APNs 出错） |

- 删房间：中转删掉房间的一切（token hash、APNs token），并用 4004 关掉另一边的连接。
- 推送：`kind` 是 `ask`（有问题等回答）、`ci_failed`（CI 挂了）、`mergeable`（可以合并了）之一；`title` ≤ 64 字、`body` ≤ 160 字，超了 400（不截）；`collapseId` 作为 `apns-collapse-id`。中转替桌面发 APNs，不改内容。
- 错误码的全集见 `RELAY_ERRORS`；客户端收到不认识的错误码按 `internal` 处理。

## 7. 中转：WebSocket

地址：`wss://<中转>/v1/rooms/<room>/ws`（本机测试是 `ws://`）。参考实现 `relayWsUrl`。

### 7.1 握手

连上后 10 秒内（`HELLO_TIMEOUT_MS`）发第一帧 `hello`，否则中转用 4008 关。三种 hello，**正好带一种凭据**：

```jsonc
{ "t": "hello", "v": 1, "role": "desktop", "token": "<桌面 token>" }
{ "t": "hello", "v": 1, "role": "phone",   "token": "<手机 token>" }
{ "t": "hello", "v": 1, "role": "phone",   "pairToken": "<配对 token>", "phoneTokenHash": "<tokenHash(手机 token)>" }  // 只在配对时
```

中转校验通过后回 `{ "t": "welcome", "v": 1, "peer": <另一边在不在线> }`；不通过先发一帧 `error` 再按下表关连接。`hello.v` 比中转支持的新：`error{unsupported_version}` + 4000。

### 7.2 之后的帧

| 帧 | 方向 | 说明 |
| --- | --- | --- |
| `{ "t": "m", "k", "n", "c" }` | 双向 | 密文（第 4 节）。中转原样转给另一边；另一边不在线就丢掉，不存 |
| `{ "t": "peer", "online": bool }` | 中转 → 客户端 | 另一边连上、断开了 |
| `{ "t": "error", "error", "retryAfter"? }` | 中转 → 客户端 | 关连接前的最后一帧；限流时也可以只发这帧不关（这条消息没转出去） |
| `"ping"` / `"pong"` | 客户端 → 中转 / 中转 → 客户端 | 纯文本心跳。中转用 `setWebSocketAutoResponse` 回，不唤醒 Durable Object |

客户端每 25 秒发一次 `"ping"`（`PING_INTERVAL_MS`），10 秒内没收到 `"pong"`（`PONG_TIMEOUT_MS`）就当连接断了，自己关掉重连。一帧最多 64 KiB（`MAX_FRAME_BYTES`），超了中转用 4009 关。

参考实现：中转用 `parseClientFrame` 解析收到的帧，客户端用 `parseRelayFrame`（不认识的帧返回 null，忽略）。

### 7.3 关连接的 code 和客户端怎么做

| code | 错误码 | 意思 | 客户端（`closeAction`） |
| --- | --- | --- | --- |
| 4000 | `bad_request` | 帧格式不对 | retry |
| 4000 | `unsupported_version`（前面那帧 `error` 说的） | 中转不支持这个版本 | **stop**：不再重连，界面上提示升级 |
| 4001 | `replaced` | 同一角色的新连接顶掉了这条 | slow |
| 4003 | `auth_failed`、`pairing_expired`、`pairing_used` | token 不对、配对码过期或用过了 | **stop**：不再重连，界面上提示要重新配对 |
| 4004 | `room_not_found` | 房间没了（另一边解除了配对） | **unpaired**：删掉本地的配对 |
| 4008 | `hello_timeout` | 没按时发 hello | retry |
| 4009 | `too_large` | 帧太大 | retry |
| 4029 | `rate_limited`、`quota_exceeded` | 限流、额度用完 | slow |
| 1011 | `internal` | 中转出错 | retry |
| 其他（1000、1001、1006、1012、1013 …） | — | 网络断了、中转重启 | retry |

## 8. 出错和重连

- **retry**：指数退避，从 1 秒起每次翻倍，最多 5 分钟（`BACKOFF_BASE_MS`、`BACKOFF_MAX_MS`），全抖动（实际等 `random(0, 当前上限)`）。连上并稳定 60 秒（`BACKOFF_RESET_AFTER_MS`）后清零。
- **slow**：至少等 15 分钟（`SLOW_RETRY_MS`）；收到过 `retryAfter` 就按 `max(retryAfter, 15 分钟)`。客户端把 `retryAfter` 最多按一天算（`MAX_RETRY_AFTER_S`，`retryAfterSeconds`）：额度到月底才恢复也是每天试一次；不封顶的话，超过定时器上限（约 24.8 天）的等待在 Node 和不少平台上会变成马上重连。
- **stop**、**unpaired**：不再自动重连。unpaired 还要删掉本地的配对。
- HTTP 出错时，**只有正文里写着 `room_not_found` 才算房间没了**（要删本地的配对）。光秃秃的 404（中转还没有这个接口、代理或 CDN 的错误页）当 `internal`，只是这一次没成。
- HTTP 请求（建房间、推送）：网络错误、5xx、429 都只是这一次没成，不重试推送（推送过时了没有意义）；429 之后到 `Retry-After` 之前不再发同一类请求。
- 桌面这边：中转连不上、超时、额度用完，**只影响手机桥自己**：Shipherd 别的部分完全不知道，也不等它。
- 手机这边：重连上以后发一个 `sync`，桌面回一份完整的 `state`。

## 9. 端到端消息

### 9.1 外层

解密后的明文是：

```jsonc
{ "v": 1, "type": "<种类>", "seq": <整数>, "ts": <毫秒时间>, "body": { … } }
```

- `seq`：每个方向各自严格递增的正安全整数（`Number.isSafeInteger`）。推荐 `seq = max(上一个 + 1, Date.now() * 1000)`，这样发送方重启后不用记任何东西也一定比以前大。
- `ts`：发送时的毫秒时间。
- **防重放**：接收方持久化记下对方最后一个接受的 `seq`，收到 `seq ≤ 它` 的消息直接丢；`|ts − 本机时间| > 10 分钟`（`MAX_CLOCK_SKEW_MS`）也丢。丢的时候不回东西。格式不对的消息也先这样查：`seq`、`ts` 本身不对，或者旧了、过期了，都不回；过了才回 `error`（或 `*_result`），并记下它的 `seq`，所以重放同一条只会换来一次回复。配对时也一样（`pair_request` 的 seq 就是第一个记下的值）。
- 版本：`v` 比自己支持的新 → 回 `error{code: "unsupported_version"}`；`type` 不认识 → **忽略**（对方比自己新），不回错误。
- 参考实现：`parseEnvelope(明文, 发送方角色)` 只校验格式（不看 seq、ts 新旧），返回 `{ ok: true, env }` 或 `{ ok: false, code, type?, reqId? }`。
- 对方不该发的种类（比如手机发来 `state`）→ `bad_request`。

### 9.2 种类

| 种类 | 方向 | 加密 | body |
| --- | --- | --- | --- |
| `pair_request` | 手机 → 桌面 | pair | `{ phonePk, phoneName (≤64), app (≤64) }` |
| `pair_accept` | 桌面 → 手机 | pair | `{ desktopName (≤64) }` |
| `pair_reject` | 桌面 → 手机 | pair | `{ reason: "expired" \| "used" \| "bad_request" }` |
| `sync` | 手机 → 桌面 | session | `{}`：要一份完整的 `state` |
| `state` | 桌面 → 手机 | session | `MobileState`（9.3） |
| `answer` | 手机 → 桌面 | session | `{ reqId (≤128), questionId, text (1–4000) }` |
| `answer_result` | 桌面 → 手机 | session | `{ reqId, ok, reason? }`，reason：`already_answered` \| `not_found` \| `too_long` \| `bad_request` \| `failed` |
| `send` | 手机 → 桌面 | session | `{ reqId (≤128), sessionId (≤128), text (1–4000) }` |
| `send_result` | 桌面 → 手机 | session | `{ reqId, ok, reason?, delivery? }`，reason：`not_found` \| `too_long` \| `bad_request` \| `failed`；delivery：`sent`（已经输入进去）\| `queued`（在信箱里排着，session 忙或关着） |
| `error` | 双向 | session | `{ code: "unsupported_version" \| "bad_request" \| "rate_limited", reqId? }` |
| `unpair` | 双向 | session | `{}` |

- 文本：去掉首尾空白后为空 → `bad_request`；超过 4000 字（`MAX_TEXT_CHARS`）→ **整条拒掉**，回 `too_long`，不截断。app 应该在输入框上就限制长度并说明。
- `answer`、`send` 格式错了，回对应的 `answer_result` / `send_result`（`ok: false` + reason），其余格式错误回 `error`。

### 9.3 `state`

整份替换手机上的，不做增量。桌面在这些时候发：手机上线（`welcome.peer` 或 `peer.online` 为真）、收到 `sync`、答完一题或捎完话之后、桌面上的问题或「现在」有变化（合并，两次之间至少隔 2 秒）。

```ts
interface MobileState {
  at: number;                       // 桌面生成的时间
  questions: MobileQuestion[];      // 待你决定（ask_user），新的在前
  now: {
    counts: { running: number; needsYou: number; stuck: number };
    rows: MobileNowRow[];           // 「现在」页的行，只读
    truncated: boolean;             // 没放全（手机上提示「完整的看桌面」）
  };
}
interface MobileQuestion {
  id: number;                       // 回答时带回 questionId
  sessionId: string;
  who: string;                      // "BTL-302"、"epic 手机端 的总控"
  ticket: string | null;
  title: string | null;
  question: string;
  context: string | null;
  options: string[];                // 可能为空：自由回答
  askedAt: number;
}
interface MobileNowRow {
  sessionId: string;                // 捎话的目标
  who: string;
  ticket: string | null;
  title: string | null;
  epic: string | null;
  status: "needs_you" | "stuck" | "limited" | "working" | "hibernated" | "idle" | "waiting";
  needsYou: string | null;          // 需要你的理由
  questions: number;                // 还没答的提问数
  prs: { number: number; state: "open" | "merged" | "closed"; ci: "pending" | "passing" | "failing" | "none" | "unknown" }[];
}
```

明文超过 44 KiB 时，桌面从后往前去掉行和问题（先去掉不需要你的行），并把 `truncated` 设为 true。

### 9.4 回答提问

- 手机发 `answer{reqId, questionId, text}`；桌面走和桌面上点「回答」**同一条路径**。
- **先答先得**：桌面和手机谁先答算谁的。手机来晚了回 `answer_result{ok: false, reason: "already_answered"}`；手机先答了，桌面上那张卡片自动收起（显示已答、等送进去）。问题已经不在了（session 自己解决了）回 `not_found`。
- 手机不给桌面加限制：答案送进终端之前，用户在桌面卡片上照旧能改（和只在桌面上答时一样）；改了就按改的送。先答先得只管手机这一边会不会盖掉已有的答案。
- 答完桌面发一份新的 `state`。

### 9.5 捎话

- 手机发 `send{reqId, sessionId, text}`；桌面走和总控 `send_message` 同一条路径（session 的信箱），目标必须是 `state.now.rows` 里的 session，否则 `not_found`。
- 桌面不改写内容，只做和别的入口一样的清理（去掉控制字符）。

### 9.6 解除配对

- 任意一边在界面上点「解除配对」：发 `unpair`（对方在线时），然后 `DELETE /v1/rooms/:room`，再删掉本地的配对。
- 对方不在线时只删房间也够了：它下次连上会收到 4004（unpaired）。
- 桌面上手机桥开着时解除配对，但房间没删成（中转连不上、超时、手机桥中途退出）：本地的配对照样删掉，房间照下一条那样记下来，下次打开手机桥时再删。中转说 token 不对（`auth_failed`）的不记：那个房间永远删不掉。
- 桌面上手机桥关着时解除配对：不连网，只删本地的配对，房间（中转地址、房间 id、桌面 token）加密记下来；下次打开手机桥时先删这些房间（删不掉就留到再下一次），手机那时收到 4004。
- 收到 `unpair`：删掉本地的配对，关连接，不再重连。

## 10. 推送

- 桌面只在**手机不在线**（最近一次 `welcome.peer` / `peer.online` 为假）时推；手机在线时 `state` 已经送到了。
- 来源只有三种（`kind`）：`ask`（有问题等你回答）、`ci_failed`（CI 挂了）、`mergeable`（可以合并了）。
- 内容只带不含具体内容的话和数量，比如「有 2 个问题等你回答」，不带问题原文、仓库名、分支名。`collapseId` 用 `kind`，同一种只留最新一条；`badge` 是待回答的问题数。
- 桌面这边的限流（只限往手机发的，不改 Shipherd 本身的行为）：同一种至少隔 5 分钟，所有推送每小时最多 12 条；中转回 429 以后到 `Retry-After` 之前不再推。
- 这些限流记录存在桌面本地，桥重起、开关关了又开都接着算，不会因为重起提前推。

## 11. 限流（谁限什么）

| 一方 | 限什么 | 超了怎么办 |
| --- | --- | --- |
| 桌面 | `state` 至少隔 2 秒（合并成最新一份）；推送见第 10 节 | 晚点发、不发。Shipherd 本身不受影响 |
| 中转 | 建房间按 IP；每个房间的消息、推送按额度 | WebSocket `error{rate_limited}` 或 4029；HTTP 429 + `Retry-After` |
| 手机 | `answer`、`send` 按用户操作发，`sync` 只在连上时发 | — |

桌面往外发的都记进审计页（种类「手机」）：每次连接、每个 HTTP 请求、每个带内容的帧各一行；`state` 帧例外，按连接、最多每分钟合并成一行「send state ×N（M bytes）」。连接里的 `hello` 和心跳 `ping` 不带内容，算在那次连接里，不单独记。这些行在审计页单独一节，不和其他种类混在一起排前 200 行；写入不触发界面刷新。

## 12. 版本和兼容

- `MOBILE_PROTOCOL_VERSION = 1`。加字段、加消息种类、加错误码不升版本（收到不认识的照规矩忽略）；改了现有字段的含义、加密方式才升。
- 中转支持的版本由 `hello.v` 决定；端到端的版本由 `Envelope.v` 决定。两边都按「比自己新就报 `unsupported_version`」处理，app 提示升级。
