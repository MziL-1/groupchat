import { readFileSync, writeFileSync } from "node:fs";
import {
  DEFAULT_ROOM_ID,
  DEFAULT_ROOM_NAME,
  type AppConfig,
  type CommandConfig,
  type GroupConfig,
  type Member,
  type MemberType,
type RoomConfig,
  type ServiceConfig,
  type SharedConfig,
} from "./types.js";

const DEFAULT_MAX_TURNS = 5;
const DEFAULT_CONTEXT_HISTORY_COUNT = 10;
const DEFAULT_OPENCODE_BASE_URL = "http://127.0.0.1:4096";
const DEFAULT_CODEX_COMMAND = "codex";
const DEFAULT_DSH_COMMAND =
  "E:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd";

const MEMBER_TYPES: readonly string[] = [
  "opencode",
  "codex",
  "dsh",
  "human",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value ==="object" && value !== null && !Array.isArray(value);
}

/**
 * Read an integer config field: absent (`undefined`) falls back to
 * `fallback`; anything present must be an integer ≥ `min`, otherwise the
 * load fails with a clear error (a fractional/negative `maxTurns` would
 * otherwise brick the round budget — `0 >= -1` refuses every reply).
 */
function readIntField(
  value: unknown,
  field: string,
  path: string,
  fallback: number,
  min: number,
): number {
  if (value === undefined) return fallback;
  if(typeof value !== "number" || !Number.isInteger(value) || value < min) {
    const kind = min> 0 ? "positive" : "non-negative";
    throw new Error(
      `Config ${path}: "${field}" must be a ${kind} integer`,
    );
  }
  return value;
}

/** Parse and validate one room's memberlist. */
function parseMembers(value: unknown, path: string): Member[] {
  if (!Array.isArray(value)) {
    throw new Error(`Config ${path} must be a JSON objectwith "members"`);
  }
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`Member at index ${index} must be an object`);
    }
    const { name, type, sessionId } = entry;
    if (typeof name !== "string") {
      throw new Error(`Member at index ${index} must have a string "name"`);
    }
    if (typeof type !== "string" || !MEMBER_TYPES.includes(type)) {
      throw new Error(
        `Unknown member type "${String(type)}" for member "${name}"`,
      );
    }
    const member: Member = { name, type: type as MemberType };
    if (typeof sessionId === "string") {
      member.sessionId = sessionId;
    }
    return member;
  });
}

/** Parse one entry of the `rooms` array. */
function parseRoom(entry: unknown, index: number, path: string): RoomConfig {
  if (!isRecord(entry)) {
    throw new Error(`Room at index ${index} mustbe an object`);
  }
  const { id, name, members, maxTurns, contextHistoryCount } = entry;
  if (typeof id !== "string" || id === "") {
    throw new Error(`Room at index ${index} must have a string "id"`);
  }
  if (typeof name !== "string" || name ==="") {
    throw new Error(`Room "${id}" must have a non-empty string "name"`);
  }
  return {
    id,
    name,
    maxTurns: readIntField(maxTurns, "maxTurns", path, DEFAULT_MAX_TURNS, 1),
    contextHistoryCount: readIntField(
      contextHistoryCount,
      "contextHistoryCount",
      path,
      DEFAULT_CONTEXT_HISTORY_COUNT,
      0,
    ),
    members: parseMembers(members, path),
  };
}

/**
 * Accept bothconfig shapes and always yield `rooms`.
 *
 * A flat file (every `group.json` written before the split) migrates in
 * memory into one room under `DEFAULT_ROOM_ID`, so existing rosters and —
 * via `historyFileFor` — the existing `group-history.jsonl` keep working
 * withoutthe user touching anything. Nothing is written back until they
 * run a command that persists (`/add`, `/new`).
 */
