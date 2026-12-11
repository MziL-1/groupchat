import { readFileSync, writeFileSync } from "node:fs";
import type { GroupConfig, Member, MemberType } from "./types.js";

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
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    const kind = min > 0 ? "positive" : "non-negative";
    throw new Error(
      `Config ${path}: "${field}" must be a ${kind} integer`,
    );
  }
  return value;
}

export function loadConfig(path: string): GroupConfig {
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
  if (!Array.isArray(parsed.members)) {
    throw new Error(`Config ${path} is missing required field "members"`);
  }

  const members: Member[] = parsed.members.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`Member at index ${index} must be an object`);
    }
    const { name, type, sessionId } = entry;
    if (typeof name !== "string") {
      throw new Error(`Member at index ${index} must have a string "name"`);
    }
    if (typeof type !== "string" || !MEMBER_TYPES.includes(type)) {
      throw new Error(`Unknown member type "${String(type)}" for member "${name}"`);
    }
    const member: Member = { name, type: type as MemberType };
    if (typeof sessionId === "string") {
      member.sessionId = sessionId;
    }
    return member;
  });

  const opencode = isRecord(parsed.opencode) ? parsed.opencode : {};
  const commands = isRecord(parsed.commands) ? parsed.commands : {};
  const auth = isRecord(opencode.auth) ? opencode.auth : undefined;
  const authUsername =
    auth && typeof auth.username === "string" ? auth.username : undefined;
  const authPassword =
    auth && typeof auth.password === "string" ? auth.password : undefined;
  // 空对象（既无用户名也无口令）= 未配置：否则会被当成“已配置”并发出
  // 空的 `Basic opencode:` 头。
  const authConfigured =
    authUsername !== undefined || authPassword !== undefined;
  const model = isRecord(opencode.model) ? opencode.model : undefined;

  return {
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
    members,
    opencode: {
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
      typeof model.modelID === "string"
        ? {
            model: {
              providerID: model.providerID,
              modelID: model.modelID,
            },
          }
        : {}),
    },
    commands: {
      codex:
        typeof commands.codex === "string"
          ? commands.codex
          : DEFAULT_CODEX_COMMAND,
      dsh:
        typeof commands.dsh === "string" ? commands.dsh : DEFAULT_DSH_COMMAND,
      dshArgs:
        Array.isArray(commands.dshArgs) &&
        commands.dshArgs.every((a) => typeof a === "string")
          ? [...commands.dshArgs]
          : [],
    },
  };
}

/**
 * Append one member to the config file and return the reloaded config —
 * the persistence half of the panel's`/add` command.
 *
 * The file is parsed as raw JSON (not through `loadConfig`) so every key
 * the loader ignores survives the round-trip: `_comment`,
 * `_codex_member_disabled` and any future documentation fields keep their
 * values. A member whose `name` is already on the roster,or whose
 * `sessionId` is already attached under another name, is rejected before
 * anything is written — the second case would otherwise fork one window
 * into two members that both bill the same replies.
 *
 * The document is serialized in full before the single `writeFileSync`,
 * so a serialization failure can never truncate the user's config.
 */
export function appendMember(path: string, member: Member): GroupConfig {
  const raw = readFileSync(path, "utf8");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in config file ${path}: ${(error as Error).message}`,
    );
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.members)) {
    throw new Error(`Config ${path} must be a JSON object with "members"`);
  }

  const rawMembers = parsed.members as unknown[];
  // 非对象条目直接拒绝：filter 掉会静默删掉用户配置里的行。
  if (!rawMembers.every(isRecord)) {
    throw new Error(`Config ${path} 的 members 必须全是对象`);
  }
  const members = rawMembers;
  if (members.some((m) => m.name === member.name)) {
    throw new Error(`名册已有成员 ${member.name}`);
  }
  if(member.sessionId !== undefined) {
    const owner = members.find((m) => m.sessionId === member.sessionId);
    if (owner) throw new Error(`该会话已在名册：${String(owner.name)}`);
  }

  const next = { ...parsed, members: [...members, member] };
  let serialized: string;
  try {
    serialized = `${JSON.stringify(next, null, 2)}\n`;
  } catch (error) {
    throw new Error(`配置序列化失败: ${(error as Error).message}`);
  }
  writeFileSync(path, serialized, "utf8");

  return loadConfig(path);
}
