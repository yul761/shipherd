import { describe, expect, it } from "vitest";
import { HandoffSchema, RefreshSchema } from "../../shared/handoff";
import {
  emptyHandoff, extractFeatureHandoffBlock, extractHandoffBlock, extractJsonFeatureHandoffBlock, FEATURE_HANDOFF_JSON_SCHEMA, HANDOFF_JSON_SCHEMA, parseJsonLoose, pickStructured, REFRESH_JSON_SCHEMA, validate,
} from "./schema";
import { featureHandoffExample, featureHandoffSchemaDoc } from "./feature-templates";
import {
  DEFAULT_HANDOFF_PROMPT, DEFAULT_REFRESH_PROMPT, defaultRefreshPrompt, HANDOFF_COMMAND_MARKER, HANDOFF_COMMAND_MD, HANDOFF_EXAMPLE, HANDOFF_EXAMPLE_VALUE, handoffCommandBody,
} from "./templates";

describe("handoff schema", () => {
  it("accepts the documented example and an empty handoff", () => {
    expect(HandoffSchema.safeParse(JSON.parse(HANDOFF_EXAMPLE)).success).toBe(true);
    expect(HandoffSchema.safeParse(emptyHandoff("PROJ-1")).success).toBe(true);
  });

  it("reports missing and wrong fields with their path", () => {
    const bad: Record<string, unknown> = { ...HANDOFF_EXAMPLE_VALUE, status: "shipping" };
    delete bad.done_today;
    const r = validate(HandoffSchema, bad);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors).toContain("done_today");
      expect(r.errors).toContain("status");
    }
  });

  it("drops unknown keys instead of failing", () => {
    const r = validate(HandoffSchema, { ...HANDOFF_EXAMPLE_VALUE, extra: 1 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).not.toHaveProperty("extra");
  });
});

describe("CLI JSON Schema", () => {
  it("describes every handoff field and leaves out constraints claude may not support", () => {
    const s = JSON.parse(HANDOFF_JSON_SCHEMA) as {
      type: string;
      required: string[];
      properties: Record<string, { items?: { properties?: Record<string, unknown> } }>;
    };
    expect(s.type).toBe("object");
    expect([...s.required].sort()).toEqual([
      "blockers", "decisions", "done_today", "jira", "learnings", "next_steps", "open_questions", "prs", "status", "ticket",
    ]);
    expect(Object.keys(s.properties.decisions.items?.properties ?? {})).toContain("statement");
    for (const key of ["$schema", "minimum", "maximum", "minLength", "pattern"]) expect(HANDOFF_JSON_SCHEMA).not.toContain(`"${key}"`);
  });

  it("refresh schema only asks for status, prs and jira", () => {
    expect((JSON.parse(REFRESH_JSON_SCHEMA) as { required: string[] }).required.sort()).toEqual(["jira", "prs", "status"]);
    expect(RefreshSchema.safeParse({ status: "in_review", prs: [], jira: null }).success).toBe(true);
  });

  it("feature summary schema still generates for --json-schema, summary a plain string", () => {
    // summary 不许是空白只在 zod 里校验；传给 claude 的版本里不带 minLength。
    const f = JSON.parse(FEATURE_HANDOFF_JSON_SCHEMA) as { required: string[]; properties: Record<string, unknown> };
    expect(f.required.sort()).toEqual(["blockers", "decisions", "next_steps", "open_questions", "summary"]);
    expect(f.properties.summary).toEqual({ type: "string" });
  });
});