function normalizeRooms(parsed: Record<string, unknown>, path: string): RoomConfig[] {
  if (Array.isArray(parsed.rooms)) {
    if (parsed.rooms.length === 0) {
      throw new Error(`Config ${path} has an empty "rooms" array`);
    }
    return parsed.rooms.map((entry, index) => parseRoom(entry, index, path));
  }
  return [
    {
      id: DEFAULT_ROOM_ID,
      name: DEFAULT_ROOM_NAME,
      maxTurns: readIntField(
        parsed.maxTurns,
        "maxTurns",
        path,
        DEFAULT_MAX_TURNS,
        1,
      ),
      contextHistoryCount: readIntField(
        parsed.contextHistoryCount,
        "contextHistoryCount",
        path,
        DEFAULT_CONTEXT_HISTORY_COUNT,
        0,
      ),
      members: parseMembers(parsed.members, path),
    },
  ];
}

/**
 * One OpenCode session may only belong to one room.
 *
 * A session carries a single conversation, so puttingit in two rooms
 * would make "isolation" fictional — andeach room's adapter would
 * independently bill the same reply into both histories. Enforcedat load
 * so a hand-edited file cannot quietly break the invariant.
 */
function assertExclusiveSessions(rooms: RoomConfig[], path: string): void {
  const owner = new Map<string, { room: RoomConfig; member: Member }>();
  for (const room of rooms) {
    for (const member of room.members) {
      if (member.sessionId === undefined) continue;
      const previous = owner.get(member.sessionId);
      if (previous) {
        if (previous.room.id === room.id) {
          // 同一群聊内重复：两个成员会把同一条回复各计一次费。
          throw new Error(
            `Config ${path}: 群聊「${room.name}」内会话 ${member.sessionId} 出现两次（${previous.member.name} 和 ${member.name}）`,
          );
        }
        throw new Error(
          `Config ${path}: 会话 ${member.sessionId} 同时出现在群聊「${previous.room.name}」和「${room.name}」`,
        );
      }
      owner.set(member.sessionId, { room, member });
    }
  }
}


function assertUniqueRoomIds(rooms: RoomConfig[], path: string): void {

  const seen = new Set<string>();
  for (const room of rooms) {
    if (seen.has(room.id)) {
      throw new Error(`Config ${path}: duplicate room id "${room.id}"`);
    }
    seen.add(room.id);
  }
}

function parseService(parsed: Record<string, unknown>): ServiceConfig {
  const opencode = isRecord(parsed.opencode) ? parsed.opencode : {};
  const auth = isRecord(opencode.auth) ? opencode.auth : undefined;
  const authUsername =
    auth && typeof auth.username === "string" ? auth.username : undefined;
  const authPassword =
    auth && typeof auth.password ==="string" ? auth.password : undefined;
  // 空对象（既无用户名也无口令）= 未配置：否则会被当成“已配置”并发出
  // 空的 `Basic opencode:` 头。
  const authConfigured =
    authUsername !== undefined || authPassword !== undefined;
  const model = isRecord(opencode.model) ? opencode.model : undefined;

  return {
    baseUrl:
      typeof opencode.baseUrl === "string"
        ? opencode.baseUrl
        : DEFAULT_OPENCODE_BASE_URL,
    ...(authConfigured
      ? {
          auth: {
            ...(authUsername !== undefined
              ? { username: authUsername }
              : {}),
            ...(authPassword !== undefined
              ? { password: authPassword }
              : {}),
          },
        }
      : {}),
    ...(model &&
    typeof model.providerID === "string" &&
    typeof model.modelID ==="string"
      ? {
          model: {
            providerID: model.providerID,
            modelID: model.modelID,
          },
        }
      : {}),
  };
}

function parseCommands(parsed: Record<string, unknown>): CommandConfig {
  const commands = isRecord(parsed.commands) ? parsed.commands : {};
  return {
    codex:
      typeof commands.codex ==="string" ? commands.codex : DEFAULT_CODEX_COMMAND,
    dsh: typeof commands.dsh === "string"? commands.dsh : DEFAULT_DSH_COMMAND,
    dshArgs:
      Array.isArray(commands.dshArgs) &&
      commands.dshArgs.every((a) => typeof a ==="string")
        ? [...commands.dshArgs]
        : [],
  };
}

