// 一个终端的 xterm（BTL-242）：建一次，切走只是从页面上摘下来（留在 terminal-cache 里），切回来挂回去。
// 摘下来时也退订（detach），后台的输出不再发过来、也不解析；挂回来时只补摘下期间的那一段，
// 补不上（输出太多被截出缓冲、终端重开过）时宿主回整份快照，清屏重放。
// 输出、按键、快照都走直连终端宿主的 MessagePort（BTL-300，term-port.ts），不经过主进程。
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { api, platform, terminalCacheMaxPref, terminalRendererPref } from "../api";
import { termPort } from "../term-port";
import type { TermAttached, TermMark } from "../../../shared/term-port";
import { EndpointClosedError } from "../../../shared/term-endpoint";
import { setXtermRenderer } from "../diag";
import { reportError } from "../errors";
import { clipboardAction } from "../terminal-keys";
import { LruCache, TERMINAL_CACHE_MAX } from "../terminal-cache";
import { S } from "../strings";

/** Ctrl+V 时剪贴板里没有文字（比如截图）：照常把 ^V 交给 claude，由它自己读剪贴板里的图片。 */
const CTRL_V = "\x16";

/**
 * 点终端里的链接（BTL-257）：OSC 8 超链接（claude 输出的那种）和普通文本里认出来的 URL 都走这里，
 * 经 link:open 交给主进程，用系统浏览器打开（主进程只放行 http / https）。不弹 xterm 默认的 confirm，也不用 window.open（新窗口会被拒）。
 */
export function openTerminalLink(url: string): void {
  void api
    .linkOpen(url)
    .then((r) => {
      // 主进程拒了（比如带用户名的链接）：在顶部错误条上说一声，不然看着和「点了没反应」一样。
      if (!r.ok) reportError(S.terminalLink.refused(url.length > 200 ? `${url.slice(0, 200)}…` : url));
    })
    .catch(reportError);
}

/** xterm 留的回滚行数（WS-M D）：主进程的快照另外留着 256 KB 的原始输出，第一次挂上时从快照重建。 */
export const TERMINAL_SCROLLBACK = 3000;

/** WebGL 画（快得多，尤其 Windows）；建不了或者上下文丢了就退回 DOM，诊断里记一笔。 */
function loadRenderer(term: Terminal): void {
  if (terminalRendererPref() === "dom") {
    setXtermRenderer("dom");
    return;
  }
  try {
    const gl = new WebglAddon();
    gl.onContextLoss(() => {
      gl.dispose();
      setXtermRenderer("dom-fallback");
    });
    term.loadAddon(gl);
    setXtermRenderer("webgl");
  } catch {
    setXtermRenderer("dom-fallback");
  }
}

export class LiveTerminal {
  readonly host: HTMLDivElement;
  readonly term: Terminal;
  readonly fit = new FitAddon();
  exitCode: number | null = null;
  private opened = false;
  /** 已经挂上宿主（attach 发出去了，还没 detach）。 */
  private subscribed = false;
  /** 快照或补的那段已经写进来：之后的 data 接着写。 */
  private ready = false;
  /** 写进来的输出到了哪儿；null：还没取过快照。 */
  private mark: TermMark | null = null;
  private listening = false;
  /** xterm 里已经写过东西：没有 mark 时（上次取快照失败）重放之前先清屏，免得重复。 */
  private dirty = false;
  /** 宿主重启后挂上时宿主不认识它（isUnknownTerm）：恢复后的第一段输出先清屏。 */
  private resetOnData = false;
  /** 每次挂上加一：摘下又挂回时，上一次还没回来的回包不再写进来。 */
  private loadSeq = 0;
  private disposed = false;
  private readonly offs: (() => void)[] = [];
  private onExitChange: ((code: number | null) => void) | null = null;

  constructor(readonly termId: string) {
    this.host = document.createElement("div");
    this.host.className = "terminal-host";
    this.term = new Terminal({
      fontFamily: 'Menlo, Consolas, "Cascadia Mono", monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: TERMINAL_SCROLLBACK,
      // OSC 8 超链接：不设的话 xterm 先 confirm 再 window.open，新窗口被主进程拒掉，点了什么都没有。
      // 显示的文字可能和真正的目标不一样：悬停时用 title 把目标亮出来（原来 confirm 框里能看到）。
      linkHandler: {
        activate: (_e, text) => openTerminalLink(text),
        hover: (_e, text) => {
          this.host.title = text;
        },
        leave: () => {
          this.host.removeAttribute("title");
        },
      },
    });
    this.term.loadAddon(this.fit);
    // 普通文本里的 URL（只认 http / https）。
    this.term.loadAddon(new WebLinksAddon((_e, uri) => openTerminalLink(uri)));
    const input = this.term.onData((d) => termPort().write(termId, d));
    this.offs.push(() => input.dispose());
    // Windows / Linux 的 Ctrl+C / Ctrl+V（见 terminal-keys）。preventDefault 让菜单里的粘贴快捷键不再触发第二次。
    this.term.attachCustomKeyEventHandler((e) => {
      const action = clipboardAction(e, platform(), this.term.hasSelection());
      if (!action) return true;
      if (e.type === "keydown") {
        e.preventDefault();
        if (action === "copy") this.copySelection();
        else if (action === "paste") this.paste();
      }
      return false;
    });
  }

  get attached(): boolean {
    return this.host.isConnected;
  }

  /** 挂到页面上；第一次挂时才 open（xterm 要在文档里才量得出字宽）。 */
  attach(container: HTMLElement, onExitChange: (code: number | null) => void): void {
    container.appendChild(this.host);
    this.onExitChange = onExitChange;
    if (!this.opened) {
      this.opened = true;
      this.term.open(this.host);
      loadRenderer(this.term);
    }
  }

