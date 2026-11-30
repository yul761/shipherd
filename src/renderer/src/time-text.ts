// 页面上共用的时间和数字文字（BTL-289）：都按界面语言排，不按系统语言，所有页面共用这一份。
import { UI_LOCALE } from "./strings";

type When = number | string | Date;
const at = (w: When) => (w instanceof Date ? w : new Date(w));

/** 月/日 时:分。 */
export const shortTime = (w: When): string => at(w).toLocaleString(UI_LOCALE, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** 年/月/日 时:分。 */
export const fullTime = (w: When): string => at(w).toLocaleString(UI_LOCALE, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** 年/月/日 时:分:秒。 */
export const fullTimeSec = (w: When): string => at(w).toLocaleString(UI_LOCALE, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** 年/月/日。 */
export const dateText = (w: When): string => at(w).toLocaleDateString(UI_LOCALE, { year: "numeric", month: "numeric", day: "numeric" });

/** 月/日。 */
export const monthDay = (w: When): string => at(w).toLocaleDateString(UI_LOCALE, { month: "numeric", day: "numeric" });

/** 带千位分隔的整数。 */
export const numberText = (n: number): string => n.toLocaleString(UI_LOCALE);
