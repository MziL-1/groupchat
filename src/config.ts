import { readFileSync } from "node:fs";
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
  const model = isRecord(opencode.model) ? opencode.model : undefined;

  return {
    maxTurns:
      typeof parsed.maxTurns === "number"
        ? parsed.maxTurns
        : DEFAULT_MAX_TURNS,
    contextHistoryCount:
      typeof parsed.contextHistoryCount === "number"
        ? parsed.contextHistoryCount
        : DEFAULT_CONTEXT_HISTORY_COUNT,
    members,
    opencode: {
      baseUrl:
        typeof opencode.baseUrl === "string"
          ? opencode.baseUrl
          : DEFAULT_OPENCODE_BASE_URL,
      ...(auth
        ? {
            auth: {
              ...(typeof auth.username === "string"
                ? { username: auth.username }
                : {}),
              ...(typeof auth.password === "string"
                ? { password: auth.password }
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
