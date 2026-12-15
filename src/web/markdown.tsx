import { Fragment, useMemo } from "react";
import type { ReactNode } from"react";

/**
 * Markdown for the message flow.
 *
 * Agent replies arrive as Markdown — headings, tables, fenced code,
 * lists — and rendering them raw (theold behaviour) is what made the
 * chat read like a terminal dump. The parser here is deliberately a
 * small, chat-shaped subset: it covers what models actually emit, and
 * every function is pure so `test/markdown.test.ts` can pinit without
 * a DOM.
 *
 * Rendering builds React elements, never `dangerouslySetInnerHTML`, so
 * messagetext cannot inject markup. Links are scheme-checked before
 * they become `<a href>`.
 */

/** One inline run: plain text or aformatted span. */
export type Inline =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong";children: Inline[] }
  | { type: "em"; children: Inline[] }
  | { type: "del"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] };

export type Align = "left" | "right" | "center" | null;

/** One block-level element of theparsed document. */
export type Block =
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  | { type: "code"; lang: string; value: string }
  | { type: "list"; ordered: boolean;items: Inline[][] }
  | { type: "quote"; blocks: Block[] }
  | { type: "table"; head: string[]; align: Align[]; rows: string[][] }
  | { type: "hr" };

/** Bare URLs are linked, but only these schemes may become hrefs. */
const SAFE_HREF = /^(https?:|mailto:)/i;

export function safeHref(href: string): string | null {
  return SAFE_HREF.test(href.trim()) ? href.trim() : null;
}

/** Longest markers first: `**` must win over `*`, `~~` over nothing. */
const URL_AT = /^https?:\/\/[^\s<>()\]]+/;

/**
 * Parse inline markup into runs. Scan-based rather than regex-split so
 * unmatched markers (`a * b`) stay literal textinstead of eating the
 * rest of the message.
 */
