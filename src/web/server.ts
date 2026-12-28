import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { basicAuthHeader } from "../adapters/opencode.js";
import { createRoomWithId, roomView } from "../config.js";
import type { ServerEvent } from "./events.js";
import type { GroupMessage } from "../history.js";
import { Memory, memoryFileFor } from "../memory.js";
import {
  listOpenCodeSessions,
  type SessionCache,
  type SessionInfo,
} from "../opencodeSessions.js";
import {
  createRoomNav,
  reconcile,
  type PanelEnv,
  type RoomInfo,
  type RoomRuntime,
} from "../rooms.js";
import type { AppConfig, Member } from "../types.js";
import { handleCommand, type CommandContext } from "../panel/commands.js";

/** Static assets live next to `src/` and `dist/` — two levels up from either. */
const PUBLIC_DIR = fileURLToPath(new URL("../../public/", import.meta.url));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

/** How often the server drains history + notices into the SSE streams. */
const TICK_MS = 100;

/** How long a fetched session title stays trusted before a refresh. */
const TITLES_TTL_MS = 60_000;

export interface WebServerOptions {
  env: PanelEnv;
  port: number;
  /** Defaults to loopback. Anything wider exposes your agents to the LAN. */
  host?: string;
  /**
   * Bearer token every `/api` call must carry: header
   * `authorization: Bearer …`, or `?token=` for the SSE stream (an
   * `EventSource` cannot set headers). Requiredwhen `host` is not
   * loopback — without it, anyone on the network can speak as the group
   * and read every session's transcript. An empty string counts as
   * "no token".
   */
  token?: string;
  /** Injected HTTP client for OpenCode session creation (tests). */
  fetchFn?: typeof fetch;
}

export interface WebServer {
  url: string;
  close(): Promise<void>;
}

/** One room as `/api/state` reports it — no adapters, justidentity and size. */
function roomInfo(runtime: RoomRuntime): RoomInfo {
  return {
    id: runtime.id,
    name: runtime.name,
members: runtime.hub.cfg.members.length,
    messages: runtime.history.all().length,
  };
}

/** The roster as the member cards render it. */
function memberInfo(
  member: Member,
  runtime: RoomRuntime,
  titles: Map<string, SessionInfo>,
) {
  const session = member.sessionId ? titles.get(member.sessionId) : undefined;
  return {
    name: member.name,
    type: member.type,
    sessionId: member.sessionId ?? null,
    // The window's own name — what the picker showed when it was
    // attached — so "AI" can be told apart from "W" without guessing.
    sessionTitle: session?.title || null,
    sessionDir: session?.directory || null,
    model: runtime.hub.modelOf(member.name),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readBody(req: import("node:http").IncomingMessage): Promise<unknown>{
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // A body this large is not a chat message; refuse rather than buffer it.
    if (size > 1024 * 1024) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("invalid JSON body");
  }
}

function text(body: unknown, field: string): string {
  const value= isRecord(body) ? body[field] : undefined;
  if (typeof value !== "string" || value.trim() ==="") {
    throw new Error(`missing "${field}"`);
  }
  return value;
}

function images(body: unknown): NonNullable<GroupMessage["images"]> {
  const raw = isRecord(body) ? body.images : undefined;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 8) throw new Error("images must contain at most 8 images");
  let total = 0;
  return raw.map((item) => {
    if (!isRecord(item) || typeof item.name !== "string" ||
        typeof item.mimeType !== "string" || !/^image\/(png|jpeg|gif|webp)$/.test(item.mimeType) ||
        typeof item.data !== "string") throw new Error("invalid image attachment");
    const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(item.data);
    if (!match || match[1] !== item.mimeType) throw new Error("invalid image data");
    total += Buffer.byteLength(match[2]!, "base64");
    if (total > 10 * 1024 * 1024) throw new Error("images exceed 10 MiB");
    return { name: item.name.slice(0, 255), mimeType: item.mimeType, data: item.data };
  });
}

function isRecord(value: unknown): value is Record<string, unknown>{
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Route-level HTTP error with an explicit status (400/409/...). */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MEMBER_TYPES = new Set(["opencode", "codex", "dsh", "human"]);
const MAX_AGENT_SESSIONS = 4;

function opencodeHeaders(opencode: AppConfig["opencode"]): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const auth = basicAuthHeader(opencode.auth);
  if (auth) headers.authorization = auth;
  return headers;
}

