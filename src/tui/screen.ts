export const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  inverse: "\x1b[7m",
  black: "\x1b[30m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  bgCyan: "\x1b[46m",
  bgBlue: "\x1b[44m",
  bgBlack: "\x1b[40m",
  enterAltScreen: "\x1b[?1049h",
  exitAltScreen: "\x1b[?1049l",
  clearHome: "\x1b[2J\x1b[H",
  home: "\x1b[H",
  clearLineRight: "\x1b[K",
  clearBelow: "\x1b[J",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
} as const;

export type KeyName =
  | "up"
  | "down"
  | "left"
  | "right"
  | "pageup"
  | "pagedown"
  | "home"
  | "end"
  | "enter"
  | "escape"
  | "ctrl-c"
  | "ctrl-u"
  | "ctrl-w"
  | "tab"
  | "shift-tab"
  | "backspace"
  | "delete"
  | "space"
  | "char";

export interface NormalizedKey {
  name: KeyName;
  char?: string;
}

const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
const CSI_PREFIX_RE = /^\x1b\[([0-9;?]*[ -/]*[@-~])/;
const SS3_PREFIX_RE = /^\x1bO([A-Za-z])/;

export function isUnicodeSupported(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.NO_UNICODE === "1" || env.TERM === "dumb") {
    return false;
  }
  if (platform !== "win32") {
    return true;
  }
  // Modern Windows Terminal, ConPTY (PSModulePath), VS Code, or ConEmu all support UTF-8 box drawing
  return Boolean(
    env.WT_SESSION ||
      env.TERM_PROGRAM ||
      env.ConEmuTask ||
      env.PSModulePath ||
      env.TERM,
  );
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_STRIP_RE, "");
}

/**
 * Computes terminal display column width (0 combining/VS16, 2 CJK/Emoji, 1 standard).
 */
export function charDisplayWidth(cp: number): number {
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0x200d ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6b) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function visibleLength(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const glyph of plain) {
    const cp = glyph.codePointAt(0);
    if (cp !== undefined) {
      width += charDisplayWidth(cp);
    }
  }
  return width;
}

/**
 * Truncates an ANSI-styled string to at most `maxWidth` visible display columns
 * without leaving unclosed escape sequences or splitting wide glyphs past `maxWidth`.
 */
export function truncateAnsi(
  text: string,
  maxWidth: number,
  ellipsis = "…",
): string {
  if (maxWidth <= 0) return "";
  if (visibleLength(text) <= maxWidth) return text;

  const ellipsisWidth = Math.max(1, visibleLength(ellipsis));
  const target = maxWidth > ellipsisWidth ? maxWidth - ellipsisWidth : maxWidth;
  let visible = 0;
  let out = "";
  let hasAnsi = false;
  let i = 0;

  while (i < text.length) {
    if (text[i] === "\x1b") {
      const rest = text.slice(i);
      const csi = CSI_PREFIX_RE.exec(rest);
      if (csi) {
        out += csi[0];
        hasAnsi = true;
        i += csi[0].length;
        continue;
      }
      const ss3 = SS3_PREFIX_RE.exec(rest);
      if (ss3) {
        out += ss3[0];
        hasAnsi = true;
        i += ss3[0].length;
        continue;
      }
    }

    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const w = charDisplayWidth(cp);
    if (visible + w > target) break;
    out += ch;
    visible += w;
    i += ch.length;
  }

  if (maxWidth > ellipsisWidth) {
    out += ellipsis;
  }
  if (hasAnsi) {
    out += ANSI.reset;
  }
  return out;
}

/**
 * Word- and token-wraps an ANSI-styled string so every output line fits
 * `<= maxWidth` visible display columns while preserving active SGR styles.
 */
