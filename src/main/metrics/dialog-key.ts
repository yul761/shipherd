// 对话框按键（ws-h）：回车、数字、y/n、Esc。度量（interventions.ts）和终端宿主（BTL-300，只把这些键的原文报给后端）用同一个判断。
// 单独一个文件、不依赖别的：终端宿主进程也 import 它。
const ESC = "\x1b";
export const isDialogKey = (data: string): boolean => data === "\r" || data === "\n" || data === "\r\n" || data === ESC || /^[0-9yYnN]$/.test(data);
