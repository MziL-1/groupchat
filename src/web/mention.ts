/**
 * `@` autocomplete for the composer — pure text functions, no DOM.
 *
 * The rules mirror `parseMentions` in `addressing.ts`: a mention starts
 * at an `@` that is not glued to a word (so `mail@example` never opens
 * the picker) and runs to the caret. Matching is case-insensitive so
 * `@ai` finds `AI`, but the text we insert is always the roster's
 * canonical name — `parseMentions` matches names exactly, and `@ai`
 * would be silently ignored by the hub.
 */

/** A pending `@…` under the caret. */
export interface MentionQuery {
  /** Index of the `@` that opened the picker. */
  at: number;
  /** Text between that `@` and the caret. */
  prefix: string;
}

/** Walk-back stops: whitespace ends the name, a second `@` starts over. */
const STOP = /[\s@]/;

/** Name chars in the `parseMentions` sense — only for the email guard. */
const ASCII_NAME = /[A-Za-z0-9_-]/;

/**
 * A character that would continue a name if leftglued to it. Letters
 * (CJK included), digits, `_` and `-` all qualify — `parseMentions`
 * requires anon-name character after the name for it to count, so a
 * space must be inserted before them. Punctuation and whitespace already
 * separate, and get no extra space.
 */
const NAME_START = /[\p{L}\p{N}_-]/u;

/**
 * Find the `@…` the caret is inside, or null when it is not in one.
 *
 * Walks left from the caret over non-space characters; the run must be
 * introduced by `@`, and that `@` must not be glued to a preceding word
 * (`mail@x` is an address, `小明@x` is fine — Chinese prose may abutan
 * `@` and `parseMentions` accepts it there too).
 */
export function findMentionQuery(
  text: string,
  caret: number,
): MentionQuery | null {
  let start = caret;
  while (start > 0 && !STOP.test(text[start- 1]!)) start--;
  if (start === 0 || text[start - 1] !== "@") return null;
  if (start >= 2 && ASCII_NAME.test(text[start - 2]!)) return null;
  return { at: start - 1, prefix: text.slice(start, caret) };
}

/** Roster names the prefix matches, case-insensitively, in roster order. */
export function matchNames(
  prefix: string,
  names: readonly string[],
): string[] {
const needle = prefix.toLowerCase();
  return names.filter((name) => name.toLowerCase().startsWith(needle));
}

/**
 *Splice `@name` in place of the query, returning the new text and caret.
 *
 * A space is appended unless the text after the caret already separates:
 * without it `@AI你好` would match nobody, but `, see` must not become
 * `, see` with a stray space before the comma.
 */
export function applyMention(
  text: string,
  query: MentionQuery,
  caret: number,
  name: string,
): { text: string; caret: number } {
  const head = text.slice(0, query.at) + "@" + name;
  const tail = text.slice(caret);
  const glue = tail === "" || NAME_START.test(tail[0]!);
  return {
    text: head + (glue ? " " : "") + tail,
    caret: head.length + (glue ? 1 : 0),
  };
}