export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  let i = 0;

  const flush = (): void => {
    if (buf !== "") {
      out.push({ type: "text", value: buf });
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // `code` — no nesting inside, the span is opaque.
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end >i + 1) {
        flush();
        out.push({ type: "code", value: text.slice(i + 1, end)});
        i = end + 1;
        continue;
      }
    }

    // **strong** — checked before the single-star case.
    if (text.startsWith("**", i)) {
      const end = text.indexOf("**", i + 2);
      // Flanking rule: content must exist and not lean on whitespace,
      // otherwise `2 ** 3 ** 4` would bolden a multiplication.
      if (
        end > i + 2 &&
        !/\s/.test(text[i + 2]!) &&
        !/\s/.test(text[end - 1]!)
      ) {
        flush();
        out.push({
          type: "strong",
          children: parseInline(text.slice(i + 2, end)),
        });
        i= end + 2;
        continue;
      }
    }

    // ~~strike~~
    if (text.startsWith("~~", i)) {
      const end = text.indexOf("~~", i+ 2);
      if (
        end > i + 2 &&
        !/\s/.test(text[i + 2]!) &&
        !/\s/.test(text[end - 1]!)
      ) {
        flush();
        out.push({ type: "del", children: parseInline(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
}

    // *emphasis*
    if (ch === "*") {
      const end = text.indexOf("*", i + 1);
      // Same flanking rule: `2 * 3 * 4` must stay literal arithmetic.
      if (
        end > i + 1 &&
        !/\s/.test(text[i + 1]!) &&
        !/\s/.test(text[end - 1]!)
      ) {
        flush();
        out.push({ type: "em", children: parseInline(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }

    // [label](href)
    if (ch === "[") {
      const close = text.indexOf("]", i + 1);
      if (close > i && text[close + 1] === "(") {
        const end = text.indexOf(")", close + 2);
        if (end >close) {
          flush();
          out.push({
            type: "link",
            href: text.slice(close + 2, end),
            children: parseInline(text.slice(i + 1, close)),
          });
          i = end + 1;
          continue;
        }
}
    }

    // Bare URL — models emit these constantly.
    if (text.startsWith("http", i)) {
      const m = URL_AT.exec(text.slice(i));
      if (m) {
        // Swallow trailing sentence punctuation: `see https://x.`
        const url = m[0].replace(/[.,;:!?)\]}]+$/, "");
        flush();
        out.push({
          type: "link",
          href: url,
          children: [{ type: "text", value: url }],
        });
        i += url.length;
        continue;
      }
    }

    buf += ch;
i++;
  }

  flush();
  return out;
}

const HEADING_RE= /^(#{1,6})\s+(.*)$/;
const FENCE_RE = /^```(.*)$/;
const HR_RE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s*>\s?/;
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;

/** `|---|:--:|` — a separator row: onlypipes, dashes, colons, spaces. */
function isTableSep(line: string): boolean {
  return /^[\s|:-]+$/.test(line) && line.includes("-") && line.includes("|");
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** Does this line open a new block? `next` enables the table lookahead. */
function isBlockStart(line: string, next?: string): boolean {
  if (FENCE_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (QUOTE_RE.test(line)) return true;
  if (LIST_RE.test(line)) return true;
  if (TABLE_ROW_RE.test(line) && next !== undefined && isTableSep(next)) {
    return true;
  }
  return false;
}

/**
 * Parse a whole message into blocks. Blank lines separate blocks; a
 * paragraph runs until one would start. Chat-shaped choices: newlines
 * inside a paragraph survive (rendered `pre-wrap`), and a table needs
 * its separator row to be recognised — a lone `|` line stays prose.
 */
export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i <lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Fenced code — runs to the closing fence or end of message.
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const lang = fence[1]!.trim();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        buf.push(lines[i]!);
        i++;
      }
      i++; // consume the closing fence (or step past EOF)
      blocks.push({ type: "code", lang, value: buf.join("\n") });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading[1]!.length,
        children: parseInline(heading[2]!),
      });
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // Table: header row + separator row, then body rows.
    if (
      TABLE_ROW_RE.test(line) &&
      i + 1 <lines.length &&
      isTableSep(lines[i + 1]!)
    ) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]!).map((cell): Align => {
        const left = cell.startsWith(":");
        const right = cell.endsWith(":");
        if (left && right) return "center";
        if (right) return "right";
        if (left) return "left";
        return null;
      });
      i += 2;
      const rows: string[][] = [];
      while (i< lines.length && TABLE_ROW_RE.test(lines[i]!)) {
        const cells = splitRow(lines[i]!);
        // Normalise to the header's width: extra cells are dropped,
        // short rows padded — keeps the grid rectangular.
        while (cells.length < head.length) cells.push("");
        rows.push(cells.slice(0, head.length));
        i++;
      }
      blocks.push({ type: "table", head, align, rows });
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const buf: string[] = [];
      while (i< lines.length && QUOTE_RE.test(lines[i]!)) {
        buf.push(lines[i]!.replace(QUOTE_RE, ""));
        i++;
      }
      // Stripped text is strictly shorter, so recursion terminates.
      blocks.push({ type: "quote", blocks: parseBlocks(buf.join("\n")) });
      continue;
    }

    const item = LIST_RE.exec(line);
    if (item) {
      const ordered = /^\s*\d/.test(line);
      const indent = item[1]!.length;
      const items: Inline[][] = [parseInline(item[3]!)];
      i++;
      while (i < lines.length) {
        const next = LIST_RE.exec(lines[i]!);
        if (next && next[1]!.length <= indent) {
          items.push(parseInline(next[3]!));
          i++;
          continue;
        }
        // Lazy continuation: an indented non-item line joins the item.
        if (
          lines[i]!.trim() !== ""&&
          /^\s+/.test(lines[i]!) &&
          !isBlockStart(lines[i]!, lines[i + 1])
        ) {
          const last = items[items.length - 1]!;
          const prev = last[last.length - 1];
          const tail = " " + lines[i]!.trim();
          // Merge into the previous text runso the item reads as one
          // node instead of two adjacent fragments.
          items[items.length - 1] =
            prev !== undefined && prev.type === "text"
              ? [
                  ...last.slice(0, -1),
                  { type: "text", value: prev.value + tail },
                ]
              : [...last, { type: "text", value: tail }];
          i++;
          continue;
        }
        break;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // Paragraph: runs until a blank line or the next block opener.
    const para: string[] = [line];
    i++;
    while (i < lines.length && lines[i]!.trim() !== "" && !isBlockStart(lines[i]!, lines[i + 1])) {
      para.push(lines[i]!);
      i++;
    }
    blocks.push({ type: "paragraph", children: parseInline(para.join("\n")) });
  }

  return blocks;
}

/* ---------------- rendering (React elements only — no HTML strings) --------------- */

function renderInline(nodes: Inline[], key: string): ReactNode {
  return nodes.map((node, index) => {
    const k = `${key}.${index}`;
    switch (node.type) {
      case "text":
        return <Fragment key={k}>{node.value}</Fragment>;
      case "code":
        return (
          <code key={k} className="md-code">
            {node.value}
          </code>
        );
      case "strong":
        return <strong key={k}>{renderInline(node.children, k)}</strong>;
      case "em":
        return <em key={k}>{renderInline(node.children, k)}</em>;
      case "del":
        return<del key={k}>{renderInline(node.children, k)}</del>;
      case "link": {
        const href = safeHref(node.href);
        const inner = renderInline(node.children, k);
        if (href === null) {
          // Refused scheme (javascript:, data:) — show the label only.
          return <Fragment key={k}>{inner}</Fragment>;
        }
        return (
          <a key={k} href={href} target="_blank" rel="noreferrer noopener">
            {inner}
          </a>
        );
      }
    }
  });
}

function alignStyle(align: Align): { textAlign?:"left" | "right" | "center" } {
  return align === null || align === undefined ? {} : { textAlign: align };
}

function renderBlock(block: Block, key: string): ReactNode {
  switch (block.type) {
    case "heading": {
      const cls = `md-h md-h${block.level}`;
      const inner = renderInline(block.children, key);
      switch (block.level) {
        case 1:
          return<h1 key={key} className={cls}>{inner}</h1>;
        case 2:
          return <h2 key={key} className={cls}>{inner}</h2>;
        case 3:
          return <h3 key={key} className={cls}>{inner}</h3>;
        case 4:
          return <h4 key={key} className={cls}>{inner}</h4>;
        case 5:
          return <h5 key={key} className={cls}>{inner}</h5>;
        default:
          return <h6 key={key} className={cls}>{inner}</h6>;
      }
    }
    case "paragraph":
      return (
        <p key={key} className="md-p">
          {renderInline(block.children, key)}
</p>
      );
    case "code":
      return (
        <pre key={key} className="md-pre" data-lang={block.lang || undefined}>
          <code>{block.value}</code>
        </pre>
      );
    case "list": {
      const items = block.items.map((item, index) => (
        <li key={`${key}.${index}`}>{renderInline(item, `${key}.${index}`)}</li>
      ));
      return block.ordered ? (
        <ol key={key} className="md-list">{items}</ol>
      ) : (
        <ul key={key} className="md-list">{items}</ul>
      );
    }
    case "quote":
      return (
        <blockquote key={key} className="md-quote">
          {block.blocks.map((child, index) =>
            renderBlock(child, `${key}.${index}`),
          )}
        </blockquote>
      );
    case "table":
      return (
        <div key={key} className="md-tablewrap">
          <table className="md-table">
            <thead>
              <tr>
                {block.head.map((cell, index) => (
                  <th key={index} style={alignStyle(block.align[index] ?? null)}>
                    {renderInline(parseInline(cell), `${key}.h${index}`)}
                  </th>
                ))}
              </tr>
</thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={`${key}.${rowIndex}`}>
                  {row.map((cell, cellIndex) => (
                    <td
                      key={cellIndex}
                      style={alignStyle(block.align[cellIndex] ?? null)}
                    >
                      {renderInline(
                        parseInline(cell),
                        `${key}.${rowIndex}.${cellIndex}`,
                      )}
                    </td>
                  ))}
</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "hr":
      return <hr key={key} className="md-hr" />;
  }
}

/** Render one message's Markdown asReact elements. */
export function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  return (
<div className="md">
      {blocks.map((block, index) => renderBlock(block, String(index)))}
    </div>
  );
}
