import { chmodSync, existsSync, lstatSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../test-utils";
import { handoffCommandPath, handoffCommandStatus, handoffCommandUsable, installHandoffCommand, uninstallHandoffCommand } from "./command";
import { setLang } from "../i18n";
import { commandBodyHash, featureCoordinatorSection, HANDOFF_COMMAND_MARKER, HANDOFF_COMMAND_MD, handoffCommandBody, renderHandoffCommand } from "./templates";

const OLD = renderHandoffCommand("---\ndescription: old\n---\n旧版正文\n");
/** 1.6.1 装的 /handoff（git show 7c7a2ce:src/main/handoff/templates.ts 渲染出来的，一字不差）。 */
const V161 = readFileSync(join(__dirname, "__fixtures__", "handoff-command-1.6.1.zh.md"), "utf8");

describe("/handoff command file", () => {
  it("installs into a missing commands dir, reports installed, and uninstalls", async () => {
    const file = handoffCommandPath(join(tempDir(), "commands"));
    expect(await handoffCommandStatus(file)).toBe("missing");
    expect(await installHandoffCommand(file)).toBe("installed");
    expect(readFileSync(file, "utf8")).toBe(HANDOFF_COMMAND_MD);
    expect(await handoffCommandStatus(file)).toBe("installed");
    await uninstallHandoffCommand(file);
    expect(existsSync(file)).toBe(false);
  });

  it("updates an older Shipherd version", async () => {
    const file = handoffCommandPath(tempDir());
    writeFileSync(file, OLD);
    expect(await handoffCommandStatus(file)).toBe("stale");
    expect(await installHandoffCommand(file)).toBe("installed");
    expect(readFileSync(file, "utf8")).toBe(HANDOFF_COMMAND_MD);
  });

  it("upgrades the command 1.6.1 installed", async () => {
    const file = handoffCommandPath(tempDir());
    writeFileSync(file, V161);
    expect(await handoffCommandStatus(file)).toBe("stale");
    expect(await installHandoffCommand(file)).toBe("installed");
    expect(readFileSync(file, "utf8")).toBe(HANDOFF_COMMAND_MD);
  });

  it("counts Shipherd's own command as usable for a refresh even when stale (C1)", async () => {
    const dir = tempDir();
    const file = handoffCommandPath(dir);
    expect(await handoffCommandUsable(file)).toBe(false); // missing
    writeFileSync(file, V161);
    expect(await handoffCommandUsable(file)).toBe(true); // stale：照样是 Shipherd 的命令
    writeFileSync(file, HANDOFF_COMMAND_MD);
    expect(await handoffCommandUsable(file)).toBe(true);
    writeFileSync(file, "我自己的 handoff 命令");
    expect(await handoffCommandUsable(file)).toBe(false);
  });

  it("never touches a user's own handoff.md", async () => {
    const file = handoffCommandPath(tempDir());
    writeFileSync(file, "我自己的 handoff 命令");
    expect(await installHandoffCommand(file)).toBe("conflict");
    await uninstallHandoffCommand(file);
    expect(readFileSync(file, "utf8")).toBe("我自己的 handoff 命令");
  });

  it("reads a BOM-prefixed Shipherd file and rewrites a stale one", async () => {
    const file = handoffCommandPath(tempDir());
    writeFileSync(file, `\uFEFF${HANDOFF_COMMAND_MD}`);
    expect(await handoffCommandStatus(file)).toBe("installed");
    writeFileSync(file, `\uFEFF${OLD}`);
    expect(await handoffCommandStatus(file)).toBe("stale");
    expect(await installHandoffCommand(file)).toBe("installed");
    expect(readFileSync(file, "utf8")).toBe(HANDOFF_COMMAND_MD);
  });

  it("treats a user-edited copy (valid marker, changed body) as a conflict and never overwrites or deletes it", async () => {
    const file = handoffCommandPath(tempDir());
    const edited = HANDOFF_COMMAND_MD.replace("只读", "我改过的只读");
    expect(edited).not.toBe(HANDOFF_COMMAND_MD);
    writeFileSync(file, edited);
    expect(await handoffCommandStatus(file)).toBe("conflict");
    expect(await installHandoffCommand(file)).toBe("conflict");
    await uninstallHandoffCommand(file);
    expect(readFileSync(file, "utf8")).toBe(edited);
  });

  it("treats a file that merely quotes the marker mid-text as a conflict", async () => {
    const file = handoffCommandPath(tempDir());
    const quoted = `我的命令，参考了 ${HANDOFF_COMMAND_MARKER} sha256:${"0".repeat(64)} -->\n正文\n`;
    writeFileSync(file, quoted);
    expect(await handoffCommandStatus(file)).toBe("conflict");
    expect(await installHandoffCommand(file)).toBe("conflict");
    await uninstallHandoffCommand(file);
    expect(readFileSync(file, "utf8")).toBe(quoted);
  });

  it("updates through a symlink, keeping the link and the target's mode", async (ctx) => {
    const dir = tempDir();
    const real = join(dir, "real.md");
    const file = handoffCommandPath(join(dir, "commands"));
    writeFileSync(real, OLD);
    chmodSync(real, 0o640);
    // Windows 没有 POSIX 权限位：chmod 只切换只读属性，0o640 读回来是 0o666。所以比较的是 chmod 之后实际读到的 mode。
    const mode = statSync(real).mode & 0o777;
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "commands"));
    try {
      symlinkSync(real, file);
    } catch (e) {
      // Windows 上建符号链接需要管理员或开发者模式；没有这个权限时（EPERM）跳过，其他错误照常失败。
      if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
      throw e;
    }
    expect(await installHandoffCommand(file)).toBe("installed");
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe(HANDOFF_COMMAND_MD);
    expect(statSync(real).mode & 0o777).toBe(mode);
    if (process.platform !== "win32") expect(mode).toBe(0o640);
  });

  it("install reports conflict and uninstall is a no-op when the path is unreadable (a directory)", async () => {
    const dir = tempDir();
    const { mkdirSync } = await import("node:fs");
    const file = handoffCommandPath(dir);
    mkdirSync(file);
    await expect(handoffCommandStatus(file)).rejects.toThrow();
    expect(await installHandoffCommand(file)).toBe("conflict");
    await expect(uninstallHandoffCommand(file)).resolves.toBeUndefined();
  });
});

