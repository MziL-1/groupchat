import { basicAuthHeader } from "./adapters/opencode.js";
import type { GroupConfig } from "./types.js";

/**
 * One row of `GET /api/session` — the candidates `/sessions` offers: on a
 * shared OpenCode service every window is one session, across every
 * workspace it has ever opened (`location.directory`), so the panel can
 * list them by title + workspace instead of making the human hunt for a
 * `ses_…` id.
 */
export interface SessionInfo {
  id: string;
  /** Session title; emptywhen the service has not named it yet. */
  title: string;
  /** Workspace directory the session runs in; empty when absent. */
  directory: string;
  /**
   * Last time a client viewed the session (ms epoch), falling back to
   * `time.updated` when the service reports noview — the sort key that
   * puts the windows you actually have open at the top.
   */
  viewed: number;
}

/** Mutable cache of the last `/sessions` result; `/add 序号` reads it. */
export interface SessionCache {
  list: SessionInfo[];
}

/** True for a non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object"&& value !== null && !Array.isArray(value);
}

/**
 * List the connected service's sessions, most recently viewed first.
 *
 * `GET /api/session` →`{data: […]}`; entries without an `id` (or not
 * objects at all) are dropped because they cannot be addressed, and a
 * failed request rejects so the caller cansurface the HTTP status —
 * the panel turns that into a warn notice, never a crash.
 */
export async function listOpenCodeSessions(
  cfg: GroupConfig,
  fetchFn: typeof fetch = fetch,
): Promise<SessionInfo[]> {
  const base = cfg.opencode.baseUrl.replace(/\/+$/, "");
  const auth = basicAuthHeader(cfg.opencode.auth);
  const res = await fetchFn(`${base}/api/session`, {
    headers: auth ? { authorization: auth } : {},
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const body: unknown = await res.json().catch(() => null);
  const data = isRecord(body) && Array.isArray(body.data) ? body.data: [];

  const sessions: SessionInfo[] = [];
  for (const entry of data) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    if (id === "") continue;
    const location = isRecord(entry.location) ? entry.location : {};
    const time = isRecord(entry.time) ? entry.time : {};
    const viewed =
      typeof time.viewed === "number"
        ? time.viewed
        : typeof time.updated === "number"
          ? time.updated
          : 0;
    sessions.push({
      id,
      title: typeof entry.title === "string" ? entry.title : "",
      directory:
        typeof location.directory === "string" ? location.directory : "",
      viewed,
    });
  }
  return sessions.sort((a, b) => b.viewed - a.viewed);
}

/**
 * Render the `/sessions` list: `[n] title · workspace · last active`, one
 * per line,capped at `limit` (the roster is a picklist, not a dump — the
 * windows in use sort to the top). Indexes address the FULL cached list,
 * so an `/add 序号` beyond the displayed window still resolves correctly.
 */
export function renderSessionList(list: SessionInfo[], limit = 20): string {
  const shown = list.slice(0, limit);
  const lines = shown.map((session, index) => {
        const title = session.title === "" ? "（未命名）": session.title;
    const directory = session.directory === "" ? "?" : session.directory;
    return `[${index + 1}] ${title} · ${directory} · ${formatTime(session.viewed)}`;
  });
  const cap =
    list.length > shown.length
      ? `（仅列最近 ${shown.length} 个，共 ${list.length} 个）`
      : `（共 ${list.length} 个）`;
  return [
    `OpenCode会话 ${cap}：`,
    ...lines,
    "用法：/add 序号 [名字] 或 /add ses_id [名字]",
  ].join("\n");
}

/** `12-11 16:30`, locale-independent so tests can assert on it. */
function formatTime(ms: number): string {
  if (ms <= 0) return "—";
  const date = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const month = date.getMonth() + 1;
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const minute= pad(date.getMinutes());
  return `${month}-${day} ${hour}:${minute}`;
}