  /** 从页面上摘下来，同时退订：之后的输出等挂回来时补。 */
  detach(): void {
    this.onExitChange = null;
    this.host.remove();
    this.unsubscribe();
  }

  private unsubscribe(): void {
    if (!this.subscribed) return;
    this.subscribed = false;
    this.ready = false;
    termPort().detach(this.termId);
  }

  /**
   * 挂上宿主，写进还没看到的输出。第一次取整份快照（mark 为 null）；之前要先量好尺寸：新建的 xterm 是 80x24，按那个宽度重放按 200 列画的屏幕会错行。
   * 之后（摘下又挂回）只取 mark 之后的。宿主在同一条 port 上按顺序发数据事件和 attach 的回包：回包之前到的数据都已包含在回包里，直接丢弃。
   */
  load(): void {
    if (this.subscribed || this.disposed) return;
    this.subscribed = true;
    this.ready = false;
    if (!this.listening) {
      this.listening = true;
      const port = termPort();
      this.offs.push(
        port.onData(this.termId, (data) => {
          // 流控：写进 xterm 以后才 ack；不写的（回包之前到的，已经在回包里）当场 ack。
          if (!this.ready) {
            port.ack(this.termId, data.length);
            return;
          }
          // 宿主重启后不认识的终端恢复了：旧屏幕清掉再写新的（不然新画面叠在旧的上面）。
          if (this.resetOnData) {
            this.resetOnData = false;
            this.term.reset();
          }
          // 窗口藏着（托盘、最小化）时 xterm 的写入回调被节流到一秒一次以上：收到就 ack，免得宿主暂停读、claude 卡在输出上。
          if (document.hidden) {
            port.ack(this.termId, data.length);
            this.term.write(data);
          } else this.term.write(data, () => port.ack(this.termId, data.length));
          this.dirty = true;
          if (this.mark) this.mark = { epoch: this.mark.epoch, end: this.mark.end + data.length };
          // 退出后又收到数据，说明终端被重新打开（续接）了。
          if (this.exitCode !== null) this.setExit(null);
        }),
        port.onExit(this.termId, (code) => this.setExit(code)),
        // 宿主没了、终端起不来：这两种退出宿主说不了，主进程补一条（BTL-300）。
        api.onPtyExit((id, code, reason) => {
          if (id !== this.termId) return;
          // 起不来的原因写在终端里（退出提示只说起不来），用户不用去翻日志。
          if (reason) this.term.write(`\r\n\x1b[31m${reason.replace(/\r?\n/g, "\r\n")}\x1b[0m\r\n`);
          this.setExit(code);
        }),
        // 换了新 port（宿主崩了重启）：挂着的重新挂；mark 是旧宿主的，补不上，宿主会回整份快照。
        port.onReconnect(() => {
          if (!this.subscribed || this.disposed) return;
          this.subscribed = false;
          this.load();
        }),
      );
    }
    const seq = ++this.loadSeq;
    const mark = this.mark;
    void termPort()
      .attach(this.termId, mark)
      .then((snap: TermAttached) => {
        if (this.disposed || !this.subscribed || seq !== this.loadSeq) return;
        // 宿主不认识这个终端（宿主重启过、它还没被恢复）：别清掉屏幕上原来的内容和「宿主重启了」的提示，等恢复了的新输出。
        if (isUnknownTerm(snap)) {
          this.mark = null;
          this.ready = true;
          this.resetOnData = true;
          return;
        }
        this.resetOnData = false;
        if (snap.reset || (mark === null && this.dirty)) this.term.reset();
        this.term.write(snap.data);
        this.dirty = true;
        this.mark = snap.mark;
        this.setExit(snap.exitCode);
        this.ready = true;
      })
      .catch((e) => {
        // 取失败了：照样接着收（不然屏幕就停了），但 mark 作废，下次挂回来清屏取整份。
        if (this.subscribed && seq === this.loadSeq) {
          this.mark = null;
          this.ready = true;
        }
        // port 换了（宿主重启）：onReconnect 会重新挂，不是错。
        if (!(e instanceof EndpointClosedError)) reportError(e);
      });
  }

  private setExit(code: number | null): void {
    this.exitCode = code;
    this.onExitChange?.(code);
  }

  copySelection(): void {
    api.clipboardWrite(this.term.getSelection()).catch(reportError);
    this.term.clearSelection();
  }

  paste(): void {
    // term.paste 处理换行和 claude 打开的 bracketed paste，多行文本不会被逐行当成回车提交。
    api.clipboardRead().then((text) => (text ? this.term.paste(text) : termPort().write(this.termId, CTRL_V)), reportError);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs) off();
    this.unsubscribe();
    this.term.dispose();
    this.host.remove();
  }
}

/** 宿主里没有这个终端（没开过、宿主重启后还没恢复）：空数据、没有退出码、epoch 为 0（真开过的终端 epoch 不会是 0）。 */
export function isUnknownTerm(snap: TermAttached): boolean {
  return snap.mark.epoch === 0 && snap.data === "" && snap.exitCode === null;
}

let cache: LruCache<LiveTerminal> | null = null;
/** 最近看过的几个终端（BTL-242）。第一次用到时才建：模块加载时（比如测试里）还没有 window。 */
export function terminalCache(): LruCache<LiveTerminal> {
  cache ??= new LruCache<LiveTerminal>(terminalCacheMaxPref() ?? TERMINAL_CACHE_MAX, (_id, t) => t.dispose());
  return cache;
}
