import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
// The checker lives in scripts/ because it doubles as a `--fix` tool; the
// test imports it so the gate and the repair can never disagree.
import {
  scanText,
  sources,
  violationsInLine,
} from "../scripts/dropped-space.mjs";

/**
 * Whitespace gate for the source tree.
 *
 * File writes in this environment occasionally drop a single space:
 * `a, b` → `a,b`, `() => {` → `()=>{`, `// note` → `//note`,
 * `x !== "y"` → `x !=="y"`. Most of those still compile, so tsc stays
 * quiet and the defect survives review; only a fused identifier
 * (`const label` → `constlabel`) fails loudly. `scripts/dropped-space.mjs`
 * documents which shapes are checked and why fused words inside prose are
 * deliberately out of scope. Run `node scripts/dropped-space.mjs --fix` to
 * repair a tree that fails here.
 */

const ROOT = process.cwd();
const fresh = () => ({ block: false, quote: null });

describe("format: dropped spaces", () => {
  it("reports the shapes it claims to catch", () => {
    // Guard against a vacuous gate: a checker that never fires would pass
    // forever while the real defect kept landing in the tree.
    const bad = [
      "const a = f(1,2);",
      "//glued text",
      "if (x !==1) return;",
      "const f = (a)=>a;",
      "* the same,so it stays",
      "if (a &&b) return;",
      '{ type:"text" }',
      "if (x){",
      'const s = x ?"a" : "b";',
      'return"text";',
    ];
    for (const line of bad) {
      expect(
        violationsInLine(line, fresh()),
        `expected a violation for ${JSON.stringify(line)}`,
      ).not.toEqual([]);
    }
  });

  it("leaves literals and well-spaced code alone", () => {
    const good = [
      'const pair = "a,b";',
      "const re = /^a,b$/;",
      "const s = `x,${y}`;",
      "// see https://example.com/a,b for the format",
      "const a = f(1, b);",
      "if (x !== 1) return;",
      "const f = (a) => a;",
      "// a note, and a comma",
      "const re2 = /(?:a|b)/;",
      "type T = { name?: string };",
      "const pick = a ? b : c;",
      "if (x) { return; }",
    ];
    for (const line of good) {
      expect(
        violationsInLine(line, fresh()),
        `unexpected violation for ${JSON.stringify(line)}`,
      ).toEqual([]);
    }
  });

  it("no dropped spaces anywhere in src, test or scripts", () => {
    const files = [
      ...sources(join(ROOT, "src")),
      ...sources(join(ROOT, "test")),
      ...sources(join(ROOT, "scripts")),
    ];
    expect(files.length).toBeGreaterThan(20);
    const problems = [];
    for (const file of files) {
      for (const hit of scanText(readFileSync(file, "utf8"))) {
        problems.push(
          `${relative(ROOT, file)}:${hit.line} ${hit.reason}`,
        );
      }
    }
    expect(problems).toEqual([]);
  });
});
