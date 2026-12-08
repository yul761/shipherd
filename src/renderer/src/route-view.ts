import type { FeatureView, TicketView } from "../../shared/types";
import type { Route } from "./App";

/** 这一版有的页面。路由可能来自旧版本（比如以前的 epic 页）：不在这里的也算没了。 */
const PAGES: Record<Route["page"], true> = {
  home: true, ticket: true, feature: true, shipherd: true, effect: true, all: true, unclaimed: true, archived: true, settings: true, audit: true, lessons: true, prereview: true,
};

/**
 * 预审和复盘停用（BTL-308 的内部开关关着）时没有的页面：只有预审队列。
 * 「复盘与规矩」页还在（检查、仓库现状、导入导出照常用），只是藏起复盘和规矩那几块（lessonsPageTabs）。
 */
const REVIEW_LESSONS_PAGES: ReadonlySet<Route["page"]> = new Set(["prereview"]);

/** 要显示的那一页：开关关着时预审队列不显示，回首页（路由可能来自提醒的按钮、旧的跳转）。 */
export function shownRoute(route: Route, reviewLessons: boolean): Route {
  return !reviewLessons && REVIEW_LESSONS_PAGES.has(route.page) ? { page: "home" } : route;
}

/**
 * 这一页的对象已经不在列表里（归档了，可能是跟着上一层归档的）：页面没东西可显示。
 * 这一版没有的页面也算（回首页，不留空白）。别的没有对象的页面永远不算。
 */
export function routeGone(route: Route, tickets: TicketView[], features: FeatureView[]): boolean {
  if (!Object.hasOwn(PAGES, route.page)) return true;
  if (route.page === "ticket") return !tickets.some((t) => t.key === route.key);
  if (route.page === "feature") return !features.some((f) => f.id === route.id);
  return false;
}

/** 开好修复 session 后去的地方：feature 页的「总控」，看它的终端。seq 每次递增：同一个修复 session 再开一次时路由也不一样，页面会再落一次。 */
export function fixLanding(featureId: number, termId: string | null, seq: number): Route {
  return { page: "feature", id: featureId, landing: "control", focusTerm: termId, landingSeq: seq };
}

/** 要去的 ticket 页已经不在列表里（刚归档、看板还没刷新）：返回它的 key，调用方报错、不跳到空白页；别的路由为 null。 */
export function missingTicket(route: Route, tickets: Pick<TicketView, "key">[]): string | null {
  return route.page === "ticket" && !tickets.some((t) => t.key === route.key) ? route.key : null;
}
