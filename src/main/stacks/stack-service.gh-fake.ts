import { vi } from "vitest";
import type { CreatePr, PrSnapshot } from "./gh-stack";

/**
 * stack-service*.test.ts 共用的假 GitHub（BTL-281 把 stack-service.test.ts 按 describe 拆成了几个文件）。
 * 每个测试文件都要自己写 vi.mock（只对写它的文件生效），工厂里动态 import 这个模块：
 *   vi.mock("./gh-stack", async (orig) => (await import("./stack-service.gh-fake")).fakeGhStack(await orig()));
 * 这个模块不 import stack-service，不然工厂会在 gh-stack 还没 mock 好时反过来要它。
 */

/** 假的 GitHub：只记 PR 和调用，不联网。git 部分是真的（临时仓库 + 本地 bare 远端）。 */
export const fake = {
  prs: new Map<number, PrSnapshot>(),
  issues: new Map<number, { title: string; body: string }>(),
  next: 100,
  calls: [] as { fn: string; args: unknown[] }[],
};

/** gh-stack 的替身：其余照真的，PR 和 issue 的读写改成读写 fake。 */
export function fakeGhStack(real: typeof import("./gh-stack")) {
  const rec = (fn: string, ...args: unknown[]) => fake.calls.push({ fn, args });
  const pr = (n: number) => {
    const p = fake.prs.get(n);
    if (!p) throw new Error(`no PR #${n}`);
    return p;
  };
  return {
    ...real,
    prCreate: vi.fn(async (_c: string, _s: string | null, p: CreatePr) => {
      rec("prCreate", p);
      const number = fake.next++;
      const url = `https://github.com/acme/app/pull/${number}`;
      fake.prs.set(number, { number, url, state: "OPEN", isDraft: p.draft, title: p.title, body: p.body, base: p.base, head: p.head, headSha: null, labels: [...p.labels] });
      return { number, url };
    }),
    prEditBase: vi.fn(async (_c: string, _s: string | null, n: number, base: string) => (rec("prEditBase", n, base), (pr(n).base = base))),
    prEditTitle: vi.fn(async (_c: string, _s: string | null, n: number, title: string) => (rec("prEditTitle", n, title), (pr(n).title = title))),
    prEditBody: vi.fn(async (_c: string, _s: string | null, n: number, body: string) => (rec("prEditBody", n, body), (pr(n).body = body))),
    prLabel: vi.fn(async (_c: string, _s: string | null, n: number, label: string, add: boolean) => {
      rec("prLabel", n, label, add);
      const p = pr(n);
      p.labels = add ? [...p.labels, label] : p.labels.filter((l) => l !== label);
    }),
    prReady: vi.fn(async (_c: string, _s: string | null, n: number) => (rec("prReady", n), (pr(n).isDraft = false))),
    prClose: vi.fn(async (_c: string, _s: string | null, n: number, comment: string) => (rec("prClose", n, comment), (pr(n).state = "CLOSED"))),
    ensureLabel: vi.fn(async (_c: string, _s: string | null, name: string) => void rec("ensureLabel", name)),
    prView: vi.fn(async (_c: string, _s: string | null, n: number) => (fake.prs.has(n) ? { ...fake.prs.get(n)!, labels: [...fake.prs.get(n)!.labels] } : null)),
    // 和 gh 一样新的在前、最多 OPEN_PR_LIMIT 条
    openPrs: vi.fn(async () => [...fake.prs.values()].filter((p) => p.state === "OPEN").sort((x, y) => y.number - x.number).slice(0, real.OPEN_PR_LIMIT)),
    openPrsForHeads: vi.fn(async (_c: string, _s: string | null, heads: string[]) => [...fake.prs.values()].filter((p) => p.state === "OPEN" && heads.includes(p.head))),
    issueCreate: vi.fn(async (_c: string, _s: string | null, title: string, body: string) => {
      rec("issueCreate", title);
      const number = fake.next++;
      fake.issues.set(number, { title, body });
      return { number, url: `https://github.com/acme/app/issues/${number}` };
    }),
    issueEdit: vi.fn(async (_c: string, _s: string | null, n: number, title: string, body: string) => (rec("issueEdit", n), fake.issues.set(n, { title, body }))),
  };
}
