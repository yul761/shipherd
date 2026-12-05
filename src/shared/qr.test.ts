// 二维码编码器（BTL-302）：在测试里按标准把码读回来（格式信息、去掩码、按之字形取码字、拆块、核对纠错码、解字节模式）。
// 写这个编码器时另外用 macOS 的 CoreImage 解过 2 到 1200 多字节的几个码，结果一致；这里在两个平台的 CI 上都能跑。
import { describe, expect, it } from "vitest";
import { alignmentPositions, blocksOf, dataCodewords, encodeQr, formatBits, maskBit, qrPath, rsDivisorFor, rsRemainder, type QrCode } from "./qr";

/** 哪些格子是功能图形：重新画一张同版本的空码，看哪些格子被占了。 */
function functionMask(ver: number): boolean[][] {
  const size = ver * 4 + 17;
  const fn = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const mark = (x: number, y: number) => x >= 0 && y >= 0 && x < size && y < size && (fn[y]![x] = true);
  for (let i = 0; i < size; i++) {
    mark(6, i);
    mark(i, 6);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) for (let d = -4; d <= 4; d++) for (let e = -4; e <= 4; e++) mark(cx! + d, cy! + e);
  const pos = alignmentPositions(ver);
  const last = pos.length - 1;
  pos.forEach((x, i) => pos.forEach((y, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let d = -2; d <= 2; d++) for (let e = -2; e <= 2; e++) mark(x + d, y + e);
  }));
  for (let i = 0; i < 9; i++) {
    mark(8, i);
    mark(i, 8);
  }
  for (let i = 0; i < 8; i++) {
    mark(size - 1 - i, 8);
    mark(8, size - 1 - i);
  }
  if (ver >= 7) for (let i = 0; i < 18; i++) {
    mark(size - 11 + (i % 3), Math.floor(i / 3));
    mark(Math.floor(i / 3), size - 11 + (i % 3));
  }
  return fn;
}

function readBack(q: QrCode): string {
  const { size, modules: m, version: ver } = q;
  // 格式信息（左上那一份）：纠错等级 M、掩码和返回的一致
  let f = 0;
  const at = (x: number, y: number) => (m[y]![x] ? 1 : 0);
  const first = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  first.forEach(([x, y], i) => (f |= at(x!, y!) << i));
  expect(f).toBe(formatBits(q.mask));
  let f2 = 0;
  for (let i = 0; i < 8; i++) f2 |= at(size - 1 - i, 8) << i;
  for (let i = 8; i < 15; i++) f2 |= at(8, size - 15 + i) << i;
  expect(f2).toBe(f);
  expect(m[size - 8]![8]).toBe(true);

  const fn = functionMask(ver);
  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < size; v++) for (let j = 0; j < 2; j++) {
      const x = right - j;
      const y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
      if (!fn[y]![x]) bits.push((m[y]![x] !== maskBit(q.mask, x, y)) ? 1 : 0);
    }
  }
  const raw: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) raw.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  // 拆交织：先是各块的数据码字（短块少一个），再是各块的纠错码字
  const { count, short, shortLen, ecc } = blocksOf(ver);
  const blocks: number[][] = Array.from({ length: count }, () => []);
  let k = 0;
  for (let i = 0; i < shortLen - ecc + 1; i++) for (let j = 0; j < count; j++) if (i < shortLen - ecc || j >= short) blocks[j]!.push(raw[k++]!);
  for (let i = 0; i < ecc; i++) for (let j = 0; j < count; j++) blocks[j]!.push(raw[k++]!);
  const div = rsDivisorFor(ver);
  const data: number[] = [];
  for (const b of blocks) {
    const dat = b.slice(0, b.length - ecc);
    expect(rsRemainder(dat, div)).toEqual(b.slice(b.length - ecc));
    data.push(...dat);
  }
  expect(data.length).toBe(dataCodewords(ver));
  // 字节模式
  const s = data.flatMap((b) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (b >>> i) & 1));
  const num = (from: number, n: number) => s.slice(from, from + n).reduce((a, b) => (a << 1) | b, 0);
  expect(num(0, 4)).toBe(0b0100);
  const cb = ver <= 9 ? 8 : 16;
  const len = num(4, cb);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = num(4 + cb + i * 8, 8);
  return new TextDecoder().decode(out);
}

describe("encodeQr", () => {
  it("encodes text that reads back exactly, from tiny to large versions", () => {
    const pair = "shipherd://pair?v=1&relay=https%3A%2F%2Frelay.example.com&room=AAAAAAAAAAAAAAAAAAAAAA&pk=" + "B".repeat(43) + "&ps=" + "C".repeat(43) + "&exp=1790000000";
    for (const t of ["hi", pair, "x".repeat(400), "中文 ✓ " + "y".repeat(1200)]) {
      const q = encodeQr(t)!;
      expect(q.size).toBe(q.version * 4 + 17);
      expect(readBack(q)).toBe(t);
    }
  });

  it("picks the smallest version that fits, and gives up past version 40", () => {
    expect(encodeQr("hi")!.version).toBe(1);
    expect(encodeQr("x".repeat(14))!.version).toBe(1); // 版本 1-M 字节模式最多 14
    expect(encodeQr("x".repeat(15))!.version).toBe(2);
    expect(encodeQr("x".repeat(2331))!.version).toBe(40); // 版本 40-M 最多 2331
    expect(encodeQr("x".repeat(2332))).toBeNull();
  });

  it("draws the finder patterns and timing lines", () => {
    const q = encodeQr("finder")!;
    const row = q.modules[3]!.slice(0, 7);
    expect(row).toEqual([true, false, true, true, true, false, true]);
    for (let i = 8; i < q.size - 8; i++) expect(q.modules[6]![i]).toBe(i % 2 === 0);
  });

  it("renders one square per dark module inside a quiet zone", () => {
    const q = encodeQr("svg")!;
    const p = qrPath(q);
    const dark = q.modules.flat().filter(Boolean).length;
    expect(p.d.match(/M/g)!.length).toBe(dark);
    expect(p.viewBox).toBe(`0 0 ${q.size + 8} ${q.size + 8}`);
  });
});
