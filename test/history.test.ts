import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { History, type GroupMessage } from "../src/history";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-history-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function msg(id: string, text: string): GroupMessage {
  return {
    id,
    ts: 1700000000000,
    from: "alice",
    to: ["bob"],
    text,
    kind: "agent",
    round: null,
  };
}

describe("History", () => {
  it("last(2) returns the 2 most recent messages in append order", () => {
    const history = new History(join(dir, "history.jsonl"));
    history.append(msg("1", "first"));
    history.append(msg("2", "second"));
    history.append(msg("3", "third"));

    const recent = history.last(2);
    expect(recent.map((m) => m.id)).toEqual(["2", "3"]);
    expect(recent[0]!.text).toBe("second");
    expect(recent[1]!.text).toBe("third");
  });

  it("skips corrupted lines (invalid JSON) without throwing", () => {
    const file = join(dir, "history.jsonl");
    appendFileSync(file, `${JSON.stringify(msg("1", "ok"))}\n`);
    appendFileSync(file, "{this is not valid json\n");
    appendFileSync(file, `${JSON.stringify(msg("2", "fine"))}\n`);

    const history = new History(file);
    expect(() => history.all()).not.toThrow();
    expect(history.all().map((m) => m.id)).toEqual(["1", "2"]);
  });

  it("last(100) returns all messages when fewer exist", () => {
    const history = new History(join(dir, "history.jsonl"));
    history.append(msg("1", "a"));
    history.append(msg("2", "b"));

    const all = history.last(100);
    expect(all).toHaveLength(2);
    expect(all.map((m) => m.id)).toEqual(["1", "2"]);
  });

  it("append persists each message as one JSON line on disk", () => {
    const file = join(dir, "history.jsonl");
    const history = new History(file);
    history.append(msg("1", "hello"));
    history.append(msg("2", "world"));

    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual(msg("1", "hello"));
    expect(JSON.parse(lines[1]!)).toEqual(msg("2", "world"));
  });

  it("history survives across instances (reads what a previous one wrote)", () => {
    const file = join(dir, "history.jsonl");
    new History(file).append(msg("1", "persisted"));

    const reopened = new History(file);
    expect(reopened.all().map((m) => m.id)).toEqual(["1"]);
  });

    it("all() returns [] for a history file that does not exist yet", () => {
    const file = join(dir, "history.jsonl");
    expect(existsSync(file)).toBe(false);
    expect(new History(file).all()).toEqual([]);
  });

  it("增量读：首次 all() 之后落盘的新行会被读到，且不重复解析", () => {
    const file = join(dir, "history.jsonl");
    const history = new History(file);
    history.append(msg("1", "one"));
    expect(history.all().map((m) => m.id)).toEqual(["1"]);

    // 另一个实例（或进程）直接写文件
    appendFileSync(file, `${JSON.stringify(msg("2", "two"))}\n`);

    expect(history.all().map((m) => m.id)).toEqual(["1", "2"]);
    // 同一批字节不会被解析两次
    expect(history.all().map((m) => m.id)).toEqual(["1", "2"]);
  });

  it("文件被截断/替换 → 缓存重置，不吐出已失效的旧行", () => {
    const file = join(dir, "history.jsonl");
    const history = new History(file);
    history.append(msg("1", "one"));
    history.append(msg("2", "two"));
    expect(history.all()).toHaveLength(2);

    writeFileSync(file, `${JSON.stringify(msg("9", "replaced"))}\n`);

    expect(history.all().map((m) => m.id)).toEqual(["9"]);
  });

  it("写到一半的行（无换行符）不会污染后续读取", () => {
    const file = join(dir, "history.jsonl");
    const history = new History(file);
    history.append(msg("1", "one"));
    expect(history.all()).toHaveLength(1);

    appendFileSync(file, '{"broken'); // 半行：没有结尾换行
    history.append(msg("2", "two"));

    expect(history.all().map((m) => m.id)).toEqual(["1", "2"]);
    expect(history.all().map((m) => m.id)).toEqual(["1", "2"]);
  });

  it("retract marks a message retracted and persists across instances", () => {
    const file = join(dir, "history.jsonl");
    const history = new History(file);
    history.append(msg("1", "one"));
    history.append(msg("2", "two"));

    expect(history.retract("1")).toBe(true);
    expect(history.retract("1")).toBe(false); // already retracted
    expect(history.retract("missing")).toBe(false);
    expect(history.all().find((m) => m.id === "1")!.retracted).toBe(true);
    expect(history.all().find((m) => m.id === "2")!.retracted).toBeUndefined();

    // persisted: a fresh reader sees the flag
    const reopened = new History(file);
    expect(reopened.all().find((m) => m.id === "1")!.retracted).toBe(true);
    expect(reopened.all().find((m) => m.id === "2")!.retracted).toBeUndefined();
  });
});