export function loadConfig(path: string): AppConfig {
  const raw = readFileSync(path, "utf8");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in config file ${path}: ${(error as Error).message}`,
    );
  }

  if (!isRecord(parsed)) {
    throw new Error(`Config ${path} must be a JSON object with "members"`);
  }

  const rooms = normalizeRooms(parsed, path);
  assertUniqueRoomIds(rooms, path);
assertExclusiveSessions(rooms, path);

  return {
    rooms,
    opencode: parseService(parsed),
    commands: parseCommands(parsed),
  };
}

/**
 * One-line summary of what a load or reload touched — shared by the
 * panel's `/reload` and the single-hub fallback,so the two paths can
 * never drift apart in what they claim to have done.
 */
export function summarize(app: AppConfig): string {
  const members = app.rooms.reduce((n, room) => n + room.members.length, 0);
  return `已重载 ${app.rooms.length} 个群聊 · ${members} 名成员`;
}

/**
 * The room-scoped view handed to `Hub` / `buildEnvelope`, built from the
 * room itself plus the shared settings.
 *
 * Takes the `RoomConfig` rather than looking it up by id: `/new` builds a
 * runtime for a room that the module-level confighas not been toldabout
 * yet, and a lookup would throw `Unknown group chat` on the very room it
 * is supposedto open.
 */
export function roomConfigView(
  room: RoomConfig,
  shared: SharedConfig,
): GroupConfig {
  return {
    maxTurns: room.maxTurns,
    contextHistoryCount: room.contextHistoryCount,
    members: room.members,
    opencode: shared.opencode,
    commands: shared.commands,
  };
}

/** `roomConfigView` for a room already present in `app`. */
export function roomView(app: AppConfig, roomId: string): GroupConfig {
  const room = app.rooms.find((r) => r.id === roomId);
  if (!room) {
    throw new Error(`Unknown group chat: ${roomId}`);
  }
  return roomConfigView(room, app);
}

/**
 * Read the config, hand `mutate` the normalized rooms, write the result
 * back and return the reloaded `AppConfig`.
 *
 * The legacy flat keys are dropped onwrite: `rooms` becomes the single
 * source of truth, so a reader never has to guess which of two`maxTurns`
 * wins. Every other key (`_comment`, `_codex_member_disabled`, …)
 * round-trips untouched, and the document is fullyserialized before the
 * one `writeFileSync`, so a failure can never truncate the user's file.
 */
function rewriteRooms(
  path: string,
  mutate: (rooms: RoomConfig[]) => RoomConfig[],
): AppConfig {
  const raw = readFileSync(path, "utf8");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in config file ${path}: ${(error as Error).message}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(`Config ${path} must be a JSONobject with "members"`);
  }

  const rooms = mutate(normalizeRooms(parsed, path));
  const next: Record<string, unknown> = { ...parsed, rooms };
  delete next.members;
  delete next.maxTurns;
  delete next.contextHistoryCount;

  let serialized: string;
  try {
    serialized = `${JSON.stringify(next, null, 2)}\n`;
  } catch (error) {
    throw new Error(`配置序列化失败: ${(error as Error).message}`);
  }
  writeFileSync(path, serialized, "utf8");

  return loadConfig(path);
}

/** Where a session already lives, for the cross-room exclusivity rule. */
function findSessionOwner(
  rooms: RoomConfig[],
  sessionId: string,
): { room: RoomConfig; member: Member } | undefined {
  for (const room of rooms) {
        const member = room.members.find((m) => m.sessionId === sessionId);
    if (member) return { room, member };
  }
  return undefined;
}

/**
 * Append one member to one room — the persistence half of `/add`.
 *
 * Both conflicts are rejected before anything iswritten: a duplicate
 * name inside the room, and a session already owned by *any* room (the
 * message names that room, since the calleris looking at a different
 * one).
 */
export function appendMember(
  path: string,
  roomId: string,
  member: Member,
): AppConfig {
  return rewriteRooms(path, (rooms) => {
    const room = rooms.find((r) => r.id === roomId);
    if (!room) throw new Error(`Unknown groupchat: ${roomId}`);

    if (room.members.some((m) => m.name === member.name)) {
      throw new Error(`名册已有成员 ${member.name}`);
    }
    if (member.sessionId !== undefined) {
      const owner = findSessionOwner(rooms, member.sessionId);
      if (owner) {
        throw new Error(
          owner.room.id === roomId
            ? `该会话已在名册：${owner.member.name}`
            : `该会话已在群聊「${owner.room.name}」：${owner.member.name}`,
        );
      }
    }

    return rooms.map((r) =>
      r.id === roomId ? { ...r, members: [...r.members, member] } : r,
    );
  });
}

/** What `/new` needs to describe a room before it exists. */
export interface RoomSpec {
  name: string;
  members?: Member[];
  maxTurns?: number;
  contextHistoryCount?: number;
}

/** `美术` → `美术`,`My Room` → `My-Room`, `美术 2` → `room`. */
function slugify(name: string): string {
  return name
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

/**
 * A filesystem-safe room id (it names the history file) that is not
 * already taken. Chinese room names slugify to nothing, so they fall back
 *to `room`, `room-2`, …
 */
function uniqueRoomId(name: string, rooms: RoomConfig[]): string {
  const base = slugify(name) || "room";
  if (!rooms.some((r) => r.id === base)) return base;
  for (let n = 2; n< 1000; n++) {
    const candidate = `${base}-${n}`;
    if (!rooms.some((r) => r.id === candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/**
 * Persist a new room and return the reloaded config — the persistence
 * half of `/new`. Rejects a duplicate room name and any session another
 * room already owns; the new room id is derived from the name.
 */
export function createRoom(path: string, spec: RoomSpec): AppConfig {
  const name = spec.name.trim();
  if (name === "") throw new Error("群聊名字不能为空");

  return rewriteRooms(path, (rooms) => {
    if (rooms.some((r) => r.name === name)) {
      throw new Error(`已有群聊「${name}」`);
    }
    for (const member of spec.members ?? []) {
      if (member.sessionId === undefined) continue;
      const owner = findSessionOwner(rooms, member.sessionId);
      if (owner) {
        throw new Error(
          `该会话已在群聊「${owner.room.name}」：${owner.member.name}`,
        );
      }
    }
    return [
...rooms,
      {
        id: uniqueRoomId(name, rooms),
        name,
        maxTurns: spec.maxTurns ?? DEFAULT_MAX_TURNS,
        contextHistoryCount:
          spec.contextHistoryCount ?? DEFAULT_CONTEXT_HISTORY_COUNT,
        members: spec.members ?? [],
      },
    ];
  });
}

/** Explicit-id variant used by the JavaWeb bridge (`POST /api/rooms`). */
export interface RoomCreateSpec extends RoomSpec {
  id: string;
}

/**
 * Persist a new room with a caller-chosen id (e.g. `proj-3`), used by the
 * JavaWeb bridge. Rejects a duplicate id or a session another room already
 * owns before writing anything; the config is reloaded and returned so the
 * caller can reconcile live runtimes from it.
 */
export function createRoomWithId(
  path: string,
  spec: RoomCreateSpec,
): AppConfig {
  const id = spec.id.trim();
  const name = spec.name.trim();
  if (id === "") throw new Error("群聊 id 不能为空");
  if (name === "") throw new Error("群聊名字不能为空");

  return rewriteRooms(path, (rooms) => {
    if (rooms.some((r) => r.id === id)) {
      throw new Error(`群聊 id 已存在：${id}`);
    }
    for (const member of spec.members ?? []) {
      if (member.sessionId === undefined) continue;
      const owner = findSessionOwner(rooms, member.sessionId);
      if (owner) {
        throw new Error(
          `该会话已在群聊「${owner.room.name}」：${owner.member.name}`,
        );
      }
    }
    return [
      ...rooms,
      {
        id,
        name,
        maxTurns: spec.maxTurns ?? DEFAULT_MAX_TURNS,
        contextHistoryCount:
          spec.contextHistoryCount ?? DEFAULT_CONTEXT_HISTORY_COUNT,
        members: spec.members ?? [],
      },
    ];
  });
}
