import { describe, expect, it } from "vitest";
import { addressesHuman, roundLabel } from "../src/render/message";

describe("addressesHuman", () => {
it("matches @name only at a word boundary", () => {
    expect(addressesHuman("@you 看下", "you")).toBe(true);
    expect(addressesHuman("前缀@you", "you")).toBe(true);
    expect(addressesHuman("@yours", "you")).toBe(false);
    expect(addressesHuman("@you2", "you")).toBe(false);
    expect(addressesHuman("没有点名", "you")).toBe(false);
  });

  it("finds a mention that is not at the start", () => {
    expect(addressesHuman("结论：@you 拍板", "you")).toBe(true);
  });
});

describe("roundLabel", () => {
  it("renders a positive round as R<n>", () => {
    expect(roundLabel(3)).toBe("R3");
  });

  it("hides rounds that do not exist (system lines, pre-round speech)", () => {
    expect(roundLabel(null)).toBeNull();
    expect(roundLabel(undefined)).toBeNull();
    expect(roundLabel(0)).toBeNull();
  });
});
