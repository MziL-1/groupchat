import { describe, expect, it } from "vitest";
import { renderQuestions } from "../src/adapters/opencode";
import { parseQuestionBlocks } from "../src/web/question";

const QUESTION_INPUT = {
  questions: [
    {
      header: "对标Codex",
      question: "你说的“和 Codex 一样”，更接近哪种交互？",
      options: [
        {
          label: "粘贴即图片附件",
          description: "Ctrl+V 后输入框出现图片预览/附件卡片",
        },
        { label: "粘贴成正文内容", description: "图片直接显示在编辑区域" },
      ],
    },
    {
      header: "适用对象",
      question: "图片发送后，预期哪些成员能收到并看懂图片？",
      options: [
        { label: "所有被投递成员", description: "按 @提及/广播路由发送" },
        { label: "仅支持视觉的模型" },
      ],
    },
  ],
};

describe("parseQuestionBlocks", () => {
  it("round-trips the text produced by renderQuestions", () => {
    const rendered = renderQuestions(QUESTION_INPUT, "w")!;
    const blocks = parseQuestionBlocks(rendered);
    expect(blocks).not.toBeNull();
    expect(blocks).toHaveLength(2);
    expect(blocks![0]).toEqual({
      header: "对标Codex",
      question: "你说的“和 Codex 一样”，更接近哪种交互？",
      options: [
        {
          index: 1,
          label: "粘贴即图片附件",
          description: "Ctrl+V 后输入框出现图片预览/附件卡片",
        },
        {
          index: 2,
          label: "粘贴成正文内容",
          description: "图片直接显示在编辑区域",
        },
      ],
    });
    expect(blocks![1]!.options).toEqual([
      { index: 1, label: "所有被投递成员", description: "按 @提及/广播路由发送" },
      { index: 2, label: "仅支持视觉的模型" },
    ]);
  });

  it("returns null for a plain message without the question marker", () => {
    expect(parseQuestionBlocks("普通消息，没有提问")).toBeNull();
  });

  it("returns null when the question has no options to click", () => {
    const rendered = renderQuestions(
      { questions: [{ question: "请描述一下你的想法" }] },
      "w",
    )!;
    expect(parseQuestionBlocks(rendered)).toBeNull();
  });

  it("extracts the question block even when prose surrounds it", () => {
    const rendered = renderQuestions(QUESTION_INPUT, "w")!;
    const text = `@you 先看这两个问题\n\n${rendered}\n\n—— w`;
    const blocks = parseQuestionBlocks(text);
    expect(blocks).not.toBeNull();
    expect(blocks![0]!.header).toBe("对标Codex");
  });
});