describe("loose parsing", () => {
  it("parses bare JSON, fenced JSON with prose around it, or gives up", () => {
    expect(parseJsonLoose('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonLoose('好的，结果如下：\n```json\n{"a":2}\n```\n以上。')).toEqual({ a: 2 });
    expect(parseJsonLoose("没有 JSON")).toBeUndefined();
  });

  it("takes the last shipherd-handoff block", () => {
    const text = '示例：\n```shipherd-handoff\n{"n":1}\n```\n真正的：\n```shipherd-handoff\n{"n":2}\n```';
    expect(extractHandoffBlock(text)).toBe('{"n":2}');
    expect(extractHandoffBlock('```json\n{}\n```')).toBeNull();
  });

  // BTL-260：升级前装的 /handoff 命令、升级时还在跑的 session 输出的是改名前的代码块名。
  it("reads the pre-rename butler-handoff and butler-feature-handoff blocks", () => {
    expect(extractHandoffBlock('```butler-handoff\n{"n":1}\n```')).toBe('{"n":1}');
    expect(extractHandoffBlock('```butler-handoff\n{"n":1}\n```\n```shipherd-handoff\n{"n":2}\n```')).toBe('{"n":2}');
    expect(extractFeatureHandoffBlock('```butler-feature-handoff\n{"f":1}\n```')).toBe('{"f":1}');
    expect(extractHandoffBlock('```butler-feature-handoff\n{"f":1}\n```')).toBeNull();
  });

  it("accepts CRLF line endings", () => {
    expect(extractHandoffBlock('```shipherd-handoff\r\n{"n":1}\r\n```')).toBe('{"n":1}');
    expect(extractHandoffBlock('```shipherd-handoff json\r\n{"n":2}\r\n```')).toBe('{"n":2}');
  });

  it("ignores look-alike info strings and an empty last block", () => {
    expect(extractHandoffBlock('```shipherd-handoffX\n{"n":1}\n```')).toBeNull();
    expect(extractHandoffBlock('```shipherd-handoff json\n{"n":1}\n```')).toBe('{"n":1}');
    expect(extractHandoffBlock('```shipherd-handoff\n{"n":1}\n```\n```shipherd-handoff\n\n```')).toBe('{"n":1}');
  });

  it("keeps the ticket and the feature fences apart", () => {
    expect(extractHandoffBlock('```shipherd-feature-handoff\n{"n":1}\n```')).toBeNull();
    expect(extractFeatureHandoffBlock('```shipherd-handoff\n{"n":1}\n```')).toBeNull();
    const both = '```shipherd-handoff\n{"t":1}\n```\n```shipherd-feature-handoff\n{"f":1}\n```';
    expect(extractHandoffBlock(both)).toBe('{"t":1}');
    expect(extractFeatureHandoffBlock(both)).toBe('{"f":1}');
  });

  it("finds the last non-empty feature block, with CRLF and an info suffix, but not a look-alike", () => {
    expect(extractFeatureHandoffBlock('```shipherd-feature-handoff\n{"n":1}\n```\n```shipherd-feature-handoff json\r\n{"n":2}\r\n```')).toBe('{"n":2}');
    expect(extractFeatureHandoffBlock('```shipherd-feature-handoff\n{"n":1}\n```\n```shipherd-feature-handoff\n\n```')).toBe('{"n":1}');
    expect(extractFeatureHandoffBlock('```shipherd-feature-handoffX\n{"n":1}\n```')).toBeNull();
    expect(extractFeatureHandoffBlock("没有代码块")).toBeNull();
  });

  it("takes a feature summary from a plain ```json block, but not a ticket handoff or anything else", () => {
    const feature = JSON.stringify({ summary: "整体进展", blockers: [], next_steps: [], decisions: [], open_questions: [] });
    const ticket = JSON.stringify(emptyHandoff("PROJ-1"));
    expect(extractJsonFeatureHandoffBlock(`\`\`\`json\n{"a":1}\n\`\`\`\n\`\`\`json\n${feature}\n\`\`\``)).toBe(feature);
    expect(extractJsonFeatureHandoffBlock(`\`\`\`json\n${ticket}\n\`\`\``)).toBeNull();
    // 带 ticket 字段的对象就算也有 summary 和 next_steps，也不当成 feature 汇总。
    expect(extractJsonFeatureHandoffBlock(`\`\`\`json\n${JSON.stringify({ ...emptyHandoff("PROJ-1"), summary: "x" })}\n\`\`\``)).toBeNull();
    expect(extractJsonFeatureHandoffBlock('```json\n{"summary":1,"next_steps":[]}\n```')).toBeNull();
    expect(extractJsonFeatureHandoffBlock(`\`\`\`shipherd-handoff\n${feature}\n\`\`\``)).toBeNull();
  });

  it("prefers structured_output and falls back to the result text", () => {
    expect(pickStructured({ structured: { a: 1 }, resultText: "x" })).toEqual({ a: 1 });
    expect(pickStructured({ structured: null, resultText: '{"b":2}' })).toEqual({ b: 2 });
  });
});

describe("templates", () => {
  it("default prompts carry every placeholder the runner fills", () => {
    for (const p of ["{{ticket}}", "{{title}}", "{{branch}}", "{{tracker_tools}}", "{{previous_handoff}}", "{{schema}}", "{{example}}"]) {
      expect(DEFAULT_HANDOFF_PROMPT).toContain(p);
    }
    for (const p of ["{{ticket}}", "{{branch}}", "{{tracker_tools}}", "{{current_status}}", "{{schema}}"]) expect(DEFAULT_REFRESH_PROMPT).toContain(p);
  });

  it("the refresh prompt and the /handoff command say to copy each PR url exactly as gh prints it", () => {
    // BTL-190：模型在 handoff 里自己拼了 yuchenlin/Shipherd/pull/N，真的是 yul761/shipherd；拼出来的读不到。
    for (const text of [defaultRefreshPrompt("zh"), handoffCommandBody("zh")]) expect(text).toContain("PR 的 url 照 gh 输出的原样复制，不要自己拼或猜。");
    for (const text of [defaultRefreshPrompt("en"), handoffCommandBody("en")]) expect(text).toContain("Copy each PR url exactly as gh prints it; never build or guess one.");
  });

  it("the /handoff command asks for a shipherd-handoff block and passes arguments", () => {
    expect(HANDOFF_COMMAND_MD.startsWith("---\ndescription:")).toBe(true);
    expect(HANDOFF_COMMAND_MD).toContain(HANDOFF_COMMAND_MARKER);
    expect(HANDOFF_COMMAND_MD).toContain("```shipherd-handoff");
    expect(HANDOFF_COMMAND_MD).toContain("$ARGUMENTS");
  });

  it("the /handoff command tells a feature coordinator to check list_tickets and write a shipherd-feature-handoff block", () => {
    for (const l of ["zh", "en"] as const) {
      const body = handoffCommandBody(l);
      expect(body).toContain("list_tickets");
      expect(body).toContain("shipherd-sessions");
      expect(body).toContain("```shipherd-feature-handoff");
      expect(body).toContain(featureHandoffSchemaDoc(l));
      expect(body).toContain(`\`\`\`shipherd-feature-handoff\n${featureHandoffExample(l)}\n\`\`\``);
      expect(extractFeatureHandoffBlock(`\`\`\`shipherd-feature-handoff\n${featureHandoffExample(l)}\n\`\`\``)).toBe(featureHandoffExample(l));
    }
  });
});
