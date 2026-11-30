import type { SessionActivity } from "../../shared/activity";
import type { Session } from "../../shared/types";
import type { PtyManager } from "./pty-manager";

/** 用户这么久之内在终端里打过字就先不自动输入：贴进去再回车会把用户打了一半的话一起提交（合并总控最终审查 4）。 */
export const USER_TYPING_QUIET_MS = 30_000;

/** 现在不能往这个终端里自动输入的原因。 */
/** hibernated：终端是 Shipherd 为了省内存结束的（WS-M B），check 已经叫它醒了，醒来以后 sessionStopped 会再递一次。 */
/** cost_paused：成本熔断暂停了这个 session（工作流 L），用户点「继续并提高上限」之前 Shipherd 不往里输入，休眠的也不叫醒。 */
export type DeliveryBlock = "closed" | "hibernated" | "busy" | "screen" | "needs_you" | "typing" | "draft" | "cost_paused";

/**
 * busy 的细分（BTL-269）：turn = 这一轮在跑；unsure = 记录说在跑、屏幕看着停了，Shipherd 在等证据够了再确认；
 * refreshing = 正在换新；auto_input = 别的自动输入正在往里递。
 */
export type BusyReason = "turn" | "unsure" | "refreshing" | "auto_input";

export interface DeliveryGuardDeps {
  /** 跑着这个 session（链上任何一个 id）的终端；没有为 null。index.ts 里就是现在的 gateTerm。 */
  termOf(sessionId: string): string | null;
  head(sessionId: string): Session | null;
  /** 按 head 的 id 查。 */
  activity(sessionId: string): SessionActivity | null;
  pty: Pick<PtyManager, "lastUserInputAt" | "screenNeedsUser" | "hasDraft" | "autoInputInFlight">;
  /** 计划 14 接上「需要你」；没接时恒为 false。 */
  needsYou?: (headId: string) => boolean;
  /**
   * Shipherd 正在给这个 session 换新（计划 16）：当作忙，什么都不递。只给递 CI 结果、合并通知用的 guard；
   * 换新自己用的 guard 不带它（R25），否则换新会挡住自己的下一步。
   */
  refreshing?: (headId: string) => boolean;
  /**
   * 这个 session（链上任何一个 id）休眠着：叫它醒（Hibernator.wake，幂等），返回 true。没接时没有休眠这回事。
   * 醒来以后 SessionStart(resume) 调 sessionStopped，压着的东西在那里再递。
   */
  wakeIfHibernated?: (sessionId: string, o: WakeAsk) => boolean;
  /** 成本熔断暂停了这个 session（链上任何一个 id）；没接时恒为 false。 */
  costPaused?: (sessionId: string) => boolean;
  /**
   * 屏幕和输出给出的空闲证据（IdleEvidence.check）。记录说在跑（waitingForInput 不是 true、活动是「在想」）而证据说停着时，
   * 当它停着放行，并调 healed 校正记录（BTL-269 B：Stop hook 没来、transcript 没写结束，就会一直卡着）。没接时只看记录。
   */
  idle?: (headId: string, termId: string) => { idle: boolean; working: boolean; looksIdle: boolean };
  /**
   * 凭证据放行了一个记录说在跑的 session：把它记成在等输入（index.ts 里是 onTurnEndedWithoutStop）。
   * 返回 false 表示记录没动：这一次直接放行，不然每次都校正、每次都 unsure，永远送不进去（BTL-279）。
   * 只有记录不是「在等」时才校正，所以实际只在 head 对不上、或 lastActivityAt 比现在还晚（时钟回拨）时返回 false：是兜底，不是常见路径。
   */
  healed?: (headId: string) => boolean | void;
  /** 打过字之后多久之内不自动输入，默认 USER_TYPING_QUIET_MS（e2e 用环境变量调短）。 */
  typingQuietMs?: number;
  now(): number;
}

/**
 * 碰上休眠着的时怎么叫醒它（总控复核 4）：byUser 是用户自己点的（按用户点开叫醒），urgent 是急的（Hibernator 的 urgent：
 * 刚因内存紧张休眠的、内存不够时也叫醒）。都不给就是普通的送消息叫醒。
 */
export interface WakeAsk {
  urgent?: boolean;
  byUser?: boolean;
}

export type DeliveryCheck = { ok: true; termId: string; headId: string } | { ok: false; block: DeliveryBlock; busy?: BusyReason };

/**
 * 所有自动输入（合并总控的通知、PR/CI 结果、换新）都先过这一道：终端开着、session 停着等输入、没有别的自动输入正在往里递、
 * 屏幕上没有要用户回答的东西、不在「需要你」里、用户最近没打字、输入框里没有没发出去的草稿，才能往里贴。
 * 过了之后 deliver 还要等输入框就绪（最多 1 分钟）：粘贴前用 recheckAfter 再看一遍（I2）。
 */
export class DeliveryGuard {
  constructor(private readonly d: DeliveryGuardDeps) {}

