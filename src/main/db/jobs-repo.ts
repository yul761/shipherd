import type { JobStateView } from "../../shared/types";
import type { Db } from "./database";

export const JOB_NIGHTLY = "nightly_handoff";
/** 早间任务（现在只刷新 tracker 状态）；名字是 jobs 表里已有的行，不改。 */
export const JOB_MORNING = "morning_brief";
/** Shipherd 总控的每日巡检（BTL-190 第 5 点）：lastRunAt 是巡检消息送到（或者放弃）的时刻。 */
export const JOB_PATROL = "shipherd_patrol";
/** 复盘规矩：每天拉一次各仓库新合并的 PR。 */
export const JOB_LESSONS_DAILY = "lessons_daily";
/** 一次性：给所有 ticket（含归档）补链接 PR。记成 ok 之后不再跑。 */
export const JOB_PR_BACKFILL = "pr_backfill";
/** 定期自动备份配置（设置 configBackupIntervalDays）。 */
export const JOB_CONFIG_BACKUP = "config_backup";
/** 度量（ws-h）：每天一次读 gh，记 revert、重开，回填基线 PR。 */
export const JOB_METRICS_GH = "metrics_gh";
/** 栈（ws-k）：每天一次删 30 天前的备份引用、清残留的临时 worktree。 */
export const JOB_STACKS_DAILY = "stacks_daily";
/** 每日简报（BTL-319）的系统通知：一天最多一条。 */
export const JOB_BRIEF_NOTIFY = "daily_brief_notify";
export type JobName =
  | typeof JOB_NIGHTLY | typeof JOB_MORNING | typeof JOB_PATROL | typeof JOB_LESSONS_DAILY | typeof JOB_PR_BACKFILL | typeof JOB_CONFIG_BACKUP | typeof JOB_METRICS_GH
  | typeof JOB_STACKS_DAILY | typeof JOB_BRIEF_NOTIFY;

export type JobState = JobStateView;

export class JobsRepo {
  constructor(private readonly db: Db) {}

  get(name: JobName): JobState {
    const r = this.db.prepare(`SELECT last_run_at, last_status, last_error FROM jobs WHERE name = ?`).get(name) as
      | { last_run_at: number | null; last_status: string | null; last_error: string | null }
      | undefined;
    return { lastRunAt: r?.last_run_at ?? null, lastStatus: r?.last_status ?? null, lastError: r?.last_error ?? null };
  }

  record(name: JobName, at: number, status: string, error: string | null): void {
    this.db
      .prepare(
        `INSERT INTO jobs (name, last_run_at, last_status, last_error) VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET last_run_at = excluded.last_run_at, last_status = excluded.last_status, last_error = excluded.last_error`,
      )
      .run(name, at, status, error);
  }
}