export function wrapAnsi(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [""];

  const segments = text.split(/\r?\n/);
  const result: string[] = [];

  type WrapToken =
    | { type: "ansi"; raw: string; isSgr: boolean; isReset: boolean }
    | { type: "glyph"; ch: string; width: number; isSpace: boolean };

  for (const seg of segments) {
    if (visibleLength(seg) <= maxWidth) {
      result.push(seg);
      continue;
    }

    const tokens: WrapToken[] = [];
    let i = 0;
    while (i < seg.length) {
      if (seg[i] === "\x1b") {
        const rest = seg.slice(i);
        const csi = CSI_PREFIX_RE.exec(rest);
        if (csi) {
          const seq = csi[0];
          const isSgr = seq.endsWith("m");
          const params = seq.slice(2, -1);
          const isReset =
            isSgr && (params === "" || params === "0" || params.split(";").includes("0"));
          tokens.push({ type: "ansi", raw: seq, isSgr, isReset });
          i += seq.length;
          continue;
        }
        const ss3 = SS3_PREFIX_RE.exec(rest);
        if (ss3) {
          tokens.push({ type: "ansi", raw: ss3[0], isSgr: false, isReset: false });
          i += ss3[0].length;
          continue;
        }
      }

      const cp = seg.codePointAt(i);
      if (cp === undefined) break;
      const ch = String.fromCodePoint(cp);
      const width = charDisplayWidth(cp);
      tokens.push({ type: "glyph", ch, width, isSpace: ch === " " || ch === "\t" });
      i += ch.length;
    }

    const segLines: string[] = [];
    let activeSgr: string[] = [];
    let cur = "";
    let curVis = 0;
    let hasAnsiInCur = false;
    let hadNonSpace = false;
    let lastSpace: {
      curAtSpace: string;
      hasAnsiAtSpace: boolean;
      resumeIdx: number;
      sgrAtSpace: string[];
    } | null = null;

    let ti = 0;
    while (ti < tokens.length) {
      const tok = tokens[ti];
      if (tok.type === "ansi") {
        cur += tok.raw;
        hasAnsiInCur = true;
        if (tok.isReset) {
          activeSgr = [];
        } else if (tok.isSgr) {
          activeSgr.push(tok.raw);
        }
        ti += 1;
        continue;
      }

      if (curVis > 0 && curVis + tok.width > maxWidth) {
        if (tok.isSpace) {
          segLines.push(
            cur + (hasAnsiInCur && activeSgr.length > 0 ? ANSI.reset : ""),
          );
          cur = activeSgr.join("");
          curVis = 0;
          hasAnsiInCur = cur.length > 0;
          hadNonSpace = false;
          lastSpace = null;
          ti += 1;
          continue;
        }
        if (lastSpace) {
          segLines.push(
            lastSpace.curAtSpace +
              (lastSpace.hasAnsiAtSpace && lastSpace.sgrAtSpace.length > 0
                ? ANSI.reset
                : ""),
          );
          activeSgr = [...lastSpace.sgrAtSpace];
          cur = activeSgr.join("");
          curVis = 0;
          hasAnsiInCur = cur.length > 0;
          hadNonSpace = false;
          ti = lastSpace.resumeIdx;
          lastSpace = null;
          continue;
        }
        segLines.push(
          cur + (hasAnsiInCur && activeSgr.length > 0 ? ANSI.reset : ""),
        );
        cur = activeSgr.join("");
        curVis = 0;
        hasAnsiInCur = cur.length > 0;
        hadNonSpace = false;
        lastSpace = null;
        continue;
      }

      if (tok.isSpace && hadNonSpace) {
        lastSpace = {
          curAtSpace: cur,
          hasAnsiAtSpace: hasAnsiInCur,
          resumeIdx: ti + 1,
          sgrAtSpace: [...activeSgr],
        };
      } else if (!tok.isSpace) {
        hadNonSpace = true;
      }

      cur += tok.ch;
      curVis += tok.width;
      ti += 1;
    }

    if (curVis > 0 || segLines.length === 0) {
      segLines.push(cur + (hasAnsiInCur && activeSgr.length > 0 ? ANSI.reset : ""));
    }
    result.push(...segLines);
  }

  return result;
}

/**
 * Truncates or pads an ANSI-styled string to an exact visible width.
 */
