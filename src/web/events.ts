import type { GroupMessage } from "../history.js";
import type { RoomInfo } from "../rooms.js";
import type { MemberStatus } from "./memberStatus.js";

/** One notice entry — mirrors `Hub.notice` elements. */
export interface Notice {
  level: "info" | "warn";
  text: string;
}

/**
 * One SSE frame pushed on `/api/events`.
 *
 * This is the single source of truth for the wire shape: the server's
 * `broadcast` takes this type and the browser narrows on `type`, so an
 * event cannot be addedon one side only (previously both ends carried
 * hand-written, differently-typed copies of the same JSON — the client's
 * copy had already drifted and used `type: string`).
 */
export type ServerEvent =
  | { type: "rows"; roomId: string; rows: GroupMessage[] }
  | { type: "notice"; roomId: string; notices: Notice[] }
  | { type: "retract"; roomId: string; id: string }
  | { type: "status"; roomId: string; statuses: Record<string, MemberStatus> }
  | { type: "rooms"; rooms: RoomInfo[] };
