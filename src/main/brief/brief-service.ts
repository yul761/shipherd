// 每日简报的取数、生成和存档（BTL-319）。纯代码：不起任何 claude。
import { BRIEF_KEEP_DAYS, type DailyBrief, type DailyBriefView } from "../../shared/daily-brief";
import type { DailyBriefRepo } from "../db/brief-repo";
import { JOB_BRIEF_NOTIFY, type JobsRepo } from "../db/jobs-repo";
import { addDays, atTime, dayStart, localDate } from "../schedule/calendar";
import { briefSince, buildDailyBrief, type BriefInput } from "./daily-brief";

export interface DailyBriefDeps extends Pick<BriefInput, "workflow"> {
  /** 一次生成里 PR 只读一遍。 */
  prLookup(): BriefInput["prInfo"];
  repo: DailyBriefRepo;
  jobs: Pick<JobsRepo, "get" | "record">;
  now(): number;
  /** 设置 dailyBriefTime（"HH:MM"，空 = 不定时）。 */
  time(): string;
  notifyOn(): boolean;
  /** 发一条系统通知：有几件要你处理。 */
  notify(attention: number): void;
  /** 不按 ticket 折起来的看板条目（TurnService.allItems）。 */
  items(): BriefInput["items"];
  features(): BriefInput["features"];
  tickets(): BriefInput["tickets"];
  asks(): BriefInput["asks"];
  merged(since: number): BriefInput["merged"];
  sessions(): BriefInput["sessions"];
}

export class DailyBriefService {
  constructor(private readonly d: DailyBriefDeps) {}

  /** 现算今天的简报并存下。 */
  today(): DailyBrief {
    const now = this.d.now();
    const day = localDate(now);
    const previous = this.d.repo.before(day);
    // 当天定下的起点不再变：上一份可能在第一次算完就按 14 天清掉了。
    const since = this.d.repo.get(day)?.since ?? briefSince(now, previous?.generatedAt ?? null);
    const brief = buildDailyBrief({
      day, now, since, previous,
      current: this.d.repo.get(day),
      features: this.d.features(),
      tickets: this.d.tickets(),
      items: this.d.items(),
      asks: this.d.asks(),
      merged: this.d.merged(since),
      sessions: this.d.sessions(),
      prInfo: this.d.prLookup(),
      workflow: this.d.workflow,
    });
    this.d.repo.save(brief);
    this.d.repo.prune(addDays(day, 1 - BRIEF_KEEP_DAYS));
    return brief;
  }

  /** 界面和工具读的：今天（或没给日期）现算，之前的读存档。 */
  view(day?: string): DailyBriefView {
    const brief = day === undefined || day === localDate(this.d.now()) ? this.today() : this.d.repo.get(day);
    return { brief, days: this.d.repo.days() };
  }

  /** 定时看一眼：今天还没有就生成（第一次打开）；过了设定时间、手上这份是之前生成的，再生成一次。 */
  tick(): void {
    const now = this.d.now();
    const day = localDate(now);
    const stored = this.d.repo.get(day);
    const m = /^(\d{2}):(\d{2})$/.exec(this.d.time());
    const slot = m ? atTime(day, Number(m[1]), Number(m[2])) : null;
    if (!stored || (slot !== null && now >= slot && stored.generatedAt < slot)) this.today();
    this.maybeNotify(day, slot);
  }

  /** 和谁生成的无关（页面、工具都会先算一份）：到了设定时间、今天还没通知过、有要处理的就发一条。 */
  private maybeNotify(day: string, slot: number | null): void {
    const now = this.d.now();
    if (!this.d.notifyOn() || (slot !== null && now < slot)) return;
    if ((this.d.jobs.get(JOB_BRIEF_NOTIFY).lastRunAt ?? 0) >= dayStart(day)) return;
    const attention = this.d.repo.get(day)?.attention.length ?? 0;
    if (attention === 0) return;
    this.d.jobs.record(JOB_BRIEF_NOTIFY, now, "ok", null);
    this.d.notify(attention);
  }
}
