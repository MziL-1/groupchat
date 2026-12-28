import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DEFAULT_ROOM_ID } from "./types.js";

/** One entry in a room's shared knowledge base. */
export interface MemoryNote {
  id: string;
  ts: number;
  /** Who wrote it — a member name or the human's name. */
  from: string;
  text: string;
}

/**
 * One room's shared knowledge base — the "we said this last time"
 * surface @you asked for (roadmap M3 /his #4: "一个群聊房间可以建一个
 * 共享知识库和上下文").
 *
 * Whya file and not the group history: history is an append-only log of
 * WHAT WAS SAID (transient, round-scoped, and— once D1 lands — mostly
 * *not* replayed to anyone), while memory is the small set of things
 * worth re-reading every round: decisions, conventions, file locations,
 * "we already tried X". Agentsread it before answering, write into it
 * when they settle something, and stopre-deriving it each round.
 *
 * Storage mirrors `History`: one JSON line per note, one file per room,
 * so a room's memory is exactly as isolated as its history. Unlike
 * `History` it reads the whole file on every call — notes are meant to
 * stay in the dozens, and `render()` is the only hot path (once per
 * envelope). If aroom ever grows past that, swap in History's
 * incremental reader; the public surface will not change.
 */
export class Memory {
  constructor(private readonly file: string) {}

  /** Append one note and return it as stored. */
  add(from: string, text: string): MemoryNote {
    const note: MemoryNote = {
      id: randomUUID(),
      ts: Date.now(),
      from,
      text,
    };
    appendFileSync(this.file, `${JSON.stringify(note)}\n`, "utf8");
    return note;
  }

  /** Every note, oldest first. */
  all(): MemoryNote[] {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return []; // no memory yet —an empty room, not an error
    }

    const notes: MemoryNote[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try {
        notes.push(JSON.parse(line) as MemoryNote);
      } catch{
        // skip corrupted line — one bad write must not hide the rest
      }
    }
    return notes;
  }

  /**
   * Case-insensitive substring match over text and author. Deliberately
   * naive: `/memory search` runs in a terminal on a file of dozens of
   * lines, and a wrong-but-present hit beats a missing index.
   */
  search(query: string): MemoryNote[] {
    const needle= query.trim().toLowerCase();
    if (needle === "") return [];
    return this.all().filter(
      (note) =>
        note.text.toLowerCase().includes(needle) ||
        note.from.toLowerCase().includes(needle),
    );
  }

  /**
   * Full-replacement rewrite (used by the JavaWeb knowledge-base projection:
   * `PUT /api/room/:id/memory`). Every note gets a fresh id and timestamp;
   * the file is replaced atomically via a temp file + rename so a failed
   * write can never truncate the existing notes.
   */
  replace(
    notes: ReadonlyArray<{ text: string; from?: string }>,
  ): MemoryNote[] {
    const now = Date.now();
    const stored: MemoryNote[] = notes.map((note) => ({
      id: randomUUID(),
      ts: now,
      from: note.from !== undefined && note.from.trim() !== "" ? note.from.trim() : "you",
      text: note.text.trim(),
    }));
    const body = stored.map((note) => `${JSON.stringify(note)}\n`).join("");
    const tmp = `${this.file}.tmp-${randomUUID()}`;
    writeFileSync(tmp, body, "utf8");
    renameSync(tmp, this.file);
    return stored;
  }

  /**
   * The most recent `limit` notes as markdown — what an envelope or
   * `/memory list` prints. Empty string when there is nothing to say,
   * so callers can skip the section entirely instead of showing a
   * heading with no content.
   */
  render(limit = 20): string {
    const notes = this.all().slice(-Math.max(0, limit));
    if (notes.length === 0) return "";
    return notes
      .map((note) => `- ${note.text} —— ${note.from}`)
      .join("\n");
  }
}

/**
 * The JSONL file one room's shared memory lives in — the sibling of
 * `historyFileFor`, with the same default-room rule so existing rooms
 * keep their pre-split file name.
 */
export function memoryFileFor(roomId: string): string {
  return roomId === DEFAULT_ROOM_ID
    ? "group-memory.jsonl"
    : `group-memory.${roomId}.jsonl`;
}
