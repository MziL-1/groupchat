import { describe, expect, it } from "vitest";
import {
  applyMention,
  findMentionQuery,
  matchNames,
} from "../src/web/mention";

describe("findMentionQuery", () => {
  it("finds an empty mention at the start", () => {
    expect(findMentionQuery("@", 1)).toEqual({ at: 0, prefix: ""});
  });

  it("finds a half-typed name mid-sentence", () => {
    expect(findMentionQuery("hi @Al", 6)).toEqual({ at: 3, prefix: "Al" });
  });

  it("keeps CJK in the prefix — roster names are oftenChinese", () => {
    expect(findMentionQuery("@美术", 3)).toEqual({ at: 0, prefix: "美术" });
  });

  it("ignores a caret that is not inside a mention", () => {
    expect(findMentionQuery("hello", 5)).toBeNull();
    expect(findMentionQuery("@AI done", 8)).toBeNull();
    expect(findMentionQuery("", 0)).toBeNull();
  });

  it("refuses an @ glued to a word — that is an address", () => {
    expect(findMentionQuery("mail@ab", 7)).toBeNull();
    // but Chinese prose abutting an @ still counts, as parseMentions does
    expect(findMentionQuery("小明@ab", 5)).toEqual({ at: 2, prefix: "ab" });
  });

  it("starts over at a second @", () => {
    expect(findMentionQuery("go @x @AI", 9)).toEqual({ at: 6, prefix: "AI" });
  });

  it("stops at whitespace so a finished mention is left alone", () => {
    expect(findMentionQuery("@AI hello", 9)).toBeNull();
  });
});

describe("matchNames", () => {
  const roster = ["AI", "w", "美术"];

  it("matches case-insensitively but returns the canonical name", () => {
    expect(matchNames("ai", roster)).toEqual(["AI"]);
  });

  it("returns everyone for an empty prefix, roster order kept", () => {
    expect(matchNames("", roster)).toEqual(["AI", "w", "美术"]);
  });

  it("matches Chinese prefixes", () => {
    expect(matchNames("美", roster)).toEqual(["美术"]);
  });

  it("returns nothing when nobody matches", () => {
    expect(matchNames("zz", roster)).toEqual([]);
  });
});

describe("applyMention", () => {
  it("splices the name and parks the caret after a newspace", () => {
    const result = applyMention("hi @Al", { at: 3, prefix: "Al" }, 6, "AI");
    expect(result).toEqual({ text: "hi @AI ", caret: 7 });
  });

  it("does not double the space when one already follows", () => {
    const result = applyMention("@Al hello", { at: 0, prefix: "Al" }, 3, "AI");
    expect(result).toEqual({ text: "@AI hello", caret: 3 });
  });

  it("keeps punctuation tight against the name", () => {
    const result = applyMention(
      "@Al, see this",
      { at: 0, prefix: "Al" },
      3,
      "AI",
    );
    expect(result).toEqual({ text: "@AI, see this", caret: 3 });
  });

  it("inserts a space before CJK so the mention still parses", () => {
    const result = applyMention("@Al你好", { at: 0, prefix: "Al" }, 3, "AI");
    expect(result).toEqual({ text: "@AI 你好", caret: 4 });
  });
});
