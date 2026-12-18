import { describe, expect, it } from "vitest";
import {
  detectLoop,
  jaccard,
  looksConfirmatory,
  normalizeForCompare,
  SIMILARITY_THRESHOLD,
  type LoopEntry,
} from "../src/loopGuard";

function entry(from: string, to: string[], text: string): LoopEntry {
  return { from, to, text };
}

describe("normalizeForCompare", () => {
  it("剥掉 [Rn]、@名字、数字、代码块与结尾签名，只留主张", () => {
    const noisy =
      "[R3] @w 收到，确认 366 全绿\n```\nnpm test\n```\n—— w";
    expect(normalizeForCompare(noisy)).toBe("收到确认全绿");
    expect(normalizeForCompare("收到，确认全绿")).toBe("收到确认全绿");
  });

  it("英文小写化、去标点", () => {
    expect(normalizeForCompare("OK, Done!")).toBe("okdone");
  });
});

describe("jaccard", () => {
  it("相同为 1（含双空串），无重叠为 0", () => {
    expect(jaccard("abcd", "abcd")).toBe(1);
    expect(jaccard("", "")).toBe(1);
    expect(jaccard("", "abc")).toBe(0);
    expect(jaccard("abc", "xyz")).toBe(0);
  });

  it("部分重叠按二元组交并比", () => {
    expect(jaccard("abcd", "abce")).toBeCloseTo(0.5);
  });
});

describe("looksConfirmatory", () => {
  it("命中中文确认语义", () => {
    expect(looksConfirmatory("收到，已确认")).toBe(true);
    expect(looksConfirmatory("状态同步完毕")).toBe(true);
    expect(looksConfirmatory("双方无分歧，收工")).toBe(true);
  });

  it("英文按整词匹配：ok 命中而 book 不命中", () => {
    expect(looksConfirmatory("ok")).toBe(true);
    expect(looksConfirmatory("all done here")).toBe(true);
    expect(looksConfirmatory("book")).toBe(false);
  });

  it("进展类话语不算确认（通过/验证/跑测试都不在词表）", () => {
    expect(looksConfirmatory("测试通过，构建全绿")).toBe(false);
    expect(looksConfirmatory("修复了粘贴图片并跑完测试")).toBe(false);
  });
});

describe("detectLoop", () => {
  /** 换着说法的两人互@：字面相似度低，靠往返结构判定。 */
  const variedPairPingPong = [
    entry("a", ["b"], "收到，我这边已确认"),
    entry("b", ["a"], "好的，我核对一下状态"),
    entry("a", ["b"], "没问题，已同步给群里"),
    entry("b", ["a"], "收到，那就对齐结论"),
    entry("a", ["b"], "确认完成，我这边无新事项"),
  ];

  it("末 5 条两人往返的确认话语触发（往返结构分支）", () => {
    const verdict = detectLoop(variedPairPingPong);
    expect(verdict.triggered).toBe(true);
    expect(verdict.members.sort()).toEqual(["a", "b"]);
    // 字面确实不像——触发靠的是往返结构，不是相似度
    expect(verdict.similarity).toBeLessThan(SIMILARITY_THRESHOLD);
  });

  it("原话打转触发（相似度分支）", () => {
    const loop = Array.from({ length: 5 }, (_, i) =>
      entry(
        i % 2 === 0 ? "a" : "b",
        [i % 2 === 0 ? "b" : "a"],
        "[R1] 收工，确认一致，无新事项",
      ),
    );
    const verdict = detectLoop(loop);
    expect(verdict.triggered).toBe(true);
    expect(verdict.similarity).toBe(1);
  });

  it("不足 5 条不触发（连续性）", () => {
    expect(detectLoop(variedPairPingPong.slice(0, 4)).triggered).toBe(false);
  });

  it("高度相似但没有确认语义不触发（双条件挡住进度报告）", () => {
    const progress = Array.from({ length: 5 }, (_, i) =>
      entry(
        i % 2 === 0 ? "a" : "b",
                [i % 2 === 0 ? "b" : "a"],
        `@all 任务进度：修复图片粘贴，第 ${i + 1} 次跑测试`,
      ),
    );
    const verdict = detectLoop(progress);
    expect(verdict.triggered).toBe(false);
    // 相似度分支本身是达标的——是词表条件把它挡下来的
    expect(verdict.similarity).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
  });

  it("确认语义但内容各异、且非两人往返不触发", () => {
    const spread = [
      entry("a", ["b"], "收到，你先看 server.ts"),
            entry("b", ["c"], "确认，我去核对 composer"),
      entry("c", ["a"], "同步一下：hub 已改完"),
      entry("a", ["c"], "收到，我这边对齐了"),
      entry("c", ["b"], "确认无误，继续"),
    ];
    expect(detectLoop(spread).triggered).toBe(false);
  });
});
