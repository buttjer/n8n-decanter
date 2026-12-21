import { styleText } from "node:util";

type Format = Parameters<typeof styleText>[0];

export interface Style {
  bold(text: string): string;
  dim(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  red(text: string): string;
  brand(text: string): string;
  link(text: string, url: string): string;
}

const BRAND_RGB = "225;133;40";
const BRAND_XTERM256 = 172;

/**
 * How many colors this stream will really render. `hasColors` exists only on
 * TTY write streams and honors `NO_COLOR`/`FORCE_COLOR`/`TERM` itself; when the
 * stream isn't a TTY, colorization can only have come from `FORCE_COLOR`, whose
 * documented levels are 1 = 16, 2 = 256, 3 = truecolor.
 */
function colorBits(stream: NodeJS.WriteStream): 24 | 8 | 4 {
  if (typeof stream.hasColors === "function") {
    return stream.hasColors(2 ** 24) ? 24 : stream.hasColors(256) ? 8 : 4;
  }
  return process.env.FORCE_COLOR === "3" ? 24 : process.env.FORCE_COLOR === "2" ? 8 : 4;
}

export function makeStyle(stream: NodeJS.WriteStream): Style {
  const s = (format: Format, text: string): string => styleText(format, text, { stream });
  return {
    bold: (t) => s("bold", t),
    dim: (t) => s("dim", t),
    green: (t) => s("green", t),
    yellow: (t) => s("yellow", t),
    red: (t) => s("red", t),
    brand: (t) => {
      if (s("red", "x") === "x") return t;
      const bits = colorBits(stream);
      if (bits === 24) return `\x1b[38;2;${BRAND_RGB}m${t}\x1b[39m`;
      if (bits === 8) return `\x1b[38;5;${BRAND_XTERM256}m${t}\x1b[39m`;
      return s("red", t);
    },
    link: (text, url) =>
      stream.isTTY ? `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\` : text === url ? url : `${text} ${url}`,
  };
}

export const style = makeStyle(process.stdout);
export const styleErr = makeStyle(process.stderr);

export function transientLine(): { show(text: string): void; clear(): void } {
  let pending = false;
  return {
    show(text) {
      if (!process.stdout.isTTY) return;
      process.stdout.write(text);
      pending = true;
    },
    clear() {
      if (pending) process.stdout.write("\r\x1b[2K");
      pending = false;
    },
  };
}
