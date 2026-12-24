// 页面读了哪些表（BTL-298 后续 7）：没缓存的页面跟着 data 重取，写了它们读过的表就要推 data。
// 守卫：读不能绕过记录（主进程只有一个 ipcMain.handle，在 register 的 handle 外壳里）；
// 不记的只有缓存视图的通道，它们在渲染进程里只给听 views 的 live store 和看板用。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { IPC } from "../../shared/ipc";
import { isReadChannel } from "../ipc/read-channels";
import { PageReads } from "./page-reads";
import { VIEW_CHANNELS } from "./view-scopes";

// 仓库根下的相对路径，统一成 / 分隔（Windows 上 join 出来的是反斜杠）。
const REPO = join(__dirname, "..", "..", "..");
const rel = (f: string): string => relative(REPO, f).split(sep).join("/");

function sources(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sources(p, ext);
    return ext.test(p) && !/\.test\.tsx?$/.test(p) ? [p] : [];
  });
}

/** from 是左括号后面一位：到配对的右括号为止的参数原文。 */
function callArgs(src: string, from: number): string {
  let depth = 1;
  for (let i = from; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(from, i);
  }
  return src.slice(from);
}

const fakeWatch = () => {
  let store: Set<string> | null = null;
  return {
    trackReads<T>(into: Set<string>, fn: () => T): T {
      const prev = store;
      store = into;
      try {
        return fn();
      } finally {
        store = prev;
      }
    },
    read: (t: string) => store?.add(t),
  };
};

describe("PageReads (BTL-298 follow-up 7)", () => {
  it("remembers the tables each channel read and answers whether a write touched any of them", () => {
    const w = fakeWatch();
    const p = new PageReads(w);
    expect(p.run("infoflow:list", () => (w.read("infoflow_items"), 7))).toBe(7);
    p.run("inbox:list", () => w.read("inbox"));
    expect(p.readAny(new Set(["inbox", "x"]))).toBe(true);
    expect(p.readAny(new Set(["x"]))).toBe(false);
    expect(p.snapshot()).toEqual({ "infoflow:list": ["infoflow_items"], "inbox:list": ["inbox"] });
  });

  // 它直接读 sessions、settings，不走视图缓存：不记的话只靠碰巧有缓存视图读 sessions 才推（审查 2-3）。
  it("tracks sessions:unclaimedCount, which is not served from the view cache", () => {
    const w = fakeWatch();
    const p = new PageReads(w);
    p.run(IPC.sessionsUnclaimedCount, () => w.read("sessions"));
    expect(p.readAny(new Set(["sessions"]))).toBe(true);
  });

  it("does not track the cached view channels", () => {
    const w = fakeWatch();
    const p = new PageReads(w);
    for (const c of VIEW_CHANNELS) p.run(c, () => w.read("tickets"));
    expect(p.readAny(new Set(["tickets"]))).toBe(false);
  });
});

