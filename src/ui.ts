/**
 * Small terminal styling layer shared by CLI, wizard and analyze progress.
 * Colors are emitted only to TTY streams and are disabled by NO_COLOR.
 */

export interface UiStream {
  readonly isTTY?: boolean | undefined;
}

export type BadgeTone =
  | "ok"
  | "pass"
  | "success"
  | "fail"
  | "error"
  | "warn"
  | "warning"
  | "skip"
  | "skipped"
  | "neutral"
  | "info"
  | "accent";

export interface Ui {
  enabled(): boolean;
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  blue(text: string): string;
  magenta(text: string): string;
  cyan(text: string): string;
  gray(text: string): string;
  heading(text: string): string;
  title(text: string, subtitle?: string): string;
  badge(text: string, tone: BadgeTone): string;
  statusBadge(status: string, label?: string): string;
  separator(width?: number, label?: string): string;
}

const ANSI_ESCAPE_GLOBAL = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESCAPE_AT_START = /^\u001b\[[0-9;?]*[ -/]*[@-~]/;

const BADGE_STYLES: Record<BadgeTone, readonly [foreground: string, background: string]> = {
  ok: ["30", "42"],
  pass: ["30", "42"],
  success: ["30", "42"],
  fail: ["97", "41"],
  error: ["97", "41"],
  warn: ["30", "43"],
  warning: ["30", "43"],
  skip: ["97", "100"],
  skipped: ["97", "100"],
  neutral: ["97", "100"],
  info: ["30", "46"],
  accent: ["97", "45"],
};

const STATUS_BADGES: Readonly<Record<string, readonly [BadgeTone, string]>> = {
  passed: ["pass", "PASS"],
  pass: ["pass", "PASS"],
  failed: ["fail", "FAIL"],
  fail: ["fail", "FAIL"],
  error: ["fail", "ERROR"],
  warn: ["warn", "WARN"],
  warning: ["warn", "WARN"],
  skipped: ["skip", "SKIPPED"],
  skip: ["skip", "SKIPPED"],
  not_configured: ["skip", "NOT_CONFIGURED"],
  ok: ["ok", "OK"],
  success: ["ok", "OK"],
  info: ["info", "INFO"],
};

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_GLOBAL, "");
}

export function visibleWidth(text: string): number {
  return stripAnsi(text).length;
}

/** Truncates a string to a terminal width while preserving ANSI SGR sequences. */
export function truncateAnsi(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  const limit = Math.max(0, maxWidth - 1);
  let result = "";
  let visible = 0;
  let index = 0;
  let hadAnsi = false;
  while (index < text.length && visible < limit) {
    if (text.charCodeAt(index) === 0x1b) {
      const match = ANSI_ESCAPE_AT_START.exec(text.slice(index));
      if (match) {
        result += match[0];
        hadAnsi = true;
        index += match[0].length;
        continue;
      }
    }
    result += text[index]!;
    visible += 1;
    index += 1;
  }
  return `${result}…${hadAnsi ? "\u001b[0m" : ""}`;
}

export function isColorEnabled(stream: UiStream = process.stdout): boolean {
  const noColor = process.env.NO_COLOR;
  if (noColor !== undefined && noColor !== "") return false;
  if (process.env.TERM === "dumb") return false;
  return Boolean(stream.isTTY);
}

export function createUi(stream: UiStream = process.stdout): Ui {
  const paint = (open: string, close: string) => (text: string): string =>
    isColorEnabled(stream) ? `\u001b[${open}m${text}\u001b[${close}m` : text;

  const bold = paint("1", "22");
  const dim = paint("2", "22");
  const red = paint("31", "39");
  const green = paint("32", "39");
  const yellow = paint("33", "39");
  const blue = paint("34", "39");
  const magenta = paint("35", "39");
  const cyan = paint("36", "39");
  const gray = paint("90", "39");
  const heading = paint("1;36", "0");
  const title = (text: string, subtitle?: string): string =>
    subtitle !== undefined && subtitle !== "" ? `${heading(text)} ${dim(subtitle)}` : heading(text);

  const badge = (text: string, tone: BadgeTone): string => {
    if (!isColorEnabled(stream)) return text;
    const [foreground, background] = BADGE_STYLES[tone];
    return `\u001b[1;${foreground};${background}m ${text} \u001b[0m`;
  };

  const statusBadge = (status: string, label?: string): string => {
    const key = status.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const mapped = STATUS_BADGES[key];
    if (mapped) return badge(label ?? mapped[1], mapped[0]);
    return badge(label ?? status.toUpperCase(), "neutral");
  };

  const separator = (width = 48, label?: string): string => {
    const total = Math.max(3, Math.floor(width));
    if (label === undefined || label === "") return dim("─".repeat(total));
    const labelWidth = visibleWidth(label);
    if (labelWidth + 4 >= total) return bold(label);
    const inner = total - labelWidth - 2;
    const left = Math.floor(inner / 2);
    const right = inner - left;
    return `${dim("─".repeat(left))} ${bold(label)} ${dim("─".repeat(right))}`;
  };

  return {
    enabled: () => isColorEnabled(stream),
    bold,
    dim,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    gray,
    heading,
    title,
    badge,
    statusBadge,
    separator,
  };
}

export const ui = createUi(process.stdout);
export const errUi = createUi(process.stderr);