  /**
   * force：用户在界面上点了「现在送进去」（BTL-269）：不看「需要你」、刚打过字，屏幕看着停了、只是还没安静够久的（unsure）也送；
   * 屏幕上看得出还在干活的照样挡（turn：贴不进去，等它下一次调用工具时 hook 送更快）。
   * 熔断、终端关着、换新、别的自动输入、屏幕上的确认框、输入框里的草稿照样挡（贴进去会替用户点了确认、或者连草稿一起提交）。
   * 屏幕证据说它停着、记录还说在干活时，等别的检查都过了才校正记录，这一次先不送（unsure）：
   * 校正会按停下处理，先判断一次「需要你」（卡住的那一轮可能是用文字问了用户问题），再送。
   * 校正放在这里、而不是 IdleEvidence 或调度器里（review 存疑 iii）：只有这里同时知道证据和其他每一道检查的结果，
   * 用户在打字、有草稿、屏幕有确认框时不校正（那时是用户在用它，记录怎么写都不该由我们改）。
   * 重复调用没副作用：markTurnEndedWithoutStop 对已经在等、head 换了、之后有过输入的都不动；停下的后续放到下一拍，不在 guard 里重入。
   */
  /**
   * lenient（BTL-279）：信箱里的消息已经「在确认」（unsure）挡了很久：屏幕画着空输入框、没有转圈和确认框，只是输出一直没安静够久，
   * 判断不准时倾向送达（消息里写着是谁发的）。只跳过 unsure，别的和平常一样挡。
   */
  check(sessionId: string, o: { force?: boolean; lenient?: boolean; wake?: WakeAsk } = {}): DeliveryCheck {
    // 先看熔断：暂停着的不往里递，也不为了递东西叫醒它。
    if (this.d.costPaused?.(sessionId)) return { ok: false, block: "cost_paused" };
    const termId = this.d.termOf(sessionId);
    if (termId === null) return { ok: false, block: this.d.wakeIfHibernated?.(sessionId, o.wake ?? {}) ? "hibernated" : "closed" };
    const head = this.d.head(termId);
    if (!head) return { ok: false, block: "busy", busy: "turn" };
    const turn = this.turn(head, termId);
    if (turn.busy && !((o.force || o.lenient) && turn.busy === "unsure")) return { ok: false, block: "busy", busy: turn.busy };
    if (this.d.refreshing?.(head.id)) return { ok: false, block: "busy", busy: "refreshing" };
    // 别的自动输入正在往这个终端里递（I2）：等它递完，两段不能贴在同一个输入框里，也不能贴在它那一轮的回复中间。
    if (this.d.pty.autoInputInFlight(termId)) return { ok: false, block: "busy", busy: "auto_input" };
    if (this.d.pty.screenNeedsUser(termId)) return { ok: false, block: "screen" };
    if (!o.force && this.d.needsYou?.(head.id)) return { ok: false, block: "needs_you" };
    const typed = this.d.pty.lastUserInputAt(termId);
    if (!o.force && typed > 0 && this.d.now() - typed < (this.d.typingQuietMs ?? USER_TYPING_QUIET_MS)) return { ok: false, block: "typing" };
    // 草稿不看时间：用户打了一半去干别的，过多久回车都会把通知和草稿一起提交。
    if (this.d.pty.hasDraft(termId)) return { ok: false, block: "draft" };
    if (turn.heal && this.d.healed?.(head.id) !== false) return { ok: false, block: "busy", busy: "unsure" };
    return { ok: true, termId, headId: head.id };
  }

  /**
   * 给 deliver 的 recheck（I2）：check 通过、马上调 deliver 时取。粘贴前 guard 还通过、还是同一个终端、
   * check 之后用户没往这个终端里输入过（哪怕已经过了打字的安静期），才贴。
   */
  recheckAfter(sessionId: string, passed: { termId: string }, o: { force?: boolean; lenient?: boolean } = {}): () => boolean {
    const checkedAt = this.d.now();
    return () => {
      const g = this.check(sessionId, o);
      return g.ok && g.termId === passed.termId && this.d.pty.lastUserInputAt(passed.termId) <= checkedAt;
    };
  }

  /**
   * 停着等输入，并且活动是 waiting / idle；只剩后台任务在跑（这一轮已经结束，活动显示的是后台命令）也算停着：返回 null。
   * 活动还没读到（终端刚打开、还没轮到）算忙：不知道它在干什么就不打断。
   * 记录说在跑时再看屏幕证据（idle）：证据说停着就放行，记录还是「在干活」的要校正（heal）；看着停了、证据还不够是 unsure，否则是 turn。
   */
  private turn(head: Session, termId: string): { busy: BusyReason | null; heal: boolean } {
    const a = this.d.activity(head.id);
    const recorded = head.waitingForInput === true && a !== null && (a.background || a.kind === "waiting" || a.kind === "idle");
    if (recorded) return { busy: null, heal: false };
    const e = this.d.idle?.(head.id, termId);
    if (!e) return { busy: "turn", heal: false };
    if (e.idle) return { busy: null, heal: head.waitingForInput !== true };
    return { busy: e.looksIdle ? "unsure" : "turn", heal: false };
  }
}