describe("page reads cannot be bypassed (BTL-298 follow-up 7)", () => {
  it("every IPC handler in main goes through register's handle wrapper, which tracks its reads", () => {
    const main = join(__dirname, "..");
    // BTL-310：界面的 invoke 经 port 进核心进程（register 挂在 RendererHub 上）；ipcMain.handle 只剩主进程自己的几个（剪贴板、选目录），也包 ipcHandler。
    const sites = sources(main, /\.ts$/).flatMap((f) => [...readFileSync(f, "utf8").matchAll(/ipcMain\.handle(?:Once)?\(/g)].map(() => rel(f)));
    expect(sites).toEqual(["src/main/index.ts"]);
    const shell = readFileSync(join(main, "index.ts"), "utf8");
    expect(shell).toMatch(/const h = ipcHandler\(channel, fn, \{\}\);\s+ipcMain\.handle\(channel, \(_e, \.\.\.args: unknown\[\]\) => h\(\.\.\.args\)\);/);
    const register = readFileSync(join(main, "ipc", "register.ts"), "utf8");
    expect(register).not.toMatch(/ipcMain|from "electron"/);
    const wrapper = register.slice(register.indexOf("const handle = (channel"), register.indexOf("d.router.handle(") + 200);
    // 外壳本身（只记读通道、读通道不交 onInvoked）在 ipc/handle.ts，handle.test 整条测。
    expect(wrapper).toMatch(/const h = ipcHandler\(channel, fn, d\);\s+d\.router\.handle\(channel, \(\.\.\.args: unknown\[\]\) => h\(\.\.\.args\)\);/);
    // 主进程真的把它传进去了。
    expect(readFileSync(join(main, "core", "bootstrap.ts"), "utf8")).toMatch(/onWrite: \(\) => viewCache\.invalidate\(\),\s+pageReads,/);
  });

  it("the cached view channels are exactly the ones the live store and the boards fetch, and nothing else in the renderer fetches them", () => {
    expect([...VIEW_CHANNELS].sort()).toEqual([IPC.dailyBrief, IPC.featuresList, IPC.nowView, IPC.ticketsList, IPC.turnBoard].sort());
    const renderer = join(__dirname, "..", "..", "renderer", "src");
    const api = readFileSync(join(renderer, "api.ts"), "utf8");
    // api 里取这些通道的方法名。
    const methods = [...api.matchAll(/^\s+(\w+): \([^)]*\) => call<[^>]*>\(IPC\.(\w+)/gm)]
      .filter((m) => VIEW_CHANNELS.has(IPC[m[2] as keyof typeof IPC]))
      .map((m) => m[1]);
    expect(methods.sort()).toEqual(["dailyBrief", "listFeatures", "listTickets", "nowView", "turnBoard"]);
    const callers = new Set<string>();
    for (const f of sources(renderer, /\.tsx?$/)) {
      const text = readFileSync(f, "utf8");
      if (methods.some((m) => new RegExp(String.raw`api\.${m}\b`).test(text))) callers.add(rel(f));
    }
    // live store 听 CACHED_VIEW_SCOPES（含 views），看板听 turn:changed（views 也触发，见 turnChangedBy），简报两样都听（BTL-319）。
    expect([...callers].sort()).toEqual(["src/renderer/src/components/DailyBriefPanel.tsx", "src/renderer/src/components/useTurnBoard.ts", "src/renderer/src/live-store.ts"]);
  });

  it("every renderer subscription with its own scopes still listens to data, so a page-table push reaches it", () => {
    const renderer = join(__dirname, "..", "..", "renderer", "src");
    const bad: string[] = [];
    let seen = 0;
    for (const f of sources(renderer, /\.tsx?$/)) {
      const text = readFileSync(f, "utf8");
      const sets = [
        // 范围常量的定义（LIVE_SCOPES、GLANCE_SCOPES、MESSAGE_SCOPES……）。
        ...[...text.matchAll(/const (\w*SCOPES)\b[^=]*=\s*(\[[^\]]*\])/g)].map((m) => [m[1], m[2]] as const),
        // 直接写在订阅里的范围。
        ...[...text.matchAll(/(?:scopes: |onStateChanged\([^;]*?, )(\[[^\]]*\])/g)].map((m) => ["inline", m[1]] as const),
      ];
      for (const [name, value] of sets) {
        seen++;
        if (!/"data"|\.\.\.LIVE_SCOPES|\.\.\.GLANCE_SCOPES/.test(value)) bad.push(`${rel(f)}: ${name} ${value}`);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(4);
    expect(bad).toEqual([]);
  });

  it("everything a page refetches on a push goes through a read channel, so its tables are recorded", () => {
    const renderer = join(__dirname, "..", "..", "renderer", "src");
    const api = readFileSync(join(renderer, "api.ts"), "utf8");
    const channelOf = new Map([...api.matchAll(/^\s+(\w+): \([^)]*\)(?:: [^=]+)? => call<[^>]*>\(IPC\.(\w+)/gm)].map((m) => [m[1], IPC[m[2] as keyof typeof IPC]]));
    const bad: string[] = [];
    let seen = 0;
    for (const f of sources(renderer, /\.tsx?$/)) {
      // useStateRefetch(key, api.x)、(key, () => api.x(…))、多行的 async () => { … api.x(…) … }：调用的参数里提到的 api 方法都算。
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/useStateRefetch(?:<[^>]*>)?\(/g)) {
        const args = callArgs(src, m.index + m[0].length);
        for (const c of args.matchAll(/\bapi\.(\w+)\b/g)) {
          const channel = channelOf.get(c[1]);
          if (channel === undefined) continue;
          seen++;
          if (!isReadChannel(channel)) bad.push(`${rel(f)}: api.${c[1]} → ${channel}`);
        }
      }
      // 自己订阅 onStateChanged 的页面：推送时调的 load（const load = …，到下一个同缩进的收尾为止）里取的。
      const text = readFileSync(f, "utf8");
      if (!/api\.onStateChanged\(/.test(text)) continue;
      // 一行写完的（以 ; 结尾）就是那一行。
      for (const m of text.matchAll(/^(\s*)const load = (?:([^\n]*;)$|[^\n]*\n([\s\S]*?)^\1\})/gm)) {
        for (const c of (m[2] ?? m[3]).matchAll(/api\.(\w+)\(/g)) {
          const channel = channelOf.get(c[1]);
          if (channel === undefined) continue;
          seen++;
          if (!isReadChannel(channel)) bad.push(`${rel(f)}: load → api.${c[1]} → ${channel}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(25);
    expect(bad).toEqual([]);
  });
});
