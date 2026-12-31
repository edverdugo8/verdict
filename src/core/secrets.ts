export interface SecretMatch {
  kind: string;
  confidence: "known" | "suspected";
  start: number;
  end: number;
  value: string;
}

const KNOWN: { kind: string; pattern: RegExp }[] = [
  { kind: "AWS access key", pattern: /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g },
  { kind: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { kind: "GitLab token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: "Anthropic API key", pattern: /\bsk-ant-[a-z0-9]+-[A-Za-z0-9_-]{24,}/g },
  { kind: "OpenAI API key", pattern: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})/g },
  { kind: "Stripe live key", pattern: /\b[sr]k_live_[A-Za-z0-9]{20,}\b/g },
  { kind: "Slack token", pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{20,}/g },
  { kind: "Slack webhook", pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/g },
  { kind: "Google API key", pattern: /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g },
  { kind: "npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "PyPI token", pattern: /\bpypi-AgE[A-Za-z0-9_-]{50,}/g },
  { kind: "SendGrid API key", pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g },
  { kind: "Hugging Face token", pattern: /\bhf_[A-Za-z0-9]{34,}\b/g },
  { kind: "private key", pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----(?:[A-Za-z0-9+/=\s\\]+?-----END (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----|(?:\s*\n[ \t]*[A-Za-z0-9+/=]{16,}(?=\s|$))+)?/g },
];

const SECRET_NAME = "[\\w.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth[_-]?key)[\\w-]*";
/** `apiKey = "..."`, `"api_key": "..."`. */
const QUOTED = new RegExp(`${SECRET_NAME}["'\`]?\\s*(?::\\s*[\\w<>| ]+\\s*)?(?:=>|[:=])\\s*(["'\`])([^"'\`\\s]{12,})\\1`, "gi");
/** `API_KEY=...` in .env, YAML, TOML and INI files. */
const UNQUOTED = new RegExp(`^\\s*(?:export\\s+)?(?:- )?${SECRET_NAME}\\s*[:=]\\s*([^\\s"'#]{12,})\\s*(?:#.*)?$`, "gim");
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}/g;
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"'`]+:([^\s:/@"'`]{6,})@([^\s/"'`:]+)/gi;
const LONG_STRING = /(["'`])([A-Za-z0-9+/_=-]{32,})\1/g;

const PLACEHOLDER = /example|placeholder|changeme|change[_-]me|your[_-]|xxxx|\*{3,}|\.\.\.|dummy|redacted|insert|replace|<[^>]+>|\$\{|\{\{|^process\.|^os\.|^env[.(]|^import\.meta/i;

/** Shannon entropy in bits per character. */
export function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}

function looksRandom(value: string, minEntropy: number): boolean {
  if (PLACEHOLDER.test(value) || /^(?:https?:|\.{0,2}\/|data:|sha\d{3}-)/.test(value)) return false;
  // Dotted or dashed words, such as translation keys and slugs.
  if (/^[a-z]+\d{0,3}(?:[._:/-][a-z]+\d{0,3})+$/i.test(value)) return false;
  if (!/\d/.test(value) || !/[A-Za-z]/.test(value)) return false;
  return entropy(value) >= minEntropy;
}

/** Finds secrets in text. `config` also matches unquoted `KEY=value` lines. */
export function findSecrets(text: string, options: { config?: boolean } = {}): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const add = (kind: string, confidence: SecretMatch["confidence"], start: number, value: string) => {
    const end = start + value.length;
    if (!matches.some((m) => start < m.end && end > m.start)) matches.push({ kind, confidence, start, end, value });
  };
  for (const { kind, pattern } of KNOWN) {
    for (const m of text.matchAll(pattern)) {
      if (kind !== "private key" && (/EXAMPLE|x{6,}|X{6,}/.test(m[0]) || entropy(m[0]) < 3)) continue;
      add(kind, "known", m.index, m[0]);
    }
  }
  for (const m of text.matchAll(JWT)) add("JSON Web Token", "suspected", m.index, m[0]);
  for (const m of text.matchAll(URL_PASSWORD)) {
    const [whole, password = "", host = ""] = m;
    if (/^(?:localhost|127\.|0\.0\.0\.0|db$|postgres$|mysql$|redis$|mongo$|.*example)/i.test(host)) continue;
    if (PLACEHOLDER.test(password) || /^pass(?:word)?$/i.test(password)) continue;
    add("password in a URL", "suspected", m.index + whole.lastIndexOf(`${password}@`), password);
  }
  for (const m of text.matchAll(QUOTED)) {
    const value = m[2] ?? "";
    if (looksRandom(value, 3.2)) add("credential", "suspected", m.index + m[0].length - 1 - value.length, value);
  }
  if (options.config) {
    for (const m of text.matchAll(UNQUOTED)) {
      const value = m[1] ?? "";
      if (looksRandom(value, 3.2)) add("credential", "suspected", m.index + m[0].lastIndexOf(value), value);
    }
  }
  for (const m of text.matchAll(LONG_STRING)) {
    const value = m[2] ?? "";
    // Real keys mix cases. This leaves out hashes, UUIDs, slugs, paths and class-name lists.
    if (/[a-z]/.test(value) && /[A-Z]/.test(value) && !/^[A-Za-z]+(?:[/_-][A-Za-z]+)+$/.test(value) && looksRandom(value, 4.5)) {
      add("high-entropy string", "suspected", m.index + 1, value);
    }
  }
  return matches.sort((a, b) => a.start - b.start);
}

/** Enough to recognise a secret, never enough to use it. */
export function mask(value: string): string {
  return value.startsWith("-----") ? "-----BEGIN…" : `${value.slice(0, 4)}…`;
}

/** Replaces every secret in `text`. Line count is preserved. */
export function redact(text: string): string {
  let out = "";
  let from = 0;
  for (const m of findSecrets(text, { config: true })) {
    out += `${text.slice(from, m.start)}[REDACTED ${m.kind}]${"\n".repeat(m.value.split("\n").length - 1)}`;
    from = m.end;
  }
  out += text.slice(from);
  // The middle of a key file, when the BEGIN line is outside of the visible part.
  return out.replace(/^([^\S\n]*)[A-Za-z0-9+/]{60,}={0,2}[^\S\n]*$/gm, "$1[REDACTED key material]");
}
