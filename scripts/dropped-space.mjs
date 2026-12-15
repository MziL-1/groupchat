#!/usr/bin/env node
/**
 * Find (and with `--fix`, repair) spaces dropped by the file-write path.
 *
 * This environment's writes occasionally lose a single space:
 *
 *   a, b      →  a,b          still compiles, reads wrong
 *   () => {   →  ()=>{        still compiles
 *   x !== "y" →  x !=="y"     still compiles
 *   // note   →  //note       still compiles
 *   , so      →  ,so          still compiles
 *   type: "x" →  type:"x"     still compiles
 *   if (a) {  →  if (a){      still compiles
 *   a ? b : c →  a ?b :c      still compiles
 *   return "x" → return"x"    still compiles
 *   see nothing → seenothing  still compiles, unfixable by a cheap rule
 *
 * The unambiguous shapes are what this checker covers: a comma, colon or
 * ternary `?` glued to the next token, `===` / `!==` / `&&` / `||` / `=>`
 * without a space on both sides, a `{` glued to `)`, a keyword glued to a
 * literal, a comment marker glued to its text (URLs exempt), and a comma
 * inside a comment glued to the next word. String, template and regex
 * literals are masked first, so `"a,b"` never trips it; `(?:` and `::` are
 * not colons in this sense. The fused-word case stays out of scope on
 * purpose: every rule that catches `seenothing` also flags `command`,
 * `explicit` or `namespace`, which makes it noise rather than a gate.
 *
 * `test/format.test.ts` runs the same scan over src, test and scripts, so a
 * dropped space fails CI before it reaches review.
 *
 *   node scripts/dropped-space.mjs            # scan src, test, scripts
 *   node scripts/dropped-space.mjs src/hub.ts
 *   node scripts/dropped-space.mjs --fix      # re-insert the spaces
 *   node scripts/dropped-space.mjs --fix src/hub.ts
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

/** Placeholder standing in for string/regex contents while scanning. */
const PH = "\u0001";

/**
 * Strip literals from one line so the code rules only ever see code.
 *
 * Returns each surviving character with its column (`pos`), with `-1` for
 * the masked placeholder, plus the column where a `//` comment starts.
 */
export function tokenize(line, state) {
  const chars = [];
  let commentStart = -1;
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    const n = line[i + 1];
    if (state.block) {
      if (c === "*" && n === "/") {
        state.block = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (state.quote !== null) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === state.quote) state.quote = null;
      chars.push({ ch: PH, pos: -1 });
      i++;
      continue;
    }
    if (c === "/" && n === "*") {
      state.block = true;
      i += 2;
      continue;
    }
    if (c === "/" && n === "/") {
      commentStart = i + 2;
      break;
    }
    if (c === '"' || c === "'" || c === "`") {
      state.quote = c;
      i++;
      continue;
    }
    // A slash right after an operator or opening bracket opens a regex
    // literal; `[...]` inside it may contain an unescaped slash. A line
    // that starts with a slash is a continuation of the previous line, so
    // an empty prefix counts as a regex start too.
    if (c === "/" && /(?:^|[(,=:[!&|?{};])$/.test(chars.map((x) => x.ch).join("").trimEnd())) {
      let inClass = false;
      i++;
      while (i < line.length) {
        const d = line[i];
        if (d === "\\") {
          i += 2;
          continue;
        }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) {
          i++;
          break;
        }
        i++;
      }
      chars.push({ ch: PH, pos: -1 });
      continue;
    }
    chars.push({ ch: c, pos: i });
    i++;
  }
  return { chars, commentStart };
}

/**
 * Violations on one line, each with the exact column a space belongs at.
 * Scanning and fixing share this so the two can never disagree.
 */
