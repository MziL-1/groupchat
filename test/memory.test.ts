import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it} from "vitest";
import { Memory, memoryFileFor } from "../src/memory";
import { DEFAULT_ROOM_ID } from "../src/types";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-memory-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Memory", () => {
  it("all() returns [] when the room has no memory yet", () => {
    expect(new Memory(join(dir, "m.jsonl")).all()).toEqual([]);
  });

  it("add() persists one JSON line per note, oldest first", () => {
    const memory = new Memory(join(dir, "m.jsonl"));
    memory.add("w", "信封只发增量");
    memory.add("you", "M1 要做迟到标记");

    const notes = memory.all();
    expect(notes).toHaveLength(2);
    expect(notes[0]!.text).toBe("信封只发增量");
    expect(notes[0]!.from).toBe("w");
    expect(notes[1]!.from).toBe("you");
    expect(notes[0]!.id).not.toBe(notes[1]!.id);
  });

  it("survives across instances (a later reader sees what an earlier one wrote)", () => {
    const file = join(dir, "m.jsonl");
    new Memory(file).add("groupchat", "notice 改成有界缓冲");

    expect(new Memory(file).all().map((n) => n.text)).toEqual([
      "notice 改成有界缓冲",
    ]);
  });

  it("skips a corrupted line instead of losing the good ones", () => {
    const file = join(dir, "m.jsonl");
    const memory = new Memory(file);
    memory.add("w", "first");
    appendFileSync(file, "{broken json\n");
    memory.add("w", "second");

    expect(memory.all().map((n) => n.text)).toEqual(["first", "second"]);
  });

  it("search matches text and author, case-insensitively", () => {
    const memory = new Memory(join(dir, "m.jsonl"));
    memory.add("w", "Envelope sends only the delta");
    memory.add("you", "信封只发增量");

    expect(memory.search("delta").map((n) => n.from)).toEqual(["w"]);
    expect(memory.search("ENVELOPE").map((n) => n.from)).toEqual(["w"]);
    expect(memory.search("增量").map((n) => n.from)).toEqual(["you"]);
    expect(memory.search("you").map((n) => n.from)).toEqual(["you"]);
    expect(memory.search("")).toEqual([]);
    expect(memory.search("没有这条")).toEqual([]);
  });

  it("render() returns the newest notes as markdown, newest last", () => {
    const memory = new Memory(join(dir, "m.jsonl"));
    memory.add("w", "第一条");
    memory.add("you", "第二条");

    expect(memory.render()).toBe("- 第一条 —— w\n- 第二条 —— you");
  });

  it("render() honours the limit and returns '' when there is nothing", () => {
    const empty = new Memory(join(dir, "empty.jsonl"));
    expect(empty.render()).toBe("");

    const memory = new Memory(join(dir, "m.jsonl"));
    for (const text of ["一", "二", "三"]) memory.add("w", text);
    expect(memory.render(2)).toBe("- 二 —— w\n- 三 —— w");
  });
});

describe("memoryFileFor", () => {
  it("keeps the default room on the pre-split file name", () => {
    expect(memoryFileFor(DEFAULT_ROOM_ID)).toBe("group-memory.jsonl");
  });

  it("gives every other room its own file", () => {
    expect(memoryFileFor("design")).toBe("group-memory.design.jsonl");
  });
});