export function padAnsi(
  text: string,
  width: number,
  align: "left" | "right" | "center" = "left",
): string {
  if (width <= 0) return "";
  const clipped = truncateAnsi(text, width);
  const len = visibleLength(clipped);
  const gap = Math.max(0, width - len);
  if (gap === 0) return clipped;
  if (align === "right") return " ".repeat(gap) + clipped;
  if (align === "center") {
    const leftPad = Math.floor(gap / 2);
    const rightPad = gap - leftPad;
    return " ".repeat(leftPad) + clipped + " ".repeat(rightPad);
  }
  return clipped + " ".repeat(gap);
}

/**
 * Renders a bordered box of exact outer `width`, wrapping/truncating lines safely.
 */
export function renderBox(
  title: string,
  lines: string[],
  width: number,
  unicode = true,
  borderColor: string = ANSI.gray,
): string[] {
  const outerWidth = Math.max(12, width);
  const innerWidth = outerWidth - 4;
  const ch = unicode
    ? { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" }
    : { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|" };

  const cleanTitle = title.trim();
  const titleBadge = cleanTitle
    ? ` ${truncateAnsi(cleanTitle, Math.max(4, innerWidth))} `
    : "";
  const titleVisLen = visibleLength(titleBadge);
  const dashFill = Math.max(0, outerWidth - 3 - titleVisLen);
  const top =
    `${borderColor}${ch.tl}${ch.h}${ANSI.reset}` +
    (titleBadge ? `${ANSI.bold}${ANSI.cyan}${titleBadge}${ANSI.reset}` : "") +
    `${borderColor}${ch.h.repeat(dashFill)}${ch.tr}${ANSI.reset}`;

  const body = lines.map((line) => {
    const padded = padAnsi(line, innerWidth);
    return `${borderColor}${ch.v}${ANSI.reset} ${padded} ${borderColor}${ch.v}${ANSI.reset}`;
  });

  const bottom = `${borderColor}${ch.bl}${ch.h.repeat(outerWidth - 2)}${ch.br}${ANSI.reset}`;
  return [top, ...body, bottom];
}

/**
 * Renders a proportional horizontal bar of exact `width`.
 */
export function renderBar(
  ratio: number,
  width: number,
  unicode = true,
): string {
  const w = Math.max(4, width);
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(clamped * w);
  const fullChar = unicode ? "█" : "#";
  const emptyChar = unicode ? "░" : "-";
  return `${ANSI.cyan}${fullChar.repeat(filled)}${ANSI.gray}${emptyChar.repeat(w - filled)}${ANSI.reset}`;
}

/**
 * Parses a raw stdin Buffer (including Windows ConPTY, SS3 arrows, and pasted text)
 * into normalized key events.
 */
export function parseRawKeyBuffer(buf: Buffer): NormalizedKey[] {
  const s = buf.toString("utf8");
  const keys: NormalizedKey[] = [];
  let i = 0;

  while (i < s.length) {
    const ch = s[i];

    if (ch === "\x03") {
      keys.push({ name: "ctrl-c" });
      i += 1;
      continue;
    }
    if (ch === "\x15") {
      keys.push({ name: "ctrl-u" });
      i += 1;
      continue;
    }
    if (ch === "\x17") {
      keys.push({ name: "ctrl-w" });
      i += 1;
      continue;
    }

    if (ch === "\r") {
      keys.push({ name: "enter" });
      i += s[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === "\n") {
      keys.push({ name: "enter" });
      i += 1;
      continue;
    }

    if (ch === "\t") {
      keys.push({ name: "tab" });
      i += 1;
      continue;
    }

    if (ch === "\x08" || ch === "\x7f") {
      keys.push({ name: "backspace" });
      i += 1;
      continue;
    }

    if (ch === "\x1b") {
      const rest = s.slice(i);
      if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) {
        keys.push({ name: "up" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) {
        keys.push({ name: "down" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) {
        keys.push({ name: "right" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) {
        keys.push({ name: "left" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[Z")) {
        keys.push({ name: "shift-tab" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[5~")) {
        keys.push({ name: "pageup" });
        i += 4;
        continue;
      }
      if (rest.startsWith("\x1b[6~")) {
        keys.push({ name: "pagedown" });
        i += 4;
        continue;
      }
      if (rest.startsWith("\x1b[H") || rest.startsWith("\x1bOH")) {
        keys.push({ name: "home" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[1~")) {
        keys.push({ name: "home" });
        i += 4;
        continue;
      }
      if (rest.startsWith("\x1b[F") || rest.startsWith("\x1bOF")) {
        keys.push({ name: "end" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[4~")) {
        keys.push({ name: "end" });
        i += 4;
        continue;
      }
      if (rest.startsWith("\x1b[3~")) {
        keys.push({ name: "delete" });
        i += 4;
        continue;
      }

      const csi = CSI_PREFIX_RE.exec(rest);
      if (csi) {
        i += csi[0].length;
        continue;
      }
      const ss3 = SS3_PREFIX_RE.exec(rest);
      if (ss3) {
        i += ss3[0].length;
        continue;
      }

      keys.push({ name: "escape" });
      i += 1;
      continue;
    }

    if (ch === " ") {
      keys.push({ name: "space", char: " " });
      i += 1;
      continue;
    }

    const cp = s.codePointAt(i);
    if (cp !== undefined && cp >= 0x20 && cp !== 0x7f) {
      const glyph = String.fromCodePoint(cp);
      keys.push({ name: "char", char: glyph });
      i += glyph.length;
      continue;
    }

    i += 1;
  }

  return keys;
}

export class ScreenSession {
  private readonly stdin: NodeJS.ReadStream;
  private readonly stdout: NodeJS.WriteStream;
  private wasRaw = false;
  private started = false;
  private onDataListener?: (buf: Buffer) => void;
  private onResizeListener?: () => void;
  private onSigListener?: () => void;

  constructor(
    stdin: NodeJS.ReadStream = process.stdin,
    stdout: NodeJS.WriteStream = process.stdout,
  ) {
    this.stdin = stdin;
    this.stdout = stdout;
  }

  getSize(): { cols: number; rows: number } {
    return {
      cols: Math.max(60, this.stdout.columns || 100),
      rows: Math.max(20, this.stdout.rows || 30),
    };
  }

  start(handlers: {
    onKeys: (keys: NormalizedKey[]) => void;
    onResize: () => void;
    onInterrupt: () => void;
  }): void {
    if (this.started) return;
    this.started = true;
    this.wasRaw = Boolean(this.stdin.isRaw);
    if (typeof this.stdin.setRawMode === "function") {
      this.stdin.setRawMode(true);
    }
    this.stdin.resume();

    this.stdout.write(ANSI.enterAltScreen + ANSI.clearHome + ANSI.hideCursor);

    this.onDataListener = (buf: Buffer) => {
      const parsed = parseRawKeyBuffer(buf);
      if (parsed.length > 0) {
        handlers.onKeys(parsed);
      }
    };
    this.onResizeListener = () => handlers.onResize();
    this.onSigListener = () => handlers.onInterrupt();

    this.stdin.on("data", this.onDataListener);
    this.stdout.on("resize", this.onResizeListener);
    process.on("SIGINT", this.onSigListener);
    process.on("SIGTERM", this.onSigListener);
    if (process.platform === "win32") {
      process.on("SIGBREAK", this.onSigListener);
    }
  }

  draw(lines: string[]): void {
    if (!this.started) return;
    const { cols, rows } = this.getSize();
    const frameLines = lines
      .slice(0, rows)
      .map((line) => truncateAnsi(line, cols) + ANSI.clearLineRight);
    const payload =
      ANSI.home + frameLines.join("\r\n") + ANSI.clearBelow;
    this.stdout.write(payload);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.onDataListener) {
      this.stdin.removeListener("data", this.onDataListener);
    }
    if (this.onResizeListener) {
      this.stdout.removeListener("resize", this.onResizeListener);
    }
    if (this.onSigListener) {
      process.removeListener("SIGINT", this.onSigListener);
      process.removeListener("SIGTERM", this.onSigListener);
      if (process.platform === "win32") {
        process.removeListener("SIGBREAK", this.onSigListener);
      }
    }
    if (typeof this.stdin.setRawMode === "function") {
      try {
        this.stdin.setRawMode(this.wasRaw);
      } catch {
        // ignore raw mode restore failure
      }
    }
    this.stdin.pause();
    this.stdout.write(ANSI.showCursor + ANSI.reset + ANSI.exitAltScreen);
  }
}
