export type MemberType = "opencode" | "codex" | "dsh" | "human";

/** 一次模型引用：provider + model，与 OpenCode `/session/{id}/model` 载荷同构。 */
export interface ModelRef {
  providerID: string;
  modelID: string;
}

export interface Member {
  name: string;
  type: MemberType;
  sessionId?: string;
}

/** OpenCode service endpoint; `auth` is the HTTP Basic credential. */
export interface ServiceConfig {
  baseUrl: string;
  auth?: { username?: string; password?: string };
  /**
   * Model pinned on hub-created member sessions
   * (`POST /api/session/{id}/model {model:{id, providerID}}` right
   * after creation). Without it,new sessions inherit OpenCode's default
   * model, which may be a provider unreachable on this machine.
   */
  model?: ModelRef;
}

/** Executable paths for the CLI-backed member types. */
export interface CommandConfig {
  codex: string;
  dsh: string;
  dshArgs: string[];
}

/** The settings every group chat shares — no room owns them. */
export interface SharedConfig {
  opencode: ServiceConfig;
  commands: CommandConfig;
}

/**
 * One group chat: its own roster andround budget. Its *context* lives in
 * a separate `History` file keyed by `id`, so two rooms never seeeach
 * other's messages — the whole point of splitting the room.
 */
export interface RoomConfig {
  id: string;
  name: string;
  maxTurns: number;
  contextHistoryCount: number;
  members: Member[];
}

/**The config file: every room, plus the settings they share. */
export interface AppConfig extends SharedConfig {
  rooms: RoomConfig[];
}

/**
 * One room's view, handed to `Hub`, the adapter factory and
 * `buildEnvelope`. Unchanged from thesingle-room design so those callers
 * stay room-agnostic: they are always giventhe room they serve.
 */
export interface GroupConfig extends SharedConfig {
  maxTurns: number;
  contextHistoryCount: number;
  members: Member[];
}

/**
 * Id of the room a flat, pre-split `group.json` migrates into,and the
 * only room whose history keeps the original `group-history.jsonl` path —
 * existing conversationssurvive the upgrade untouched.
 */
export const DEFAULT_ROOM_ID = "default";

/** Display name of that migrated room. */
export const DEFAULT_ROOM_NAME = "默认";
