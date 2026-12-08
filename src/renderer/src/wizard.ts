import type { EditableSettings } from "../../shared/settings";
import type { HealthReport } from "../../shared/types";

/**
 * 自检 claude（连同登录、gh）→ hook 和 /handoff → 完成。隐私档位那一步在 BTL-243 去掉了；
 * tracker MCP 和权限档案（ws-j）在 BTL-249 移出了第一次的向导：新机器上它们几乎总是空的，留在设置页，完成页指过去。
 */
export const WIZARD_STEPS = ["claude", "hooks", "done"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

/** 第一步必须找到能用的 claude（设计文档第 10 节）；其余步骤都可以先跳过，之后在设置页补。 */
export function canAdvance(step: WizardStep, report: HealthReport | null): boolean {
  if (step === "claude") return !!report?.claude.path && report.claude.error === null;
  return step !== "done";
}

export function nextStep(step: WizardStep): WizardStep {
  return WIZARD_STEPS[Math.min(WIZARD_STEPS.indexOf(step) + 1, WIZARD_STEPS.length - 1)];
}

export function prevStep(step: WizardStep): WizardStep {
  return WIZARD_STEPS[Math.max(WIZARD_STEPS.indexOf(step) - 1, 0)];
}

/** 第几步 / 共几步（完成页不算）。 */
export function stepNumber(step: WizardStep): { n: number; total: number } {
  const total = WIZARD_STEPS.length - 1;
  return { n: Math.min(WIZARD_STEPS.indexOf(step) + 1, total), total };
}

/**
 * 启动时读的设置可能晚回来（核心进程忙的时候）：用户已经在输入框里改过、或者已经保存过，就不拿旧值盖掉输入；
 * 已经保存过，也不把「已保存」改回旧值。返回 null 的那一项不动。
 */
export function adoptLoadedClaudePath(loaded: string, local: { edited: boolean; saved: boolean }): { input: string | null; saved: string | null } {
  return { input: local.edited || local.saved ? null : loaded, saved: local.saved ? null : loaded };
}

/** 设置读出来了、而且向导还没做完（或被设置页要求重新运行）。 */
export function needsOnboarding(settings: Pick<EditableSettings, "onboardingDone"> | null): boolean {
  return settings !== null && settings.onboardingDone !== "1";
}

/** 是否显示向导：null = 还没读到设置（先不渲染任何页面，避免新用户看到首页闪一下）。 */
export type OnboardingState = boolean | null;
export type OnboardingEvent =
  | { type: "loaded"; settings: Pick<EditableSettings, "onboardingDone"> }
  | { type: "loadFailed" }
  | { type: "rerun" }
  | { type: "finished" };

/**
 * 只在启动时读一次设置；之后只由“重新运行”和“完成/跳过”改变。
 * 读取失败时倾向显示向导（宁可多问一次，也不让新用户落在一个没配置好的界面）。
 * 初次读取的结果不会覆盖更早发生的 rerun / finished。
 */
export function onboardingReducer(state: OnboardingState, ev: OnboardingEvent): OnboardingState {
  switch (ev.type) {
    case "loaded":
      return state === null ? needsOnboarding(ev.settings) : state;
    case "loadFailed":
      return state === null ? true : state;
    case "rerun":
      return true;
    case "finished":
      return false;
  }
}
