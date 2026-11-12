import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GroupAdapter } from "../src/adapters/adapter";
import type { SseEvent, SseFactory } from "../src/adapters/opencode";
import { adapterFor, type AdapterFactoryHooks } from "../src/factory";
import { History } from "../src/history";
import { Hub } from "../src/hub";
import { RoundBudget } from "../src/rounds";
import type { GroupConfig, Member } from "../src/types";

/**
 * C1 回归：多个 opencode 成员时，每个成员的适配器只覆盖自己。
 * 假 SSE 工厂记录每条连接；`/api/event` 的每个订阅者都会收到同一帧，
 * 因此测试把同一事件推给所有连接（复刻真机广播）。
 */
interface FakeConn {
  url: string;
  onEvent: (ev: SseEvent) => void;
  onError: () => void;
  closed: boolean;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-factory-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 20));

interface Env {
  hub: Hub;
  conns: FakeConn[];
  fetchCalls: string[];
  hooks: AdapterFactoryHooks;
}

function makeEnv(members: Member[], fetchFn?: typeof fetch): Env {
  const cfg: GroupConfig = {
    maxTurns: 5,
    contextHistoryCount: 10,
    members,
    opencode: { baseUrl: "http://127.0.0.1:4096" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
  const conns: FakeConn[] = [];
  const sse: SseFactory = (url, onEvent, onError) => {
    const conn: FakeConn = { url, onEvent, onError, closed: false };
    conns.push(conn);
    return {
      close: () => {
        conn.closed = true;
      },
    };
  };
  const fetchCalls: string[] = [];
  const realFetch = async (url: any, init?: any) => {
    fetchCalls.push(`${String(init?.method ?? "GET")} ${String(url)}`);
    if (fetchFn) return fetchFn(url, init);
    return new Response("{}", { status: 200 });
  };
  const hooks: AdapterFactoryHooks = {
    config: () => cfg,
    notice: () => {},
    fetchFn: realFetch as unknown as typeof fetch,
    sse,
  };
  const adapters: Record<string, GroupAdapter> = {};
  for (const member of cfg.members) {
    const adapter = adapterFor(member, hooks);
    if (adapter) adapters[member.name] = adapter;
  }
  const history = new History(join(dir, "history.jsonl"));
  const hub = new Hub(
    cfg,
    adapters,
    history,
    new RoundBudget(cfg.maxTurns),
    (member) => adapterFor(member, hooks),
  );
  return { hub, conns, fetchCalls, hooks };
}

const YOU: Member = { name: "you", type: "human" };

describe("adapterFor：每个 opencode 成员各自一个作用域正确的适配器", () => {
  it("两个预置 sessionId 的成员：同一回复事件 → 恰好 1 条历史、1 次计费、1 次投递", async () => {
    const a: Member = { name: "a", type: "opencode", sessionId: "s-a" };
    const b: Member = { name: "b", type: "opencode", sessionId: "s-b" };
    const { hub, conns, fetchCalls } = makeEnv([a, b, YOU]);
    await settle();

    // 一个 SSE 订阅者一条连接：两个 opencode 成员 = 两条连接
    expect(conns).toHaveLength(2);

    hub.humanSay("@all 开工"); // 开一轮（人工发言不计费）
    const history = new History(join(dir, "history.jsonl"));
    expect(history.all()).toHaveLength(1);
    await settle(); // 人工广播的投递先落地，再清点
    fetchCalls.length = 0; // 只统计接下来的投递

    // 真机：同一事件推给 /api/event 的每个订阅者
    const delta: SseEvent = {
      event: "message",
      data: {
        type: "session.text.delta",
        sessionID: "s-a",
        assistantMessageID: "m1",
        ordinal: 0,
        delta: "@b 收到请回复",
      },
    };
    const done: SseEvent = {
      event: "message",
      data: { type: "session.execution.succeeded", sessionID: "s-a" },
    };
    for (const conn of conns) {
      conn.onEvent(delta);
      conn.onEvent(done);
    }

    // 一次回复 = 恰好一条新历史、一次计费、一次投递（给被 @ 的 b）
    expect(history.all()).toHaveLength(2);
    expect(hub.budget.state().used).toBe(1);
    await settle(); // 投递是异步的（prepare → POST）
    const prompts = fetchCalls.filter((c) => c.includes("/prompt"));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("/session/s-b/prompt");
    await hub.stopAll();
  });

  it("缺 sessionId 时每个适配器只引导自己的成员：每成员至多创建一个会话", async () => {
    const a: Member = { name: "a", type: "opencode" };
    const b: Member = { name: "b", type: "opencode" };
    let seq = 0;
    const fetchFn = (async (url: any, init?: any) => {
      const u = String(url);
      const method = String(init?.method ?? "GET");
      if (method === "POST" && u.endsWith("/api/session")) {
        seq += 1;
        return new Response(JSON.stringify({ data: { id: `ses_${seq}` } }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const { conns, fetchCalls } = makeEnv([a, b, YOU], fetchFn);
    await settle();

    expect(conns).toHaveLength(2);
    const creates = fetchCalls.filter(
      (c) => c === "POST http://127.0.0.1:4096/api/session",
    );
    expect(creates).toHaveLength(2); // 每成员一次，不是四次
    expect(a.sessionId).toBeDefined();
    expect(b.sessionId).toBeDefined();
    expect(a.sessionId).not.toBe(b.sessionId);
    await settle();
  });
});
