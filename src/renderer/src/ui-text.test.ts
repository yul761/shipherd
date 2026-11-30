import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { setUiLang } from "./strings";
import { dateText, fullTime, fullTimeSec, monthDay, numberText, shortTime } from "./time-text";

// BTL-289：界面上给人看的字只从 strings.ts / strings-en.ts 来，日期时间只经 time-text.ts 按界面语言排。
// 组件和 view 里写死一句中文或英文，换了语言那一句就不跟着变；这里扫一遍源码，挡住新写进来的。

const here = fileURLToPath(new URL(".", import.meta.url));
const CJK = /[\u4e00-\u9fff]/;
/** 给人看的属性：写死的英文单词会原样显示。 */
const TEXT_ATTRS = /^(title|placeholder|aria-label|alt|label)$/;

/** 故意不走 strings 的，写明原因。键是「相对路径:文字」。 */
const ALLOWED = new Map<string, string>([
  ["components/LiveWindow.tsx:Shipherd", "产品名，两种语言都一样"],
  ["cost-view.ts:不限", "解析输入时认的同义词（中英两种写法都认），不显示"],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$|\.d\.ts$|^strings(-en)?\.ts$/.test(name) ? [p] : [];
  });
}

/** 源码里会显示出来、却没走 strings 的文字：JSX 里的字、带中文的字符串、给人看的属性里的英文。 */
function hardcodedTexts(file: string, text: string): string[] {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const rel = relative(here, file).split("\\").join("/");
  const found: string[] = [];
  const add = (node: ts.Node, s: string) => {
    if (ALLOWED.has(`${rel}:${s}`)) return;
    found.push(`${rel}:${src.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${s}`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      const s = node.text.trim();
      if (/[A-Za-z\u4e00-\u9fff]/.test(s)) add(node, s);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (CJK.test(node.text)) add(node, node.text);
      else if (ts.isJsxAttribute(node.parent) && TEXT_ATTRS.test(node.parent.name.getText()) && /[A-Za-z]{2,}/.test(node.text)) add(node, node.text);
    } else if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("");
      if (CJK.test(parts)) add(node, node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return found;
}

afterEach(() => setUiLang("zh"));

describe("renderer text goes through the language tables (BTL-289)", () => {
  const files = sourceFiles(here);

  it("scans the components and views", () => {
    expect(files.some((f) => f.endsWith("App.tsx"))).toBe(true);
    expect(files.some((f) => f.endsWith(join("components", "SettingsPage.tsx")))).toBe(true);
  });

  it("has no hard-coded Chinese or English text in components and views", () => {
    expect(files.flatMap((f) => hardcodedTexts(f, readFileSync(f, "utf8")))).toEqual([]);
  });

  it("catches hard-coded text of each kind (so the scan itself works)", () => {
    const probe = [
      "export const A = () => <div title=\"Open it\">还没有</div>;",
      "export const B = () => <p>Nothing yet</p>;",
      "export const c = \"写死的\";",
      "export const d = (n: number) => `共 ${n} 条`;",
      "export const ok = () => <span>{S.x}</span>;",
    ].join("\n");
    expect(hardcodedTexts(join(here, "components", "Probe.tsx"), probe).map((s) => s.replace(/^.*?:\d+: /, ""))).toEqual(["Open it", "还没有", "Nothing yet", "写死的", "`共 ${n} 条`"]);
  });

  it("formats dates and numbers only through time-text.ts", () => {
    const offenders = files
      .filter((f) => !f.endsWith("time-text.ts"))
      .flatMap((f) => readFileSync(f, "utf8").split("\n").map((line, i) => [f, i, line] as const))
      .filter(([, , line]) => /\.toLocale(String|DateString|TimeString)\(/.test(line))
      .map(([f, i]) => `${relative(here, f)}:${i + 1}`);
    expect(offenders).toEqual([]);
  });
});

describe("dates and numbers follow the UI language, not the system's (BTL-289)", () => {
  const afternoon = new Date(2026, 10, 30, 15, 4, 5).getTime();

  it("has no AM/PM or English month in the Chinese UI", () => {
    setUiLang("zh");
    for (const s of [shortTime(afternoon), fullTime(afternoon), fullTimeSec(afternoon), dateText(afternoon), monthDay(new Date(afternoon))]) {
      expect(s).not.toMatch(/AM|PM|Nov/);
    }
    expect(shortTime(afternoon)).toContain("15:04");
  });

  it("uses the English clock in the English UI", () => {
    setUiLang("en");
    expect(shortTime(afternoon)).toMatch(/03:04\sPM/);
    expect(fullTimeSec(afternoon)).toMatch(/03:04:05\sPM/);
    expect(dateText(afternoon)).toBe("11/30/2026");
    expect(numberText(12345)).toBe("12,345");
  });

  it("accepts an ISO string or a Date as well as milliseconds", () => {
    const iso = new Date(afternoon).toISOString();
    expect(shortTime(iso)).toBe(shortTime(afternoon));
    expect(shortTime(new Date(afternoon))).toBe(shortTime(afternoon));
  });
});

// BTL-289 用户定的叫法：设置路径一律用 →；英文的规矩叫 lesson；对外动作英文叫 Outward actions；中文写 session 不写「会话」。
describe("one name and one separator for the same thing (BTL-289)", () => {
  const root = join(here, "..", "..", "..");
  const tables = ["src/renderer/src/strings.ts", "src/renderer/src/strings-en.ts", "src/main/strings.ts", "src/main/workflow/strings.ts"].map((p) => ({ p, text: readFileSync(join(root, p), "utf8") }));

  it("writes settings paths with → only", () => {
    for (const { p, text } of tables) expect({ p, bad: text.match(/.{0,30}›.{0,30}/g) ?? [] }).toEqual({ p, bad: [] });
  });

  it("calls rules lessons and the outward switches Outward actions in English", () => {
    for (const { p, text } of tables.filter((t) => t.p.endsWith("strings-en.ts") || !t.p.includes("renderer"))) {
      const bad = text.match(/.{0,30}(Retros and rules|Rules & backups|[Ee]xternal actions?\b|Shipherd coordinator|global coordinator).{0,30}/g) ?? [];
      expect({ p, bad }).toEqual({ p, bad: [] });
    }
  });

  it("says session, not 会话, and 复盘与规矩, not 复盘规矩, in Chinese", () => {
    for (const { p, text } of tables) {
      const strings = text.split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
      expect({ p, bad: strings.match(/.{0,20}(会话|复盘规矩|Shipherd 总控发).{0,20}/g) ?? [] }).toEqual({ p, bad: [] });
    }
  });
});
