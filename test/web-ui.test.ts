import { describe, expect, it } from "vitest";
import {
  TYPEWRITER_MAX_MS,
  typewriterDuration,
  typewriterSlice,
} from "../src/web/typewriter";
import {
  formatMemberStatus,
  pickPrimaryStatus,
  STATUS_PRIORITY,
  type MemberStatus,
} from "../src/web/memberStatus";

describe("web typewriter", () => {
  it("shows nothing at elapsed 0 and the full text at the end", () => {
    const text = "你好，世界";
    expect(typewriterSlice(text, 0)).toBe("");
    expect(typewriterSlice(text, typewriterDuration(text))).toBe(text);
  });

  it("reveals a growing prefix", () => {
    const text = "abcdefghij";
    const duration = typewriterDuration(text);
    const a = typewriterSlice(text, duration * 0.25);
    const b = typewriterSlice(text, duration * 0.75);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(a.length);
    expect(text.startsWith(a)).toBe(true);
    expect(text.startsWith(b)).toBe(true);
    expect(b.length).toBeLessThan(text.length);
  });

  it("caps long replies so they never take minutes", () => {
    const text = "字".repeat(5000);
    expect(typewriterDuration(text)).toBe(TYPEWRITER_MAX_MS);
    expect(typewriterSlice(text, TYPEWRITER_MAX_MS)).toBe(text);
    expect(typewriterSlice(text, TYPEWRITER_MAX_MS / 2).length).toBe(2500);
  });

  it("treats empty text as instant", () => {
    expect(typewriterDuration("")).toBe(0);
    expect(typewriterSlice("", 0)).toBe("");
  });
});

describe("web member status", () => {
  it("formats all five states with their emoji and detail", () => {
    const cases: Array<[MemberStatus, string]> = [
      [{ kind: "stuck", detail: "45s 无进展" }, "🔴 卡住 · 45s 无进展"],
      [{ kind: "awaiting_answer", detail: "2m 前" }, "🟡 等你回答 · 2m 前"],
      [{ kind: "awaiting_reply", detail: "已 1 轮" }, "🟠 等回复 · 已 1 轮"],
      [{ kind: "running", detail: "12s 前活动" }, "🟢 执行中 · 12s 前活动"],
      [{ kind: "idle", detail: "3m 前活动" }, "⚪ 空闲 · 3m 前活动"],
    ];
    for (const [status, expected] of cases) {
      expect(formatMemberStatus(status)).toBe(expected);
    }
    expect(formatMemberStatus({ kind: "idle", detail: "" })).toBe("⚪ 空闲");
  });

  it("picks the highest priority when signals overlap", () => {
    expect(STATUS_PRIORITY).toHaveLength(5);
    const statuses: MemberStatus[] = [
      { kind: "idle", detail: "3m 前活动" },
      { kind: "awaiting_reply", detail: "已 1 轮" },
      { kind: "stuck", detail: "45s 无进展" },
      { kind: "awaiting_answer", detail: "2m 前" },
    ];
    expect(pickPrimaryStatus(statuses)).toEqual(statuses[2]);
    expect(pickPrimaryStatus([statuses[0]!, statuses[3]!])).toEqual(statuses[3]);
    expect(pickPrimaryStatus([])).toBeNull();
  });
});
