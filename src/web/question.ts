/**
 * Parse the rendered `question` prompt back into clickable blocks.
 *
 * `renderQuestions()` in the OpenCode adapter flattens a `question` tool
 * call into plain text so it can ride the normal chat flow:
 *
 * ```
 * ❓ 提问——请直接在群聊中回复，或使用 /answer @w <你的答案>：
 *
 * 【header】
 * question text
 * 1. option label
 *    option description
 * 2. ...
 * ```
 *
 * The Web UI wants the same information as buttons. The text is generated
 * by us (one format, one place), so parsing it back is deterministic —
 * keep this in sync with `renderQuestions`.
 */

export interface QuestionOption {
  /** 1-based number as rendered — also the digit the form answer expects. */
  index: number;
  label: string;
  description?: string;
}

export interface QuestionBlock {
  header?: string;
  question: string;
  options: QuestionOption[];
}

const MARKER = "❓ 提问";
const OPTION_LINE = /^(\d+)\.\s+(.*)$/;

/** Split one block's lines into a question and its numbered options. */
function parseBlock(raw: string): QuestionBlock | null {
  const lines = raw.split("\n");
  let i = 0;
  let header: string | undefined;
  const headerMatch = /^【(.+)】\s*$/.exec(lines[0]?.trim() ?? "");
  if (headerMatch) {
    header = headerMatch[1];
    i = 1;
  }
  const questionLines: string[] = [];
  const options: QuestionOption[] = [];
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    const opt = OPTION_LINE.exec(line);
    if (opt) {
      options.push({ index: Number(opt[1]), label: opt[2]!.trim() });
      continue;
    }
    if (options.length === 0) {
      if (line.trim() !== "") questionLines.push(line.trim());
      continue;
    }
    // indented continuation = description of the current option
    if (/^\s+\S/.test(line)) {
      const last = options[options.length - 1]!;
      const desc = line.trim();
      last.description = last.description ? `${last.description} ${desc}` : desc;
      continue;
    }
    break; // trailing prose after the options ends the block
  }
  const question = questionLines.join(" ").trim();
  if (options.length === 0 && question === "" && header === undefined) return null;
  return { header, question, options };
}

/**
 * Extract question blocks from an agent message. Returns null when the
 * message carries no `❓ 提问` marker or no clickable option at all —
 * callers then fall back to the plain composer.
 */
export function parseQuestionBlocks(text: string): QuestionBlock[] | null {
  const at = text.indexOf(MARKER);
  if (at === -1) return null;
  const rest = text.slice(at);
  const sep = rest.indexOf("\n\n");
  if (sep === -1) return null;
  const body = rest.slice(sep + 2);
  const blocks: QuestionBlock[] = [];
  for (const raw of body.split(/\n\s*\n/)) {
    const block = parseBlock(raw);
    if (block) blocks.push(block);
  }
  const clickable = blocks.filter((b) => b.options.length > 0);
  return clickable.length > 0 ? clickable : null;
}
