import { useState } from "react";
import type { QuestionBlock } from "./question.js";

/**
 * Clickable question panel shown above the composer while a member's
 * `question` tool call waits for a human answer.
 *
 * Single question: clicking an option answers immediately.
 * Multiple questions: pick one option per block, then submit — the
 * adapter's `formReplyBody` maps `1;2;1` back to one value per field.
 */
export function QuestionPanel({
  member,
  blocks,
  onAnswer,
}: {
  member: string;
  blocks: QuestionBlock[];
  onAnswer: (answer: string) => void;
}) {
  const [picked, setPicked] = useState<Array<number | null>>(() =>
    blocks.map(() => null),
  );
  const single = blocks.length === 1;
  const complete = picked.length === blocks.length && picked.every((p) => p !== null);

  const choose = (blockIndex: number, optionIndex: number): void => {
    if (single) {
      onAnswer(String(optionIndex));
      return;
    }
    setPicked((prev) => {
      const next = [...prev];
      next[blockIndex] = optionIndex;
      return next;
    });
  };

  const submitAll = (): void => {
    if (!complete) return;
    onAnswer(picked.map((p) => String(p)).join(";"));
  };

  return (
    <div className="qpanel" role="group" aria-label={`回答 ${member} 的提问`}>
      <div className="qpanel__title">❓ {member} 的提问 — 点击选项直接回答</div>
      {blocks.map((block, bi) => (
        <div className="qpanel__block" key={bi}>
          {block.header !== undefined && (
            <div className="qpanel__header">【{block.header}】</div>
          )}
          {block.question !== "" && (
            <div className="qpanel__question">{block.question}</div>
          )}
          <div className="qpanel__options">
            {block.options.map((opt) => (
              <button
                type="button"
                key={opt.index}
                className={
                  picked[bi] === opt.index
                    ? "qpanel__option qpanel__option--on"
                    : "qpanel__option"
                }
                aria-pressed={picked[bi] === opt.index}
                onClick={() => choose(bi, opt.index)}
              >
                <span className="qpanel__num">{opt.index}.</span>
                <span className="qpanel__label">{opt.label}</span>
                {opt.description !== undefined && (
                  <span className="qpanel__desc">{opt.description}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      ))}
      {!single && (
        <div className="qpanel__foot">
          <button
            type="button"
            className="qpanel__submit"
            disabled={!complete}
            onClick={submitAll}
          >
            {complete ? "发送答案" : `还有 ${blocks.length - picked.filter((p) => p !== null).length} 题未选`}
          </button>
        </div>
      )}
    </div>
  );
}
