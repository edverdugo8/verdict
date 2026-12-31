export type Lang = "js" | "py";

export interface StringToken {
  /** Index of the opening quote. */
  start: number;
  /** Index just after the closing quote. */
  end: number;
  value: string;
  /** True for template strings with `${}` and Python f-strings with `{}`. */
  interpolated: boolean;
}

export interface CommentToken {
  start: number;
  end: number;
  text: string;
}

export interface Scan {
  /** Same length as the source, with comments and string contents replaced by spaces. Quotes stay. */
  code: string;
  strings: Map<number, StringToken>;
  comments: CommentToken[];
}

export function langOf(file: string): Lang | null {
  if (/\.(?:[cm]?[jt]sx?)$/i.test(file)) return "js";
  return /\.pyi?$/i.test(file) ? "py" : null;
}

export function scan(text: string, lang: Lang): Scan {
  return lang === "js" ? scanJs(text) : scanPy(text);
}

function blanker(text: string) {
  const out = text.split("");
  return {
    out,
    blank(from: number, to: number) {
      for (let i = from; i < to && i < out.length; i += 1) if (out[i] !== "\n") out[i] = " ";
    },
  };
}

const BEFORE_REGEX = /(?:^|[^\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/;

function scanJs(text: string): Scan {
  const { out, blank } = blanker(text);
  const strings: Scan["strings"] = new Map();
  const comments: CommentToken[] = [];
  const templates: { token: StringToken; depth: number }[] = [];
  let depth = 0;
  let last = -1; // index of the last significant code character
  let i = 0;

  /** Consumes template text from `from` until the closing backtick or the next `${`. */
  const template = (token: StringToken, from: number): number => {
    let j = from;
    while (j < text.length) {
      if (text[j] === "\\") j += 2;
      else if (text[j] === "`") {
        blank(from, j);
        token.end = j + 1;
        token.value = text.slice(token.start + 1, j);
        last = j;
        return j + 1;
      } else if (text[j] === "$" && text[j + 1] === "{") {
        blank(from, j);
        token.interpolated = true;
        templates.push({ token, depth });
        last = j + 1;
        return j + 2;
      } else j += 1;
    }
    blank(from, text.length);
    token.end = text.length;
    return text.length;
  };

  const regexAllowed = (): boolean => {
    if (last < 0) return true;
    const c = text.charAt(last);
    if (c === ">") return text[last - 1] === "=";
    if ("([{,;=:!&|?+-*%~^".includes(c)) return true;
    return BEFORE_REGEX.test(text.slice(Math.max(0, last - 11), last + 1));
  };

  while (i < text.length) {
    const c = text.charAt(i);
    const next = text[i + 1];
    if (c === "/" && (next === "/" || next === "*")) {
      const close = text.indexOf(next === "/" ? "\n" : "*/", i + 2);
      const end = close === -1 ? text.length : next === "/" ? close : close + 2;
      comments.push({ start: i, end, text: text.slice(i, end) });
      blank(i, end);
      i = end;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      if (text[j] === c) {
        strings.set(i, { start: i, end: j + 1, value: text.slice(i + 1, j), interpolated: false });
        blank(i + 1, j);
        last = j;
        i = j + 1;
      } else i += 1; // An apostrophe in JSX text, not a string.
    } else if (c === "`") {
      const token: StringToken = { start: i, end: i + 1, value: "", interpolated: false };
      strings.set(i, token);
      i = template(token, i + 1);
    } else if (c === "/" && regexAllowed()) {
      const match = /^\/(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/.exec(text.slice(i, i + 2000));
      if (match) {
        blank(i + 1, i + match[0].length);
        last = i + match[0].length - 1;
        i += match[0].length;
      } else {
        last = i;
        i += 1;
      }
    } else {
      const top = templates.at(-1);
      if (c === "}" && top && top.depth === depth) {
        templates.pop();
        i = template(top.token, i + 1);
        continue;
      }
      if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      if (c > " ") last = i;
      i += 1;
    }
  }
  return { code: out.join(""), strings, comments };
}

function scanPy(text: string): Scan {
  const { out, blank } = blanker(text);
  const strings: Scan["strings"] = new Map();
  const comments: CommentToken[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === "#") {
      const newline = text.indexOf("\n", i);
      const end = newline === -1 ? text.length : newline;
      comments.push({ start: i, end, text: text.slice(i, end) });
      blank(i, end);
      i = end;
    } else if (c === '"' || c === "'") {
      const quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      const prefix = /(?:^|[^\w])([a-zA-Z]{1,2})$/.exec(text.slice(Math.max(0, i - 3), i))?.[1] ?? "";
      let j = i + quote.length;
      while (j < text.length && !text.startsWith(quote, j) && (quote.length === 3 || text[j] !== "\n")) {
        j += text[j] === "\\" ? 2 : 1;
      }
      j = Math.min(j, text.length);
      const closed = text.startsWith(quote, j);
      const value = text.slice(i + quote.length, j);
      const end = closed ? j + quote.length : j;
      strings.set(i, { start: i, end, value, interpolated: /[fF]/.test(prefix) && value.includes("{") });
      blank(i + quote.length, j);
      i = end;
    } else i += 1;
  }
  return { code: out.join(""), strings, comments };
}

/** Maps character offsets to 1-based line numbers. */
export function lineIndex(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((starts[mid] as number) <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

/** Index of the bracket that closes the one at `open`. */
export function closing(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    const c = code.charAt(i);
    if ("([{".includes(c)) depth += 1;
    else if (")]}".includes(c)) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return code.length;
}
