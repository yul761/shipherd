import { expect } from "vitest";

/*
 * 计时用例共用的「耗时随长度怎么涨」判断（BTL-288；secrets.timing、dedupe.timing 都用它，不各写一套）。
 * 同一种形状造一大一小两份，量两边的耗时：
 * - 倍数：大的耗时 / 小的耗时 要在 maxGrowth 以内。线性时约等于长度的倍数，平方级时约等于它的平方，阈值取在两者之间。
 *   不受机器快慢影响，抓的是「比线性涨得快」。
 * - 兜底：大的耗时要在 maxMs 以内（可选）。倍数看不出「每段长度固定、段内变慢」「每个字慢一个常数倍」这类退化
 *   （比如表格每行 500 格、每格都重扫整行：25KB 37ms、200KB 329ms，倍数还是 8.8），这条线拦它们。
 *   本机和 CI 用不同的数（runner 比本机慢几倍、而且忽快忽慢），CI 上只设一条防大退化的宽线，和 brain-search.timing 的 LIMIT_MS 一样。
 * 抖动这样压：两份都先不计时跑一遍（正则编译、长串拍平），然后小、大交替各跑一次算一轮，各取最好的；
 * 一轮下来两条都过了就停，没过再跑，最多 rounds 轮（交替跑：runner 慢下来的那一阵两边一起慢，倍数不受影响；
 * 真的平方级每一轮都过不了，跑满还是挂）。小的不足 floorMs 按 floorMs 算：零点几毫秒的抖动不会翻出很大的倍数，
 * 这时倍数这条等于要求大的在 maxGrowth × floorMs 以内。
 */
export interface GrowthLimits {
  /** 大的耗时 / 小的耗时 的上限。 */
  maxGrowth: number;
  /** 大的那份的绝对耗时上限（ms）；不设就只看倍数。 */
  maxMs?: number;
  /** 最多跑几轮，默认 5。 */
  rounds?: number;
  /** 小的那份耗时的下限（ms），默认 1。 */
  floorMs?: number;
}

export interface GrowthMeasure {
  small: number;
  large: number;
  growth: number;
}

/** 交替量 run(small)、run(large) 的最好耗时（见文件头）；只量不断言。 */
export function measureGrowth<T>(run: (input: T) => void, small: T, large: T, limits: GrowthLimits): GrowthMeasure {
  const { maxGrowth, maxMs = Infinity, rounds = 5, floorMs = 1 } = limits;
  const once = (input: T): number => {
    const t = performance.now();
    run(input);
    return performance.now() - t;
  };
  run(small);
  run(large);
  let ts = Infinity;
  let tl = Infinity;
  for (let i = 0; i < rounds; i++) {
    ts = Math.min(ts, once(small));
    tl = Math.min(tl, once(large));
    if (tl / Math.max(ts, floorMs) < maxGrowth && tl < maxMs) break;
  }
  return { small: ts, large: tl, growth: tl / Math.max(ts, floorMs) };
}

/** measureGrowth 之后断言倍数和兜底两条都过。 */
export function expectLinearGrowth<T>(run: (input: T) => void, small: T, large: T, limits: GrowthLimits, label: string): void {
  const m = measureGrowth(run, small, large, limits);
  const detail = `${label}: ${m.small.toFixed(1)}ms → ${m.large.toFixed(1)}ms (×${m.growth.toFixed(1)})`;
  expect(m.growth, detail).toBeLessThan(limits.maxGrowth);
  if (limits.maxMs !== undefined) expect(m.large, detail).toBeLessThan(limits.maxMs);
}