export function violationsInLine(line, state) {
  const { chars, commentStart } = tokenize(line, state);
  const code = chars.map((c) => c.ch).join("");
  const found = new Map(); // column → reason (first wins)
  const add = (pos, reason) => {
    if (pos < 0 || found.has(pos)) return;
    found.set(pos, reason);
  };

  for (let k = 0; k < code.length; k++) {
    if (code[k] !== ",") continue;
    const next = code[k + 1];
    if (next === undefined || /\s/.test(next) || ")]}.".includes(next)) continue;
    add(chars[k].pos + 1, "comma glued to the next token");
  }
  for (const match of code.matchAll(/===|!==|&&|\|\||=>/g)) {
    const start = match.index;
    const end = start + match[0].length;
    const before = code[start - 1] ?? " ";
    const after = code[end] ?? " ";
    const okBefore =
      /\s/.test(before) || "(,{[".includes(before) || before === PH;
    const okAfter =
      /\s/.test(after) || "),}];".includes(after) || after === PH;
    if (!okBefore) add(chars[start].pos, `${match[0]} needs a space before it`);
    if (!okAfter) add(chars[end - 1].pos + 1, `${match[0]} needs a space after it`);
  }
  // A colon glued to what follows: `type:"text"`, `field:string`,
  // `sed ?"x" :"y"`. A URL's `://`, a `::` and a `(?:` group are excluded.
  for (const match of code.matchAll(/(?<![:?]):(?=[A-Za-z0-9"'{(<[\u0001])/g)) {
    add(chars[match.index].pos + 1, "colon glued to the next token");
  }
  // `if (x){` — the brace should follow a space, never the paren.
  for (const match of code.matchAll(/\)\{/g)) {
    add(chars[match.index + 1].pos, "{ needs a space before it");
  }
  // A ternary `?` glued to its branch (`x ?"a" : "b"`).
  for (const match of code.matchAll(/\?(?=[A-Za-z"'\u0001])/g)) {
    add(chars[match.index].pos + 1, "? needs a space after it");
  }
  // A keyword glued to a literal: `return"text"`, `case"em":`.
  for (const match of code.matchAll(
    /\b(?:return|throw|const|let|new|typeof|case)(?=["'\u0001])/g,
  )) {
    const end = match.index + match[0].length;
    add(chars[end - 1].pos + 1, "keyword glued to a literal");
  }
  if (commentStart >= 0 && /^[\p{L}\p{N}]/u.test(line.slice(commentStart))) {
    add(commentStart, "comment marker glued to the text (//text)");
  }
  if (commentStart >= 0) {
    const body = line.slice(commentStart);
    for (const match of body.matchAll(/,(?=\p{L})/gu)) {
      // A comma inside a URL (`https://x/a,b`) is part of the link, not a
      // dropped space.
      const word = body.slice(0, match.index + 1).split(/\s+/).pop() ?? "";
      if (word.includes("://")) continue;
      add(commentStart + match.index + 1, "comment comma glued to the next word");
    }
  }
  return [...found.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pos, reason]) => ({ pos, reason }));
}

/** Scan a whole file's text: `[{ line, pos, reason }]`, 1-based line numbers. */
export function scanText(text) {
  const state = { block: false, quote: null };
  const out = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const hit of violationsInLine(line, state)) {
      out.push({ line: index + 1, ...hit });
    }
  });
  return out;
}

/** Every `.ts` / `.tsx` / `.mjs` under the given roots. */
export function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx|mjs)$/.test(name)) out.push(path);
  }
  return out;
}

const DEFAULT_ROOTS = ["src", "test", "scripts"];

function main(argv) {
  const fix = argv.includes("--fix");
  const targets = argv.filter((arg) => !arg.startsWith("--"));
  const roots = targets.length > 0 ? targets : DEFAULT_ROOTS;
  const files = roots.flatMap((root) =>
    statSync(root).isDirectory() ? sources(root) : [root],
  );

  let total = 0;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const hits = scanText(text);
    if (hits.length === 0) continue;
    total += hits.length;
    if (!fix) {
      for (const hit of hits) {
        console.log(`${relative(process.cwd(), file)}:${hit.line} ${hit.reason}`);
      }
      continue;
    }
    // Rebuild line by line, inserting right-to-left so earlier columns stay
    // valid, then keep the file's existing line endings.
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    const byLine = new Map();
    for (const hit of hits) {
      const list = byLine.get(hit.line) ?? [];
      list.push(hit.pos);
      byLine.set(hit.line, list);
    }
    for (const [line, positions] of byLine) {
      let next = lines[line - 1];
      for (const pos of positions.sort((a, b) => b - a)) {
        next = next.slice(0, pos) + " " + next.slice(pos);
      }
      lines[line - 1] = next;
    }
    writeFileSync(file, lines.join(eol));
  }

  if (total === 0) {
    console.log(`no dropped spaces in ${files.length} file(s)`);
    return 0;
  }
  console.log(
    fix
      ? `fixed ${total} dropped space(s) in ${files.length} file(s)`
      : `${total} dropped space(s) in ${files.length} file(s)`,
  );
  return fix ? 0 : 1;
}

if (process.argv[1] && process.argv[1].endsWith("dropped-space.mjs")) {
  process.exitCode = main(process.argv.slice(2));
}