describe("/handoff command for feature coordinators", () => {
  afterEach(() => setLang("zh"));

  /** 加 feature 总控那一段之前的正文（计划 8 之前）：去掉那一段、换回原来的 description 和用途那句（计划 14 之前写的是简报），hash 必须和当时的一致。 */
  const PREVIOUS = {
    zh: {
      hash: "e1b25b8d150d6a4496b2c2361e31cbe2b17d7c233d7430e8d724b1346aa4e8e8",
      description: ["生成 Shipherd handoff（当前 ticket 的进度摘要；在 epic 总控里是 epic 汇总）", "生成 Shipherd handoff（当前 ticket 的进度摘要）"],
      purpose: ["供之后的 session 和记忆使用。", "供 Shipherd 的早间简报使用。"],
      urlRule: "- PR 的 url 照 gh 输出的原样复制，不要自己拼或猜。\n",
      followupSchema: `  followups: {                    // 合并或部署之后还要做的事
    id: string | null,            // 已有的项填原来的 id；新项填 null
    kind: "config" | "flag" | "deploy" | "doc" | "other",
    description: string,
    trigger: "after_merge" | "after_deploy" | "on_date" | "none",
    due_date: string | null,      // YYYY-MM-DD，只有 trigger 是 on_date 时填写
    done: boolean
  }[],
`,
      followupExample: [
        { id: "f_1a2b3c4d", kind: "config", description: "改 staging 的 token TTL 为 15 分钟", trigger: "after_merge", due_date: null, done: false },
        { id: null, kind: "flag", description: "全量打开 new_login 开关", trigger: "on_date", due_date: "2026-10-30", done: false },
      ],
      followupRule: "- 已有的 followup 如果知道 id 就填 id，否则 id 填 null。\n",
      jsonRule: "- 最后输出一个",
    },
    en: {
      hash: "d942faeb2ca90337a20ae215bef582b6206c62eb252be0c4ad8d06eb4b6c46f8",
      description: [
        "Write a Shipherd handoff (a progress summary of the current ticket; in an epic coordinator, of the epic)",
        "Write a Shipherd handoff (a progress summary of the current ticket)",
      ],
      purpose: ["for later sessions and memory.", "for Shipherd's morning brief."],
      urlRule: "- Copy each PR url exactly as gh prints it; never build or guess one.\n",
      followupSchema: `  followups: {                    // what still has to happen after the merge or deploy
    id: string | null,            // keep the id of an existing item; null for a new one
    kind: "config" | "flag" | "deploy" | "doc" | "other",
    description: string,
    trigger: "after_merge" | "after_deploy" | "on_date" | "none",
    due_date: string | null,      // YYYY-MM-DD, only when trigger is on_date
    done: boolean
  }[],
`,
      followupExample: [
        { id: "f_1a2b3c4d", kind: "config", description: "Set the token TTL on staging to 15 minutes", trigger: "after_merge", due_date: null, done: false },
        { id: null, kind: "flag", description: "Turn the new_login flag on for everyone", trigger: "on_date", due_date: "2026-10-30", done: false },
      ],
      followupRule: "- For an existing followup, use its id if you know it; otherwise use null.\n",
      jsonRule: "- Write every text field in English.",
    },
  } as const;

  it("decides the coordinator first from the arguments, counts a deferred list_tickets, and never goes by the folder or branch (BTL-267)", () => {
    const zh = featureCoordinatorSection("zh");
    expect(zh).toContain("这条命令后面写着这个 session 是 epic 总控");
    expect(zh).toContain("延迟加载（deferred）");
    expect(zh).toContain("不要按当前目录、分支名里的 ticket 号判断");
    const en = featureCoordinatorSection("en");
    expect(en).toContain("If the text after this command says this session is an epic coordinator");
    expect(en).toContain("deferred tools");
    expect(en).toContain("Don't go by a ticket id in the current folder or branch name");
    for (const l of ["zh", "en"] as const) {
      // 参数在正文最后（$ARGUMENTS），判断身份的那一段在最前面。
      const body = handoffCommandBody(l);
      expect(body.indexOf(featureCoordinatorSection(l))).toBeLessThan(body.indexOf("$ARGUMENTS"));
    }
  });

  for (const l of ["zh", "en"] as const) {
    it(`reports the previous ${l} body as stale and replaces it`, async () => {
      setLang(l);
      const [now, before] = PREVIOUS[l].description;
      const current = handoffCommandBody(l);
      expect(current).toContain(featureCoordinatorSection(l));
      const [purposeNow, purposeBefore] = PREVIOUS[l].purpose;
      // 后来加的那句“PR 的 url 照原样复制”也去掉，才是那个版本的正文。
      const previous = current.replace(featureCoordinatorSection(l), "").replace(now, before).replace(purposeNow, purposeBefore).replace(PREVIOUS[l].urlRule, "")
        // BTL-320 去掉的跟进：状态枚举、schema 说明、例子和命令正文里的那一行，加回去才是那个版本。
        .replace('"blocked" | "done",', '"blocked" | "merged_pending_followup" | "done",')
        .replace("  decisions: { key: string, statement: string }[],", PREVIOUS[l].followupSchema + "  decisions: { key: string, statement: string }[],")
        .replace('  "decisions": [', `  "followups": ${JSON.stringify(PREVIOUS[l].followupExample, null, 2).replaceAll("\n", "\n  ")},\n  "decisions": [`)
        .replace(PREVIOUS[l].jsonRule, PREVIOUS[l].followupRule + PREVIOUS[l].jsonRule)
        // 那个版本的 schema 说明里写的是 lessons（BTL-314 改成 things）。
        .replace("things other tickets can use later", "lessons other tickets can use later")
        // 那个版本是改名（BTL-260）前装的，正文里是 Butler。
        .replaceAll("Shipherd", "Butler").replaceAll("shipherd", "butler");
      expect(commandBodyHash(previous)).toBe(PREVIOUS[l].hash);
      const file = handoffCommandPath(tempDir());
      // 改名前装的文件，标记也是旧名字 butler:handoff-command。
      const installed = renderHandoffCommand(previous).replace("<!-- shipherd:handoff-command", "<!-- butler:handoff-command");
      expect(installed).toContain("<!-- butler:handoff-command v1 sha256:");
      writeFileSync(file, installed);
      expect(await handoffCommandStatus(file)).toBe("stale");
      expect(await installHandoffCommand(file)).toBe("installed");
      expect(readFileSync(file, "utf8")).toContain("shipherd-feature-handoff");
    });
  }
});
