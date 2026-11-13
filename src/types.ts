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

export interface GroupConfig {
  maxTurns: number;
  contextHistoryCount: number;
  members: Member[];
  /** OpenCode service endpoint; `auth` is the HTTP Basic credential. */
  opencode: {
    baseUrl: string;
    auth?: { username?: string; password?: string };
    /**
     * Model pinned on hub-created member sessions
     * (`POST /api/session/{id}/model {model:{id, providerID}}` right
     * after creation). Without
     * it, new sessions inherit OpenCode's default model, which may be a
     * provider unreachable on this machine.
     */
    model?: ModelRef;
  };
  commands: { codex: string; dsh: string; dshArgs: string[] };
}
