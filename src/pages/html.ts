/**
 * HTML building blocks for the server-rendered pages. Every interpolated value goes through
 * {@link escapeHtml}: the {@link markup} tag escapes everything that is not already
 * {@link SafeHtml}, so markup can only come from the templates themselves.
 */

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const NEEDS_ESCAPE = /[&<>"']/;

/** Escapes text for use in HTML element content and in quoted attribute values. */
export function escapeHtml(value: string): string {
  // Most values have nothing to escape; a page renders thousands of them.
  if (!NEEDS_ESCAPE.test(value)) return value;
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

/** A fragment of markup that is already safe to insert as is. */
export class SafeHtml {
  constructor(readonly value: string) {}

  toString(): string {
    return this.value;
  }
}

/** What a template may interpolate; `null`, `undefined` and `false` render nothing. */
export type HtmlValue = SafeHtml | string | number | boolean | null | undefined | HtmlValue[];

function render(value: HtmlValue): string {
  if (value === null || value === undefined || value === false) return "";
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return value.map(render).join("");
  return escapeHtml(String(value));
}

/**
 * Tagged template that escapes every interpolated value (arrays are concatenated). It is not
 * called `html` so that Prettier leaves the templates as written.
 */
export function markup(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  let out = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) {
    out += render(values[i]) + (strings[i + 1] ?? "");
  }
  return new SafeHtml(out);
}

/**
 * Text with backtick-quoted fragments as markup: each balanced `...` pair becomes a
 * `<code>` element, everything is escaped, and a backtick without a partner stays literal.
 */
export function inlineCode(text: string): SafeHtml {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    out += escapeHtml(text.slice(last, match.index)) + `<code>${escapeHtml(match[1] ?? "")}</code>`;
    last = match.index + match[0].length;
  }
  return new SafeHtml(out + escapeHtml(text.slice(last)));
}

/** A stored reason as a sentence for display: first letter capitalised, ending with a period. */
export function reasonSentence(reason: string): string {
  const text = reason.trim();
  if (text === "") return text;
  const first = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}