/** Best-effort rollback of freshly created OpenCode sessions. */
async function rollbackAgentSessions(
  ids: readonly string[],
  opencode: AppConfig["opencode"],
  fetchFn: typeof fetch,
): Promise<void> {
  if (ids.length === 0) return;
  const baseUrl = opencode.baseUrl.replace(/\/+$/, "");
  const headers = opencodeHeaders(opencode);
  for (const id of [...ids].reverse()) {
    try {
      await fetchFn(`${baseUrl}/api/session/${id}`, {
        method: "DELETE",
        headers,
      });
    } catch {
      /* best effort */
    }
  }
}

/**
 * Create `count` dedicated OpenCode sessions for a new room, named
 * `agent-1`..`agent-N`. On any failure the created sessions are rolled back
 * so a failed room creation never leaves orphan sessions behind.
 */
async function createAgentMembers(
  count: number,
  takenNames: Set<string>,
  opencode: AppConfig["opencode"],
  fetchFn: typeof fetch,
): Promise<{ members: Member[]; ids: string[] }> {
  const members: Member[] = [];
  const ids: string[] = [];
  const baseUrl = opencode.baseUrl.replace(/\/+$/, "");
  const headers = opencodeHeaders(opencode);
  for (let i = 1; i <= count; i++) {
    const name = `agent-${i}`;
    if (takenNames.has(name)) {
      await rollbackAgentSessions(ids, opencode, fetchFn);
      throw new HttpError(400, `generated agent name collides with a member: ${name}`);
    }
    let sid: string;
    try {
      const res = await fetchFn(`${baseUrl}/api/session`, {
        method: "POST",
        headers,
        body: JSON.stringify({ location: { directory: process.cwd() } }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json().catch(() => null)) as {
        data?: { id?: string };
      } | null;
      sid = typeof body?.data?.id === "string" ? body.data.id : "";
      if (sid === "") throw new Error("missing data.id");
    } catch (error) {
      await rollbackAgentSessions(ids, opencode, fetchFn);
      throw new HttpError(
        502,
        `创建 Agent 会话失败（${name}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    ids.push(sid);
    if (opencode.model) {
      try {
        const res = await fetchFn(`${baseUrl}/api/session/${sid}/model`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: {
              id: opencode.model.modelID,
              providerID: opencode.model.providerID,
            },
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch (error) {
        await rollbackAgentSessions(ids, opencode, fetchFn);
        throw new HttpError(
          502,
          `Agent 会话钉模失败（${name}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    members.push({ name, type: "opencode", sessionId: sid });
  }
  return { members, ids };
}

/** Validate `POST /api/rooms` body into a room spec (throws HttpError 400). */
function parseRoomCreate(body: unknown): {
  id: string;
  name: string;
  members: Member[];
  agentSessions: number;
  maxTurns?: number;
  contextHistoryCount?: number;
} {
  if (!isRecord(body)) throw new HttpError(400, "body must be a JSON object");
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (id === "") throw new HttpError(400, 'missing "id"');
  if (!ROOM_ID_PATTERN.test(id)) {
    throw new HttpError(
      400,
      'invalid "id": use 1-64 characters of letters, digits, "_" or "-"',
    );
  }
  if (name === "") throw new HttpError(400, 'missing "name"');
  const rawMembers = body.members ?? [];
  if (!Array.isArray(rawMembers)) {
    throw new HttpError(400, '"members" must be an array');
  }
  const members: Member[] = [];
  const names = new Set<string>();
  const sessions = new Set<string>();
  for (const [index, raw] of rawMembers.entries()) {
    if (!isRecord(raw)) {
      throw new HttpError(400, `members[${index}] must be an object`);
    }
    const memberName = typeof raw.name === "string" ? raw.name.trim() : "";
    if (memberName === "") {
      throw new HttpError(400, `members[${index}].name must be non-empty`);
    }
    const type = typeof raw.type === "string" ? raw.type : "";
    if (!MEMBER_TYPES.has(type)) {
      throw new HttpError(
        400,
        `members[${index}].type is invalid: ${JSON.stringify(type)}`,
      );
    }
    if (names.has(memberName)) {
      throw new HttpError(400, `duplicate member name: ${memberName}`);
    }
    names.add(memberName);
    const member: Member = { name: memberName, type: type as Member["type"] };
    if (raw.sessionId !== undefined) {
      if (typeof raw.sessionId !== "string" || raw.sessionId.trim() === "") {
        throw new HttpError(
          400,
          `members[${index}].sessionId must be a non-empty string`,
        );
      }
      const sessionId = raw.sessionId.trim();
      if (sessions.has(sessionId)) {
        throw new HttpError(400, `duplicate sessionId: ${sessionId}`);
      }
      sessions.add(sessionId);
      member.sessionId = sessionId;
    }
    members.push(member);
  }
  const agentSessions = body.agentSessions ?? 0;
  if (
    typeof agentSessions !== "number" ||
    !Number.isInteger(agentSessions) ||
    agentSessions < 0 ||
    agentSessions > MAX_AGENT_SESSIONS
  ) {
    throw new HttpError(
      400,
      `"agentSessions" must be an integer between 0 and ${MAX_AGENT_SESSIONS}`,
    );
  }
  const out: {
    id: string;
    name: string;
    members: Member[];
    agentSessions: number;
    maxTurns?: number;
    contextHistoryCount?: number;
  } = { id, name, members, agentSessions };
  for (const field of ["maxTurns", "contextHistoryCount"] as const) {
    const value = body[field];
    if (value === undefined) continue;
    const min = field === "maxTurns" ? 1 : 0;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
      throw new HttpError(400, `"${field}" must be an integer >= ${min}`);
    }
    out[field] = value;
  }
  return out;
}

/** Validate `PUT /api/room/:id/memory` body (throws HttpError 400). */
function parseMemoryNotes(
  body: unknown,
  defaultFrom: string,
): Array<{ text: string; from: string }> {
  if (!isRecord(body) || !Array.isArray(body.notes)) {
    throw new HttpError(400, 'missing "notes" array');
  }
  return body.notes.map((item, index) => {
    if (
      !isRecord(item) ||
      typeof item.text !== "string" ||
      item.text.trim() === ""
    ) {
      throw new HttpError(
        400,
        `notes[${index}].text must be a non-empty string`,
      );
    }
    if (item.from !== undefined && typeof item.from !== "string") {
      throw new HttpError(400, `notes[${index}].from must be a string`);
    }
    const from =
      typeof item.from === "string" && item.from.trim() !== ""
        ? item.from.trim()
        : defaultFrom;
    return { text: item.text.trim(), from };
  });
}

/**
 * Start the HTTP + SSE front end.
 *
 * One poller drives every connected browser: it walks the rooms, compares
 * each against a per-room cursor and broadcasts only the delta. Cursors
 * start at "whatever exists right now", because the client fetches history
 * over REST anyway — broadcasting it again would duplicate every row (the
 * client alsode-dupes by message id, so the two paths cannot double-draw).
 */
export async function startWebServer(
  opts: WebServerOptions,
): Promise<WebServer>{
  const { env, port, host = "127.0.0.1", token, fetchFn = fetch } = opts;
  /**
   * Fail closed BEFORE binding:a wide host without a token would hand
   * the network the group's controls (send messages, read every
   * transcript). Loopback needs nothing — only the machine running the
   * process can reach it. `async` so the refusal arrives as a rejected
   * promise, the same shape as every other startup failure.
   */
  const secret = token !== undefined && token !== "" ? token : undefined;
  const loopback =
    host === "127.0.0.1" || host ==="localhost" || host === "::1";
  if (!loopback && secret === undefined) {
    throw new Error(
      `拒绝以 host=${host} 启动：非 loopback 需要 token（设置 GROUPCHAT_TOKEN），或改回 127.0.0.1`,
    );
  }

  /** Shared by every request: `/add 序号` and `/new 序号` index this. */
  const sessions: SessionCache = { list: [] };
  /**
   * id → the window's own name, for the member cards.
   *
   * Kept separate from `sessions.list`: that list's ORDER is what
   * `/add 序号` resolves against (the order the human last read it), so a
   * background refresh done purely for display must never re-sort it.
   * This map is only ever merged into.
   */
  const titles = new Map<string, SessionInfo>();
  /** When each title was last fetched — drives the TTL refresh. */
  const titlesFetchedAt = new Map<string, number>();
  let titledAt = 0;

  /**
   * Resolve members' session ids to their window titles.
   *
   * Kept separate from `sessions.list`: that list's ORDER is what
   * `/add 序号` resolves against (the order the human lastread it), so a
   * background refresh done purely for display must never re-sort it.
   *
   * A title is a display name, so it is refreshed rather than cached
   * forever: an entry older than TITLES_TTL_MS is re-fetched on the next
   * room view (a renamed window would otherwise stay wrong for the life
   * of the process). A failed lookup keeps the previous title — a stale
   * name beats a blank card — and the 10s throttle keeps per-request
   * refreshes from hammering upstream.
   */
  async function ensureTitles(ids: string[]): Promise<void> {
    const now = Date.now();
    const stale = ids.filter(
      (id) =>
        !titles.has(id) ||
        now - (titlesFetchedAt.get(id) ?? 0) > TITLES_TTL_MS,
    );
    if (stale.length === 0) return;
    if (now - titledAt < 10_000) return;
    titledAt = now;
    try {
      const list = await listOpenCodeSessions(
        roomView(asAppConfig(), env.runtimes[0]!.id),
        fetch,
      );
      for (const session of list) {
        titles.set(session.id, session);
        titlesFetchedAt.set(session.id, Date.now());
      }
    } catch {
      /* no title beats a stalled page; theold one stays */
    }
  }
  const clients = new Set<ServerResponse>();
  const cursors = new Map<
    string,
    { messages: number; notices: number; retracted: Set<string> }
  >();
  /** 每个房间的状态签名：只在成员状态真的变化时广播，不每 tick 刷屏。 */
  const statusSignatures = new Map<string, string>();
  let signature = "";

  const broadcast = (payload: ServerEvent): void => {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) res.write(line);
  };

  const room = (id: string): RoomRuntime | undefined =>
    env.runtimes.find((r) => r.id === id);

  /**
   * Build the command context for one room. `switchedTo` starts as the
   * room in the URL and only `/switch` / `/new` / a`/reload` that drops
   * it can move it — the response echoes it back so the browser knows
   * which room to displaynext.
   */
  const contextFor = (runtime: RoomRuntime): {
    ctx: CommandContext;
    switched: () => string;
  } => {
    let switchedTo = runtime.id;
    const ctx: CommandContext = {
      hub: runtime.hub,
      configPath: env.configPath,
      history: runtime.history,
      sessions,
      roomNav: createRoomNav(env, () => switchedTo, (id) => {
        switchedTo = id;
      }),
    };
    return { ctx, switched: () => switchedTo };
  };

  const tick = (): void => {
    // A room added sincethe last tick starts its cursor where it is now:
    // its history arrives over REST, notas a broadcast flood.
    for (const runtime of env.runtimes) {
      if (cursors.has(runtime.id)) continue;
      const initial = runtime.history.all();
      cursors.set(runtime.id, {
        messages: initial.length,
        notices: runtime.hub.noticeEnd,
        retracted: new Set(
          initial.filter((m) => m.retracted).map((m) => m.id),
        ),
      });
    }

    for (const runtime of env.runtimes) {
      const cursor = cursors.get(runtime.id)!;
      const messages = runtime.history.all();
      const notices = runtime.hub.noticesAfter(cursor.notices);
      const fresh = messages.slice(cursor.messages);
      cursor.messages = messages.length;
      cursor.notices = runtime.hub.noticeEnd;

      if (fresh.length > 0) {
        broadcast({type: "rows", roomId: runtime.id, rows: fresh });
      }
      if (notices.length >0) {
        broadcast({ type: "notice", roomId: runtime.id, notices });
      }
      for (const message of messages) {
        if (message.retracted && !cursor.retracted.has(message.id)) {
          cursor.retracted.add(message.id);
          broadcast({ type: "retract", roomId: runtime.id, id: message.id });
        }
      }

      const statuses = runtime.hub.memberStatuses();
      const statusSig = JSON.stringify(statuses);
      if (statusSignatures.get(runtime.id) !== statusSig) {
        statusSignatures.set(runtime.id, statusSig);
        broadcast({ type: "status", roomId: runtime.id, statuses });
      }
    }

    // Room set or roster changed (`/new`, `/add`, `/reload` from eitherUI).
    const next = env.runtimes
      .map((r) => {
        const members = r.hub.cfg.members
          .map((member) => {
            const model = r.hub.modelOf(member.name);
            return `${member.name}:${model?.providerID ?? ""}/${model?.modelID ?? ""}`;
          })
          .join(",");
        return `${r.id}:${r.name}:${members}:${r.hub.pendingQuestion ?? ""}`;
      })
      .join("|");
    if (next !== signature) {
      signature = next;
      broadcast({ type: "rooms", rooms: env.runtimes.map(roomInfo) });
    }
  };

  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();

  const server = createServer((req, res) => {
    void route(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, error instanceof HttpError ? error.status : 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      } else {
        res.end();
      }
    });
  });

  async function route(
    req: import("node:http").IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${host}`);
    const path = url.pathname;

    // Every /api route is behind the token when one is configured; the
    // SSE stream takes it as `?token=` because EventSource cannot set
    // headers. Static assets stay open — they carry no secrets, and a
    // LAN visitor without the token can still do nothing with them.
    if (secret !== undefined && path.startsWith("/api/")) {
      const bearer = req.headers.authorization;
      const given =
        bearer !== undefined && bearer.startsWith("Bearer ")
          ? bearer.slice("Bearer ".length)
          : url.searchParams.get("token");
      if (given !== secret) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
    }

    if (req.method === "GET" && path === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (req.method ==="GET" && path === "/api/state") {
      sendJson(res, 200, {
        rooms: env.runtimes.map(roomInfo),
        initialRoomId: env.initialRoomId,
      });
      return;
}

    if (req.method === "POST" && path === "/api/rooms") {
      const body = await readBody(req);
      const spec = parseRoomCreate(body);
      if (env.runtimes.some((runtime) => runtime.id === spec.id)) {
        sendJson(res, 409, { error: `room id already exists: ${spec.id}` });
        return;
      }
      const owners = new Map<string, string>();
      for (const runtime of env.runtimes) {
        for (const member of runtime.hub.cfg.members) {
          if (member.sessionId !== undefined) {
            owners.set(member.sessionId, runtime.id);
          }
        }
      }
      for (const member of spec.members) {
        if (member.sessionId !== undefined && owners.has(member.sessionId)) {
          sendJson(res, 409, {
            error: `session ${member.sessionId} already belongs to room ${owners.get(member.sessionId)}`,
          });
          return;
        }
      }
      const opencode = asAppConfig().opencode;
      const { members: generated, ids: createdIds } =
        spec.agentSessions > 0
          ? await createAgentMembers(
              spec.agentSessions,
              new Set(spec.members.map((m) => m.name)),
              opencode,
              fetchFn,
            )
          : { members: [] as Member[], ids: [] as string[] };
      const fullSpec = { ...spec, members: [...spec.members, ...generated] };
      let app: AppConfig;
      try {
        app = createRoomWithId(env.configPath, fullSpec);
        reconcile(env, app);
      } catch (error) {
        await rollbackAgentSessions(createdIds, opencode, fetchFn);
        if (error instanceof Error && error.message.includes("群聊 id 已存在")) {
          throw new HttpError(409, error.message);
        }
        throw error;
      }
      const runtime = env.runtimes.find((r) => r.id === spec.id)!;
      sendJson(res, 201, roomInfo(runtime));
      return;
    }

    const roomMatch = /^\/api\/room\/([^/]+)(?:\/(message|retract))?$/.exec(path);
    if (roomMatch) {
      const target = room(roomMatch[1]!);
      if (!target) {
        sendJson(res, 404, { error: `unknown room:${roomMatch[1]}` });
        return;
      }

            if (req.method === "GET" && !roomMatch[2]) {
        await ensureTitles(
          target.hub.cfg.members
            .map((m) => m.sessionId)
            .filter((id): id is string => typeof id === "string"),
        );
        sendJson(res, 200, {
          id: target.id,
          name: target.name,
          members: target.hub.cfg.members.map((m) =>
            memberInfo(m, target, titles),
          ),
          pendingQuestion: target.hub.pendingQuestion,
          memberStatuses: target.hub.memberStatuses(),
          budget: target.hub.budget.state(),
          messages: target.history.all(),
        });
        return;
      }

      if (req.method === "POST"&& roomMatch[2] === "message") {
        const body = await readBody(req);
        const line = isRecord(body) && Array.isArray(body.images) && typeof body.text === "string" ? body.text : text(body, "text");
        const attachments = images(body);
        const { ctx, switched } = contextFor(target);

        // Mirrorthe panel exactly: a slash command echoes, plain speech
        // goes to the huband shows up through the history poll.
        const result = handleCommand(line, ctx);
        const echo =
          result === null
            ? (ctx.hub.humanSay(line, undefined, "steer", attachments), null)
            : typeof result === "string"
              ? result
              : await result;

        sendJson(res, 200, { echo, roomId: switched() });
        return;
      }

      if (req.method === "POST" && roomMatch[2] === "retract") {
        const body = await readBody(req);
        const id = isRecord(body) && typeof body.id === "string" ? body.id : "";
        if (id === "") {
          sendJson(res, 400, { error: 'missing "id"' });
          return;
        }
        const ok = target.hub.retract(id);
        sendJson(
          res,
          ok ? 200 : 404,
          ok ? { ok: true } : { error: "message not found or not retractable" },
        );
        return;
      }
    }

    const memoryMatch = /^\/api\/room\/([^/]+)\/memory$/.exec(path);
    if (memoryMatch) {
      const target = room(memoryMatch[1]!);
      if (!target) {
        sendJson(res, 404, { error: `unknown room:${memoryMatch[1]}` });
        return;
      }
      const store = target.hub.memoryStore ?? new Memory(memoryFileFor(target.id));
      if (req.method === "GET") {
        sendJson(res, 200, store.all());
        return;
      }
      if (req.method === "PUT") {
        const body = await readBody(req);
        const human =
          target.hub.cfg.members.find((m) => m.type === "human")?.name ?? "you";
        sendJson(res, 200, store.replace(parseMemoryNotes(body, human)));
        return;
      }
      sendJson(res, 405, { error: `cannot ${req.method} ${path}` });
      return;
    }

    if (req.method === "GET" && path === "/api/sessions") {
      const list = await listOpenCodeSessions(
        roomView(asAppConfig(), env.runtimes[0]!.id),
        fetch,
      );
      sessions.list = list;
      for (const session of list) titles.set(session.id, session);
      sendJson(res, 200, list);
      return;
}

    // Model picker source.Proxied rather than exposed: the browser only
    // ever talks to us, so the OpenCode credential in `group.json` never
    // travels to the page.
    if (req.method === "GET" && path === "/api/models") {
      const { opencode }= asAppConfig();
      const upstream = `${opencode.baseUrl.replace(/\/+$/, "")}/api/model`;
      const headers: Record<string, string> = {};
      const auth = basicAuthHeader(opencode.auth);
      if (auth) headers.authorization = auth;

      try {
        const response = await fetch(upstream, { headers });
        if (!response.ok) throw new Error(`OpenCode HTTP ${response.status}`);
        const body = (await response.json()) as { data?: unknown };
        sendJson(res, 200, Array.isArray(body.data) ? body.data : []);
      } catch (error) {
        // A missing service must not take the page down — the composer
        // falls back to a free-text field when this list is empty.
        sendJson(res, 502, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (req.method === "GET") {
      await serveStatic(path, res);
      return;
    }

    sendJson(res, 405, { error: `cannot ${req.method} ${path}` });
  }

  /**
   * The shared service/command settings only ever live on a room's view,
   * so anyroom will do — `/api/sessions` needs `opencode.baseUrl` and the
   * Basic credential, nothing room-specific.
   */
  function asAppConfig(): AppConfig {
    const first = env.runtimes[0]!.hub.cfg;
    return {
      rooms: env.runtimes.map((r) => ({
        id: r.id,
        name: r.name,
        maxTurns: r.hub.budget.state().max,
        contextHistoryCount: r.hub.cfg.contextHistoryCount,
        members: r.hub.cfg.members,
      })),
      opencode: first.opencode,
      commands: first.commands,
    };
  }

  async function serveStatic(path: string, res: ServerResponse): Promise<void> {
    const rel = path === "/"? "index.html" : decodeURIComponent(path.slice(1));
    const resolved = normalize(join(PUBLIC_DIR, rel));
    // Path traversal guard: `normalize` collapses `..`, so anything that
    // still escapes the public directoryis an attack, not a request.
    if (!resolved.startsWith(PUBLIC_DIR.endsWith(sep) ? PUBLIC_DIR : PUBLIC_DIR + sep)) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }

try {
      const body = await readFile(resolved);
      res.writeHead(200, {
        "content-type": MIME[extname(resolved)] ?? "application/octet-stream",
        "content-length": body.length,
      });
      res.end(body);
    } catch {
      sendJson(res, 404, { error: `not found: ${rel}` });
    }
  }

  return new Promise<WebServer>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actual =
        typeof address === "object"&& address ? address.port : port;
      resolve({
        url: `http://${host}:${actual}`,
        close: () =>
          new Promise<void>((done) => {
            clearInterval(timer);
            for (const res of clients) res.end();
            clients.clear();
            server.close(() => done());
          }),
      });
    });
  });
}
