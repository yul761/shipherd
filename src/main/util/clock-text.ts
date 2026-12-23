const pad = (n: number): string => String(n).padStart(2, "0");

/** 通知和信里写的时间（本地）：M/D HH:MM。 */
export function clockText(ms: number): string {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
