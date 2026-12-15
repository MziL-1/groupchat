import { describe, expect, it } from "vitest";
import {
  parseBlocks,
  parseInline,
  safeHref,
} from "../src/web/markdown";

describe("parseInline", () => {
  it("leaves plain text alone", () => {
    expect(parseInline("你好 world")).toEqual([
      { type: "text", value: "你好 world" },
    ]);
  });

  it("parses bold, italic, strike and code", () => {
    expect(parseInline("**粗** *斜* ~~删~~ `码`")).toEqual([
      { type: "strong", children: [{ type: "text", value: "粗" }] },
{ type: "text", value: " " },
      { type: "em", children: [{ type: "text", value: "斜" }] },
      { type: "text", value: " " },
      { type: "del", children: [{ type: "text", value: "删" }] },
      { type: "text", value: " " },
      { type: "code", value: "码" },
    ]);
  });

  it("keeps unmatched markers literal instead of eating the line", () => {
    expect(parseInline("2 * 3 * 4")).toEqual([
      { type: "text", value: "2 * 3 * 4" },
    ]);
    expect(parseInline("**半截")).toEqual([{ type: "text", value: "**半截" }]);
  });

  it("does not treat emphasis inside code spans as emphasis", () => {
    expect(parseInline("`**not bold**`")).toEqual([
      { type: "code", value: "**not bold**" },
    ]);
  });

  it("links markdown links and bare URLs", () => {
    expect(parseInline("[官网](https://a.dev) 见 https://b.dev/x")).toEqual([
      {
        type: "link",
        href: "https://a.dev",
        children: [{ type: "text", value: "官网" }],
      },
      { type: "text", value: " 见 " },
      {
        type: "link",
        href: "https://b.dev/x",
        children: [{ type: "text", value: "https://b.dev/x"}],
      },
    ]);
  });

  it("drops trailing punctuation from bareURLs", () => {
    expect(parseInline("see https://a.dev.")).toEqual([
      { type: "text", value: "see "},
      {
        type: "link",
        href: "https://a.dev",
        children: [{ type: "text", value: "https://a.dev" }],
      },
      // The strippedperiod survives as its own text run.
      { type: "text", value: "."},
    ]);
  });
});

describe("safeHref", () => {
  it("allows http and mailto", () => {
    expect(safeHref("https://a.dev")).toBe("https://a.dev");
    expect(safeHref("http://a.dev")).toBe("http://a.dev");
    expect(safeHref("mailto:x@y.z")).toBe("mailto:x@y.z");
  });

  it("refuses script schemes", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,<script>")).toBeNull();
    expect(safeHref("vbscript:x")).toBeNull();
  });
});

describe("parseBlocks", () => {
  it("splits paragraphs on blank lines and keeps hard newlines", () => {
    const blocks = parseBlocks("第一行\n第二行\n\n第三行");
    expect(blocks).toEqual([
      {
        type: "paragraph",
        children: [{ type: "text", value: "第一行\n第二行" }],
      },
      { type: "paragraph", children: [{ type: "text", value: "第三行" }] },
    ]);
  });

  it("parses headings by hash count", () => {
    expect(parseBlocks("## 标题")).toEqual([
      {
        type: "heading",
        level: 2,
        children: [{ type: "text", value: "标题" }],
      },
    ]);
  });

  it("captures fenced code verbatim, language included", () => {
    const blocks = parseBlocks("```ts\nconst a = **1**;\n```");
    expect(blocks).toEqual([
      { type: "code", lang: "ts", value: "const a = **1**;" },
    ]);
  });

  it("runs an unclosed fence to the end of the message", () => {
    expect(parseBlocks("```\n未闭合")).toEqual([
      { type: "code", lang: "", value: "未闭合" },
    ]);
  });

  it("parses a table only with its separator row", () => {
    const blocks = parseBlocks("| A | B |\n|:--|--:|\n| 1 | 2 |");
    expect(blocks).toHaveLength(1);
    const table = blocks[0]!;
    if (table.type !== "table") throw new Error("expected atable");
    expect(table.head).toEqual(["A", "B"]);
    expect(table.align).toEqual(["left", "right"]);
    expect(table.rows).toEqual([["1", "2"]]);
  });

  it("treats a lone pipe line as prose, not a table", () => {
    expect(parseBlocks("| 只有一行")).toEqual([
      { type: "paragraph", children: [{ type: "text", value: "| 只有一行"}] },
    ]);
  });

  it("pads short table rows to the header width", () => {
    const blocks = parseBlocks("| A | B |\n|---|---|\n| 1 |");
    const table = blocks[0]!;
    if (table.type !== "table") throw new Error("expected a table");
    expect(table.rows).toEqual([["1", ""]]);
  });

  it("parses ordered and unordered lists", () => {
    expect(parseBlocks("1. 甲\n2. 乙")).toEqual([
      {
        type: "list",
        ordered: true,
        items: [
          [{ type: "text", value: "甲" }],
          [{ type: "text", value: "乙"}],
        ],
      },
    ]);
    expect(parseBlocks("- 甲\n- 乙")[0]).toMatchObject({
      type: "list",
      ordered: false,
    });
  });

  it("joins an indented continuation line into its list item", () => {
    const blocks = parseBlocks("- 甲\n  续行");
    const list = blocks[0]!;
    if (list.type !== "list") throw new Error("expected a list");
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toEqual([
      { type: "text", value: "甲 续行" },
    ]);
  });

  it("parses blockquotes recursively", () => {
    const blocks = parseBlocks("> 引用 **粗**");
    expect(blocks).toEqual([
      {
        type: "quote",
        blocks: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: "引用 " },
              { type: "strong", children: [{ type: "text", value: "粗" }] },
            ],
          },
        ],
      },
    ]);
  });

  it("parses ahorizontal rule", () => {
    expect(parseBlocks("---")).toEqual([{ type: "hr" }]);
  });

  it("keeps CJK table pipes in prose working end to end", () => {
    // The exact shape AI replies come in: heading, table, list, code.
    const doc = [
      "## 结论",
      "",
      "| 项 |值 |",
      "|---|---|",
"| 血量 | 783 |",
      "",
      "- **重点** 说明",
      "",
      "```",
      "codehere",
      "```",
    ].join("\n");
    const blocks = parseBlocks(doc);
    expect(blocks.map((b) => b.type)).toEqual([
"heading",
      "table",
"list",
      "code",
    ]);
  });
});
