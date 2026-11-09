export type MemberType = "opencode" | "codex" | "dsh" | "human";

export interface Member {
  name: string;
  type: MemberType;
  sessionId?: string;
}

export interface GroupConfig {
  maxTurns: number;
  contextHistoryCount: number;
  members: Member[];
  opencode: { baseUrl: string };
  commands: { codex: string; dsh: string; dshArgs: string[] };
}
