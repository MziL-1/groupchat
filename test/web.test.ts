import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from"node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { roomConfigView } from"../src/config";
import { historyFileFor, History } from "../src/history";
import { Hub } from "../src/hub";
import { Memory, memoryFileFor } from "../src/memory";
import { RoundBudget } from "../src/rounds";
import type { PanelEnv, RoomRuntime } from "../src/rooms";
import {
  DEFAULT_ROOM_ID,
  DEFAULT_ROOM_NAME,
  type GroupConfig,
  type Member,
} from"../src/types";
import { startWebServer, type WebServer } from "../src/web/server";

const YOU: Member = { name: "you", type: "human" };

let dir: string;
let configPath: string;
let env: PanelEnv;
let server: WebServer;
let base: string;

function shared(): GroupConfig {
  return {
    maxTurns: 5,
    contextHistoryCount: 10,
    members: [YOU],
    // Discard port: `listOpenCodeSessions` refuses instantly instead of
    // hanging a test on a real service.
    opencode: { baseUrl: "http://127.0.0.1:9" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
}

function runtimeFor(id: string, name: string): RoomRuntime {
  const history = new History(join(dir, historyFileFor(id)));
  return {
    id,
    name,
    history,
    hub: new Hub(
      shared(),
      {},
      history,
      new RoundBudget(5),
      undefined,
      new Memory(join(dir, memoryFileFor(id))),
    ),
  };
}

/** Collect SSE frames for `ms`, resolving when the window closes. */
function collect(url: string, ms: number): Promise<unknown[]> {
  return (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const events: unknown[] = [];
    try {
      const res = await fetch(url, {
        headers: { accept: "text/event-stream" },
        signal: controller.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end= buffer.indexOf("\n\n");
        while (end !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          end = buffer.indexOf("\n\n");
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6))
            .join("\n");
          if (data !== "") {
            try {
              events.push(JSON.parse(data));
            } catch {
              /* comment frame */
            }
          }
        }
      }
    } catch {
      /* aborted */
    }
    clearTimeout(timer);
    return events;
  })();
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-web-"));
  configPath = join(dir, "group.json");
  writeFileSync(configPath, JSON.stringify(shared()), "utf8");

  env = {
    runtimes: [runtimeFor(DEFAULT_ROOM_ID, DEFAULT_ROOM_NAME)],
    initialRoomId: DEFAULT_ROOM_ID,
    configPath,
    createRuntime: (room) => ({
      id: room.id,
      name: room.name,
      history: new History(join(dir, historyFileFor(room.id))),
      hub: new Hub(
        roomConfigView(room, shared()),
        {},
        new History(join(dir, historyFileFor(room.id))),
        new RoundBudget(room.maxTurns),
        undefined,
        new Memory(join(dir, memoryFileFor(room.id))),
      ),
    }),
publishConfig: () => {},
    stopAll: () => {},
  };

server = await startWebServer({ env, port: 0 });
  base = server.url;
});

afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function post(path: string, body: unknown) {
  const res = await fetch(base+ path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("web server", () => {
  it("serves the shell page", async () => {
    const res = await fetch(base + "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain('<div id="root">');
  });

  it("serves stylesheets with a css content type", async () => {
    const res = await fetch(base + "/style.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
  });

  it("refuses to serve outside the public directory", async () => {
    const res = await fetch(base + "/..%2f..%2fpackage.json");
    expect([403, 404]).toContain(res.status);
  });

it("404s an unknown room", async () => {
    const res= await fetch(base + "/api/room/nope");
    expect(res.status).toBe(404);
  });

  it("reports the room list", async () => {
const body = (await (await fetch(base + "/api/state")).json()) as any;
    expect(body.rooms).toHaveLength(1);
    expect(body.rooms[0]).toMatchObject({ id: DEFAULT_ROOM_ID });
    expect(body.initialRoomId).toBe(DEFAULT_ROOM_ID);
  });

  it("POST /api/rooms creates a room with explicit id, persists it and rejects conflicts", async () => {
    const created = await post("/api/rooms", {
      id: "proj-1",
      name: "缺陷分诊群",
      members: [
        { name: "you", type: "human" },
        { name: "agent", type: "opencode", sessionId: "ses_a" },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.json).toEqual({
      id: "proj-1",
      name: "缺陷分诊群",
      members: 2,
      messages: 0,
    });
    const saved = JSON.parse(readFileSync(configPath, "utf8")) as any;
    expect(saved.rooms.some((r: any) => r.id === "proj-1")).toBe(true);
    expect(env.runtimes.some((r) => r.id === "proj-1")).toBe(true);
    const state = (await (await fetch(base + "/api/state")).json()) as any;
    expect(state.rooms.some((r: any) => r.id === "proj-1")).toBe(true);

    // Duplicate room id → 409.
    const dup = await post("/api/rooms", {
      id: "proj-1",
      name: "另一个",
      members: [],
    });
    expect(dup.status).toBe(409);
    // Session already owned by another room → 409.
    const clash = await post("/api/rooms", {
      id: "proj-2",
      name: "另一个",
      members: [{ name: "agent2", type: "opencode", sessionId: "ses_a" }],
    });
    expect(clash.status).toBe(409);
    // Bad id / empty name / bad member type / colon in id → 400.
    expect((await post("/api/rooms", { id: "bad id!", name: "x", members: [] })).status).toBe(400);
    expect((await post("/api/rooms", { id: "proj-3", name: "", members: [] })).status).toBe(400);
    expect(
      (
        await post("/api/rooms", {
          id: "proj-3",
          name: "x",
          members: [{ name: "a", type: "robot" }],
        })
      ).status,
    ).toBe(400);
    expect((await post("/api/rooms", { id: "proj:3", name: "x", members: [] })).status).toBe(400);
  });

  /** Fake OpenCode session API for `agentSessions` tests. */
  function fakeOpenCodeFetch(opts?: { failAt?: number; calls?: string[] }): typeof fetch {
    let created = 0;
    return (async (input: any, init?: any) => {
      const url = String(input);
      const method = String((init as RequestInit)?.method ?? "GET");
      opts?.calls?.push(`${method} ${url}`);
      if (url.endsWith("/api/session") && method === "POST") {
        created += 1;
        if (opts?.failAt === created) {
          return new Response("boom", { status: 500 });
        }
        return new Response(
          JSON.stringify({ data: { id: `ses_new_${created}` } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (/\/api\/session\/[^/]+\/model$/.test(url) && method === "POST") {
        return new Response("{}", { status: 200 });
      }
      if (/\/api\/session\/[^/]+$/.test(url) && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
  }

  async function restartWithOpenCode(fetchFn: typeof fetch): Promise<void> {
    await server.close();
    server = await startWebServer({ env, port: 0, fetchFn });
    base = server.url;
  }

  it("POST /api/rooms agentSessions creates dedicated agent sessions and pins the model", async () => {
    const calls: string[] = [];
    env.runtimes[0]!.hub.cfg.opencode.model = {
      providerID: "test-provider",
      modelID: "test-model",
    };
    await restartWithOpenCode(fakeOpenCodeFetch({ calls }));

    const created = await post("/api/rooms", {
      id: "proj-7",
      name: "项目建档房间",
      members: [{ name: "you", type: "human" }],
      agentSessions: 2,
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({
      id: "proj-7",
      members: 3,
      messages: 0,
    });

    const detail = (await (
      await fetch(`${base}/api/room/proj-7`)
    ).json()) as any;
    expect(detail.members.map((m: any) => m.name)).toEqual([
      "you",
      "agent-1",
      "agent-2",
    ]);
    expect(detail.members[1].sessionId).toBe("ses_new_1");
    expect(detail.members[2].sessionId).toBe("ses_new_2");
    expect(calls.filter((c) => c === "POST http://127.0.0.1:9/api/session")).toHaveLength(2);
    expect(calls).toContain("POST http://127.0.0.1:9/api/session/ses_new_1/model");
    expect(calls).toContain("POST http://127.0.0.1:9/api/session/ses_new_2/model");
  });

  it("POST /api/rooms validates agentSessions and checks id conflict before creating sessions", async () => {
    const calls: string[] = [];
    await restartWithOpenCode(fakeOpenCodeFetch({ calls }));
    for (const bad of [-1, 5, 1.5, "2"]) {
      const res = await post("/api/rooms", {
        id: "proj-8",
        name: "x",
        members: [],
        agentSessions: bad,
      });
      expect(res.status).toBe(400);
    }
    const conflict = await post("/api/rooms", {
      id: DEFAULT_ROOM_ID,
      name: "x",
      members: [],
      agentSessions: 2,
    });
    expect(conflict.status).toBe(409);
    expect(calls).toHaveLength(0); // no orphan sessions
  });

  it("POST /api/rooms rolls back sessions on name collision or OpenCode failure", async () => {
    const calls: string[] = [];
    await restartWithOpenCode(fakeOpenCodeFetch({ calls }));

    const collision = await post("/api/rooms", {
      id: "proj-9",
      name: "x",
      members: [{ name: "agent-2", type: "human" }],
      agentSessions: 2,
    });
    expect(collision.status).toBe(400);
    expect(calls).toContain("DELETE http://127.0.0.1:9/api/session/ses_new_1");
    expect(env.runtimes.some((r) => r.id === "proj-9")).toBe(false);

    const failCalls: string[] = [];
    await restartWithOpenCode(fakeOpenCodeFetch({ failAt: 2, calls: failCalls }));
    const failed = await post("/api/rooms", {
      id: "proj-10",
      name: "x",
      members: [],
      agentSessions: 2,
    });
    expect(failed.status).toBe(502);
    expect(failCalls).toContain("DELETE http://127.0.0.1:9/api/session/ses_new_1");
    expect(env.runtimes.some((r) => r.id === "proj-10")).toBe(false);
    const saved = JSON.parse(readFileSync(configPath, "utf8")) as any;
    expect(saved.rooms?.some((r: any) => r.id === "proj-10") ?? false).toBe(false);
  });

  it("GET/PUT /api/room/:id/memory projects and replaces the shared memory", async () => {
    const put = await fetch(base + `/api/room/${DEFAULT_ROOM_ID}/memory`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        notes: [
          { text: "模块：渲染在 src/render" },
          { text: "负责人：开发 A", from: "lead" },
        ],
      }),
    });
    expect(put.status).toBe(200);
    const stored = (await put.json()) as any;
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({
      text: "模块：渲染在 src/render",
      from: "you",
    });
    expect(stored[1]).toMatchObject({ text: "负责人：开发 A", from: "lead" });
    expect(typeof stored[0].id).toBe("string");
    expect(typeof stored[0].ts).toBe("number");

    const got = (await (
      await fetch(base + `/api/room/${DEFAULT_ROOM_ID}/memory`)
    ).json()) as any;
    expect(got).toEqual(stored);

    // Full replacement: a second PUT with one note leaves exactly one.
    const put2 = await fetch(base + `/api/room/${DEFAULT_ROOM_ID}/memory`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notes: [{ text: "只保留这一条" }] }),
    });
    expect(put2.status).toBe(200);
    const got2 = (await (
      await fetch(base + `/api/room/${DEFAULT_ROOM_ID}/memory`)
    ).json()) as any;
    expect(got2).toHaveLength(1);
    expect(got2[0].text).toBe("只保留这一条");

    // Blank note → 400; unknown room → 404.
    const bad = await fetch(base + `/api/room/${DEFAULT_ROOM_ID}/memory`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notes: [{ text: "   " }] }),
    });
    expect(bad.status).toBe(400);
    const missing = await fetch(base + "/api/room/nope/memory");
    expect(missing.status).toBe(404);
  });

  it("broadcasts a roster refresh when a member's model changes", async () => {
    const stream = collect(`${base}/api/events`, 500);
    await sleep(150);
    const member = { name: "agent", type: "opencode" as const };
    env.runtimes[0]!.hub.cfg.members.push(member);
    // Rebuild the hub with a model-capable fake adapter, as the actual
    // /model command does through Hub.setModel.
    const history = env.runtimes[0]!.history;
    const hub = new Hub(
      env.runtimes[0]!.hub.cfg,
      {
        agent: {
          start: async () => {},
          stop: async () => {},
          deliver: async () => {},
          onReply: () => {},
          setModel: () => {},
        },
      },
      history,
      new RoundBudget(5),
    );
    env.runtimes[0]!.hub.stopAll();
    env.runtimes[0]!.hub = hub;
    expect(hub.setModel("agent", {
      providerID: "test-provider",
      modelID: "test-model",
    })).toBe(true);

    const events = (await stream) as Array<{ type: string }>;
    expect(events.some((event) => event.type === "rooms")).toBe(true);

    const detail = (await (
      await fetch(`${base}/api/room/${DEFAULT_ROOM_ID}`)
    ).json()) as any;
    expect(detail.members.find((m: any) => m.name === "agent").model).toEqual({
      providerID: "test-provider",
      modelID: "test-model",
    });
  });

  it("serves a room's roster, budget and history", async () => {
    env.runtimes[0]!.history.append({
      id: "m1",
      ts: 1,
      from: "you",
      to: [],
      text: "hello",
      kind: "human",
      round: 1,
    });

    const body = (await (
      await fetch(`${base}/api/room/${DEFAULT_ROOM_ID}`)
    ).json()) as any;

    expect(body.name).toBe(DEFAULT_ROOM_NAME);
    expect(body.members).toEqual([
      {
        name: "you",
        type: "human",
        sessionId: null,
        sessionTitle: null,
        sessionDir: null,
        model: null,
      },
    ]);
    expect(body.budget).toMatchObject({ used: 0, max: 5 });
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].text).toBe("hello");
  });

  it("exposes only the current pending question, not an answered historical question", async () => {
    const hub = env.runtimes[0]!.hub;
    const member = { name: "agent", type: "opencode" as const };
    hub.cfg.members.push(member);
    const history = env.runtimes[0]!.history;
    const answeringHub = new Hub(
      hub.cfg,
      {
        agent: {
          start: async () => {},
          stop: async () => {},
          deliver: async () => {},
          onReply: () => {},
          answerQuestion: async () => true,
        },
      },
      history,
      new RoundBudget(5),
    );
    hub.stopAll();
    env.runtimes[0]!.hub = answeringHub;
    answeringHub.agentReply("agent", "❓ 提问：旧问题");
    answeringHub.humanSay("答案");
    await new Promise((resolve) => setImmediate(resolve));

    const body = (await (
      await fetch(`${base}/api/room/${DEFAULT_ROOM_ID}`)
    ).json()) as any;
    expect(body.messages.some((message: any) => message.text.includes("❓ 提问"))).toBe(true);
    expect(body.pendingQuestion).toBeNull();
  });

  it("resolves a member's session id to the window's original title", async () => {
    // Fake OpenCode service: the roster labels a card by the window's own
    // name, which only the `/api/session` listing knows.
    const upstream = createServer((req, res) => {
      if (req.url !== "/api/session") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "ses_art",
              title: "美术窗口",
              location: { directory: "D:/art" },
              time: { viewed: 1 },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const port = (upstream.address() as AddressInfo).port;

    try {
      const cfg = env.runtimes[0]!.hub.cfg;
      cfg.opencode.baseUrl = `http://127.0.0.1:${port}`;
      cfg.members.push({ name: "art", type: "opencode", sessionId: "ses_art" });

      const body = (await (
        await fetch(`${base}/api/room/${DEFAULT_ROOM_ID}`)
      ).json())as any;

      expect(body.members).toContainEqual(
        expect.objectContaining({
          name: "art",
          sessionId: "ses_art",
          sessionTitle: "美术窗口",
          sessionDir: "D:/art",
        }),
      );
    } finally {
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it("retracts a human message via POST /api/room/:id/retract", async () => {
    const hub = env.runtimes[0]!.hub;
    hub.humanSay("要撤回的消息");
    const id = env.runtimes[0]!.history.all().at(-1)!.id;

    const res = await post(`/api/room/${DEFAULT_ROOM_ID}/retract`, { id });
    expect(res.status).toBe(200);
    expect(env.runtimes[0]!.history.all().at(-1)!.retracted).toBe(true);

    const again = await post(`/api/room/${DEFAULT_ROOM_ID}/retract`, { id });
    expect(again.status).toBe(404);
  });

  it("pushes a status SSE event on change and exposes memberStatuses on room detail", async () => {
    const hub = env.runtimes[0]!.hub;
    hub.cfg.members.push({ name: "agent", type: "opencode" as const });

    const stream = collect(`${base}/api/events`, 700);
    await sleep(150);

    hub.humanSay("@agent 开工");

    const detail = (await (
      await fetch(`${base}/api/room/${DEFAULT_ROOM_ID}`)
    ).json()) as any;
    expect(detail.memberStatuses.agent).toMatchObject({
      kind: "awaiting_reply",
    });
    expect(detail.memberStatuses.you).toBeUndefined(); // humans have no status line

    const events = (await stream) as Array<{
      type: string;
      roomId: string;
      statuses?: Record<string, { kind: string; detail: string }>;
    }>;
    const statusEvents = events.filter((event) => event.type === "status");
    const statusEvent = statusEvents.at(-1);
    expect(statusEvent?.roomId).toBe(DEFAULT_ROOM_ID);
    expect(statusEvent?.statuses?.agent?.kind).toBe("awaiting_reply");
  });

  it("plain speech reaches the hub and comes back over SSE", async () => {
    const stream = collect(`${base}/api/events`, 700);
    await sleep(150);

    const res = await post(`/api/room/${DEFAULT_ROOM_ID}/message`, {
      text: "广播一条",
    });
    expect(res.status).toBe(200);
    expect(res.json.echo).toBeNull();

    const events = (await stream) as Array<{
      type: string;
      roomId: string;
      rows?: Array<{ text: string }>;
    }>;
const rows = events.find((e) => e.type === "rows");
    expect(rows?.roomId).toBe(DEFAULT_ROOM_ID);
    expect(rows?.rows?.some((r) => r.text === "广播一条")).toBe(true);
    // and it really landed in the JSONL, not just in memory
    expect(env.runtimes[0]!.history.all().map((m) => m.text)).toContain(
      "广播一条",
    );
  });

  it("accepts real image attachments and stores them in room history", async () => {
    const data = `data:image/png;base64,${Buffer.from("tiny-image").toString("base64")}`;
    const res = await post(`/api/room/${DEFAULT_ROOM_ID}/message`, {
      text: "检查这张图",
      images: [{ name: "sample.png", mimeType: "image/png", data }],
    });
    expect(res.status).toBe(200);
    expect(env.runtimes[0]!.history.all()[0]).toMatchObject({
      text: "检查这张图",
      images: [{ name: "sample.png", mimeType: "image/png", data }],
    });
  });

  it("rejects malformed image attachments", async () => {
    const res = await post(`/api/room/${DEFAULT_ROOM_ID}/message`, {
      text: "bad image",
      images: [{ name: "bad", mimeType: "image/png", data: "not-a-data-url" }],
    });
    expect(res.status).toBe(500);
    expect(env.runtimes[0]!.history.all()).toHaveLength(0);
  });

  it("a slash command echoes instead of speaking", async () => {
    const res = await post(`/api/room/${DEFAULT_ROOM_ID}/message`, {
      text: "/status",
    });
    expect(res.json.echo).toContain("轮次 0/5");
    expect(env.runtimes[0]!.history.all()).toHaveLength(0);
  });

  it("/new creates the room, switches the client and broadcasts rooms", async() => {
    const stream = collect(`${base}/api/events`, 700);
    await sleep(150);

    const res = await post(`/api/room/${DEFAULT_ROOM_ID}/message`, {
      text: "/new 美术",
    });

    expect(res.status).toBe(200);
    expect(res.json.echo).toContain("已创建群聊「美术」");
    // The response tells this client which room to display now.
    expect(res.json.roomId).not.toBe(DEFAULT_ROOM_ID);
    expect(env.runtimes).toHaveLength(2);

    const events = (await stream) as Array<{ type: string; rooms?: unknown[] }>;
    // 第一次 tick 必然先广播初始列表；要看的是最后一次—— 它必须包含
    // /new 刚建出来的那个群。
    const broadcasts = events.filter((e) => e.type === "rooms");
    expect(broadcasts.at(-1)?.rooms).toHaveLength(2);
  });
});

describe("token auth (wide binds)", () => {
  it("refuses to start on a non-loopback host without a token", async () => {
    await expect(
startWebServer({ env, port: 0, host: "0.0.0.0" }),
).rejects.toThrow(/token/);
  });

  it("guards /api by header or query token; static assets stay open", async () => {
const guarded = await startWebServer({ env, port: 0, token: "s3cret" });
    const wide= guarded.url;
    try {
      expect((await fetch(`${wide}/api/state`)).status).toBe(401);
      expect((await fetch(`${wide}/api/state?token=wrong`)).status).toBe(401);
      const byHeader = await fetch(`${wide}/api/state`, {
        headers: { authorization: "Bearer s3cret" },
      });
      expect(byHeader.status).toBe(200);
      expect((await fetch(`${wide}/api/state?token=s3cret`)).status).toBe(200);
      // The page carries no secrets: a LAN visitor without the token
      // can load it and still do nothing with it.
      expect((await fetch(`${wide}/`)).status).toBe(200);
    } finally {
      await guarded.close();
    }
});

  it("loopback without a token needs no check atall", async () => {
    expect((await fetch(`${base}/api/state`)).status).toBe(200);
  });
});
