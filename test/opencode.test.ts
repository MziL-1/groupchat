import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEDUP_CAP,
  OpenCodeAdapter,
  rememberBounded,
} from "../src/adapters/opencode";
import { History } from "../src/history";
import { Hub } from "../src/hub";
import { RoundBudget } from "../src/rounds";
import type { GroupConfig, Member, ModelRef } from "../src/types";

const A: Member = { name: "a", type: "opencode", sessionId: "s-a" };

type OnEvent = (ev: { event: string; data: any }) => void;

interface FakeConn {
  url: string;
  onEvent: OnEvent;
  onError: () => void;
  closed: boolean;
}

/**
 * 假 SSE 工厂：记录连接与推送历史，可模拟传输断开（fail）和
 * 重连后服务器重放缓存事件（replay）——重放走同一连接的回调，
 * 与 EventSource 自动重连后复用监听器一致。
 */
function createFakeSse() {
  const conns: FakeConn[] = [];
  const pushed: Array<{ event: string; data: any }> = [];
  const factory = (url: string, onEvent: OnEvent, onError: () => void) => {
    const conn: FakeConn = { url, onEvent, onError, closed: false };
    conns.push(conn);
    return {
      close: () => {
        conn.closed = true;
      },
    };
  };
  const live = (): FakeConn => {
    const conn = conns.find((c) => !c.closed);
    if (!conn) throw new Error("没有活跃的 sse 连接");
    return conn;
  };
  return {
    factory,
    conns,
    push(event: string, data: any): void {
      pushed.push({ event, data });
      live().onEvent({ event, data });
    },
    fail(): void {
      live().onError();
    },
    replay(): void {
      for (const ev of pushed) live().onEvent(ev);
    },
  };
}

interface SetupOpts {
  auth?: { username?: string; password?: string };
  /** URL → response body; default `{}` with 200 for every call. */
  respond?: (url: string, init: RequestInit) => Response;
  /** Reconnect backoff base (ms) — tests use a short one. */
  reconnectBaseMs?: number;
  /** 构造时钉上的模型（`opencode.model` 配置等价物）。 */
  model?: ModelRef;
  /** Stuck-watchdog silence threshold (ms). */
  stuckMs?: number;
}

function setup(members: Member[] = [A], opts: SetupOpts = {}) {
  const fake = createFakeSse();
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const notices: string[] = [];
  const replies: Array<[string, string]> = [];
  const fetchFn = (async (url: any, init?: any) => {
    const u = String(url);
    const i = (init ?? {}) as RequestInit;
    calls.push({ url: u, init: i });
    if (opts.respond) return opts.respond(u, i);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const adapter = new OpenCodeAdapter({
    baseUrl: "http://127.0.0.1:4096",
    members,
    fetchFn,
    sse: fake.factory,
    auth: opts.auth,
    reconnectBaseMs: opts.reconnectBaseMs,
    model: opts.model,
    stuckMs: opts.stuckMs,
    onNotice: (t) => notices.push(t),
  });
  adapter.onReply((name, text) => replies.push([name, text]));
  return { adapter, fake, calls, notices, replies };
}

/** Base64 of `user:pass` — expected value of a Basic authorization header. */
function basic(user: string, pass: string): string {
  return "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
}

describe("OpenCodeAdapter", () => {
  it("deliver 调用 POST /api/session/{sid}/prompt，body 含 groupchat 与 delivery", async () => {
    const { adapter, calls } = setup();

    await adapter.deliver(A, "群聊信封内容", "queue");

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "http://127.0.0.1:4096/api/session/s-a/prompt",
    );
    expect(calls[0].init.method).toBe("POST");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.text).toBe("群聊信封内容");
    expect(body.delivery).toBe("queue");
    expect(body.metadata.groupchat).toBe(true);
  });

  it("文字模型不接收图片 part，改为文字提示并告警", async () => {
    const model = { providerID: "cpa-gui", modelID: "hy4flash-free" };
    const { adapter, calls, notices } = setup([A], {
      model,
      respond: (url) => {
        if (url.endsWith("/api/model")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  providerID: model.providerID,
                  modelID: model.modelID,
                  capabilities: { input: ["text"] },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      },
    });

    await adapter.deliver(A, "群聊信封", "queue", null, [
      { name: "x.png", mimeType: "image/png", data: "data:image/png;base64,AA==" },
    ]);

    const prompt = calls.find((c) => c.url.endsWith("/prompt"))!;
    const body = JSON.parse(String(prompt.init.body));
    expect(body.parts).toBeUndefined();
    expect(body.text).toContain("不支持图片输入");
    expect(body.text).toContain("系统提示");
    expect(notices.some((t) => t.includes("不支持图片输入"))).toBe(true);
  });

  it("支持图片的模型照常收到 image part", async () => {
    const model = { providerID: "deepseek", modelID: "deepseek-flash" };
    const { adapter, calls } = setup([A], {
      model,
      respond: (url) => {
        if (url.endsWith("/api/model")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  providerID: model.providerID,
                  modelID: model.modelID,
                  capabilities: { input: ["text", "image"] },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      },
    });

    await adapter.deliver(A, "群聊信封", "queue", null, [
      { name: "x.png", mimeType: "image/png", data: "data:image/png;base64,AA==" },
    ]);

    const prompt = calls.find((c) => c.url.endsWith("/prompt"))!;
    const body = JSON.parse(String(prompt.init.body));
    expect(body.parts).toHaveLength(2);
    expect(body.parts[1]).toMatchObject({ type: "image", mime: "image/png" });
  });

  it("delta×3 + succeeded → onReply 恰好 1 次，文本为拼接；成功后清缓冲不双捕获", async () => {
    const { adapter, fake, replies } = setup();
    await adapter.start();

    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "你好",
    });
    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "，我是",
    });
    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "a",
    });
    expect(replies).toHaveLength(0);

    fake.push("session.execution.succeeded", {
      sessionId: "s-a",
      messageId: "m1",
    });
    expect(replies).toEqual([["a", "你好，我是a"]]);

    // succeeded 后缓冲已清空：重复的 succeeded 不会二次捕获
    fake.push("session.execution.succeeded", {
      sessionId: "s-a",
      messageId: "m1",
    });
    expect(replies).toHaveLength(1);

    // 新一轮执行只拼自己的增量，不带上一轮残留文本
    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m2",
      text: "第二轮",
    });
    fake.push("session.execution.succeeded", {
      sessionId: "s-a",
      messageId: "m2",
    });
    expect(replies).toEqual([
      ["a", "你好，我是a"],
      ["a", "第二轮"],
    ]);
  });

    it("step.ended 即冲刷——不等 execution.succeeded（长执行/被提问阻塞时它不来）", async () => {
    const { adapter, fake, replies } = setup();
    await adapter.start();

    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "阶段一产出",
    });
    expect(replies).toHaveLength(0);

    // 真机上 execution.succeeded 只在整个执行结束时来；工具密集的
    // 一轮可能几分钟，提问时更是永远不来。step.ended每步都发。
    fake.push("session.step.ended", {
      sessionId: "s-a",
      assistantMessageID: "m1",
      finish: "tool-calls",
    });
    expect(replies).toEqual([["a", "阶段一产出"]]);

    // 冲刷后缓冲已清空：随后的 succeeded 不会二次捕获
    fake.push("session.execution.succeeded", { sessionId: "s-a" });
    expect(replies).toHaveLength(1);
  });

  it("step.ended 空缓冲不发消息——纯工具步骤不产生空回复", async () => {
    const { adapter, fake, replies } = setup();
    await adapter.start();

    fake.push("session.step.ended", {
      sessionId: "s-a",
      assistantMessageID: "m1",
      finish: "tool-calls",
    });
    expect(replies).toHaveLength(0);
  });

  it("question 工具调用立即冲刷并渲染面板——阻塞前就把问题亮出来", async () => {
    const { adapter, fake, replies } = setup();
    await adapter.start();

    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "我先查了数据，两个问题如下：",
    });
    expect(replies).toHaveLength(0);

    fake.push("session.tool.called", {
sessionId: "s-a",
      assistantMessageID: "m1",
      id: "call_q1",
      input: {
        questions: [
          {
            header: "后期吃力",
            question: "后期吃力按哪档解？",
            options: [
              { label: "组合拳（推荐）", description: "降血量+章节成长" },
              { label: "只降血量", description: "改动一行" },
            ],
          },
        ],
      },
    });

    expect(replies).toHaveLength(1);
    const [name, text] = replies[0]!;
    expect(name).toBe("a");
    expect(text).toContain("我先查了数据");
    // 群里可直接答：必须点明 /answer @成员，否则用户又去翻 OpenCode 窗口。
    expect(text).toContain("❓ 提问");
    expect(text).toContain("/answer @a <你的答案>");
    expect(text).not.toContain("OpenCode 窗口作答");
    expect(text).toContain("后期吃力按哪档解？");
    expect(text).toContain("1. 组合拳（推荐）");
    expect(text).toContain("   降血量+章节成长");
    expect(text).toContain("2. 只降血量");

    // 阻塞期间的重复 tool.called（重放）不二次发送
    fake.push("session.tool.called", {
      sessionId: "s-a",
      assistantMessageID: "m1",
      id: "call_q1",
      input: { questions: [{ question: "后期吃力按哪档解？"}] },
    });
    expect(replies).toHaveLength(1);
  });

  it("form.created 记录问题表单，answerQuestion 把群里的答案回投到 reply 端点", async () => {
    const { adapter, fake, calls } = setup([A]);
    await adapter.start();

    fake.push("form.created", {
      form: {
        id: "frm_1",
        sessionID: "s-a",
        title: "Questions",
        metadata: { kind: "question" },
        fields: [
          {
            key: "q0",
            options: [
              { value: "红色", label: "红色" },
              { value: "蓝色", label: "蓝色" },
            ],
          },
        ],
      },
    });

    expect(await adapter.answerQuestion(A, "2")).toBe(true);
    const reply = calls.find((c) => c.url.includes("/form/frm_1/reply"));
    expect(reply).toBeDefined();
    expect(reply!.init.method).toBe("POST");
    expect(JSON.parse(String(reply!.init.body))).toEqual({ answer: { q0: "蓝色" } });

    // 已答过的表单不再重复提交。
    expect(await adapter.answerQuestion(A, "1")).toBe(false);
  });

  it("answerQuestion 在没有 form.created 时回退到 GET /form", async () => {
    const { adapter, calls } = setup([A], {
      respond: (url) =>
        url.endsWith("/form")
          ? (new Response(
              JSON.stringify({
                data: [
                  {
                    id: "frm_2",
                    sessionID: "s-a",
                    metadata: { kind: "question" },
                    fields: [{ key: "q0", options: [{ value: "好", label: "好" }] }],
                  },
                ],
              }),
              { status: 200 },
            ))
          : new Response(null, { status: 204 }),
    });
    await adapter.start();

    expect(await adapter.answerQuestion(A, "好")).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/api/session/s-a/form"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/form/frm_2/reply"))).toBe(true);
  });

  it("form.replied（成员自己窗口里作答，真机扁平载荷）触发 onQuestionResolved", async () => {
    const { adapter, fake } = setup([A]);
    const resolved: string[] = [];
    adapter.onQuestionResolved((name) => resolved.push(name));
    await adapter.start();

    fake.push("form.created", {
      form: {
        id: "frm_9",
        sessionID: "s-a",
        metadata: { kind: "question" },
        fields: [{ key: "q0", options: [{ value: "红色", label: "红色" }] }],
      },
    });
    // 真机 v2：{id, sessionID, answer}，没有嵌套 form 对象
    fake.push("form.replied", {
      id: "frm_9",
      sessionID: "s-a",
      answer: { q0: "红色" },
    });
    expect(resolved).toEqual(["a"]);
  });

  it("没收到 form.created 也能凭 form.replied/cancelled 的 sessionID 清掉待答状态", async () => {
    const { adapter, fake } = setup([A]);
    const resolved: string[] = [];
    adapter.onQuestionResolved((name) => resolved.push(name));
    await adapter.start();

    // form.created 丢失（适配器重启过），只有 form.replied 的 sessionID
    fake.push("form.replied", { id: "frm_x", sessionID: "s-a", answer: {} });
    fake.push("form.cancelled", { id: "frm_y", sessionID: "s-a" });
    expect(resolved).toEqual(["a", "a"]);
  });

  it("回投时发现没有待答表单（已在窗口答过）也触发 onQuestionResolved", async () => {
    const { adapter } = setup([A], {
      respond: (url) =>
        url.endsWith("/form")
          ? new Response(JSON.stringify({ data: [] }), { status: 200 })
          : new Response(null, { status: 204 }),
    });
    const resolved: string[] = [];
    adapter.onQuestionResolved((name) => resolved.push(name));
    await adapter.start();

    expect(await adapter.answerQuestion(A, "蓝色")).toBe(false);
    expect(resolved).toEqual(["a"]);
  });

  it("非question 的工具调用不冲刷、不渲染", async () => {
    const { adapter, fake, replies } = setup();
    await adapter.start();

    fake.push("session.text.delta", {
sessionId: "s-a",
      messageId: "m1",
      text: "读文件中",
    });
    fake.push("session.tool.called", {
      sessionId: "s-a",
      assistantMessageID: "m1",
      id: "call_r1",
      input: { path: "D:/x.ts" },
    });
    expect(replies).toHaveLength(0);

    fake.push("session.step.ended", {
      sessionId: "s-a",
      assistantMessageID: "m1",
      finish: "tool-calls",
    });
    expect(replies).toEqual([["a", "读文件中"]]);
  });

  it("非名册会话的事件被忽略", async () => {
    const { adapter, fake, replies, notices } = setup();
    await adapter.start();

    fake.push("session.text.delta", {
      sessionId: "s-stranger",
      messageId: "mx",
      text: "局外人",
    });
    fake.push("session.execution.succeeded", {
      sessionId: "s-stranger",
      messageId: "mx",
    });

    expect(replies).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });

  it("断开重连后同一消息事件重放，不二次 onReply（Set<messageId> 幂等）", async () => {
    const { adapter, fake, replies, notices } = setup();
    await adapter.start();

    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "只说一次",
    });
    fake.push("session.execution.succeeded", {
      sessionId: "s-a",
      messageId: "m1",
    });
    expect(replies).toEqual([["a", "只说一次"]]);

    fake.fail(); // 传输断开 → 连接异常通知
    expect(notices).toHaveLength(1);

    fake.replay(); // 重连后服务器重放全部缓存事件
    expect(replies).toEqual([["a", "只说一次"]]);
  });

  it("断连时在途消息从头重放：onReply 恰好 1 次且文本不翻倍", async () => {
    const { adapter, fake, replies, notices } = setup();
    await adapter.start();

    // 在途：deltas 已到、succeeded 未到，连接断开
    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "hi",
    });
    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: " there",
    });
    fake.fail(); // onError → 断连窗口内丢弃未完成的累积缓冲
    expect(notices).toHaveLength(1);

    // 工厂重连后把同一条消息的事件从头重放
    fake.replay();
    fake.push("session.execution.succeeded", {
      sessionId: "s-a",
      messageId: "m1",
    });

    expect(replies).toEqual([["a", "hi there"]]); // 不是 "hi therehi there"
  });

  it("stop() 关闭 sse 连接", async () => {
    const { adapter, fake } = setup();
    await adapter.start();

    expect(fake.conns).toHaveLength(1);
    expect(fake.conns[0].url).toBe("http://127.0.0.1:4096/api/event");
    expect(fake.conns[0].closed).toBe(false);

    await adapter.stop();
    expect(fake.conns[0].closed).toBe(true);
  });

  it("SSE 断开 → 重连打开第二个流，回复继续流动", async () => {
    const { adapter, fake, replies } = setup([A], { reconnectBaseMs: 5 });
    await adapter.start();
    expect(fake.conns).toHaveLength(1);

    fake.fail(); // 一次断连（之后没有 stop）
    await vi.waitFor(() => expect(fake.conns.length).toBe(2));

    // 新连接上的事件照常路由 → 回复恢复
    const conn = fake.conns[fake.conns.length - 1]!;
    conn.onEvent({
      event: "session.text.delta",
      data: { sessionId: "s-a", messageId: "m9", text: "重连之后" },
    });
    conn.onEvent({
      event: "session.execution.succeeded",
      data: { sessionId: "s-a", messageId: "m9" },
    });
    expect(replies).toEqual([["a", "重连之后"]]);
    await adapter.stop();
  });

  it("stop() 之后不再重连（迟到的 onError 也不重开流）", async () => {
    const { adapter, fake } = setup([A], { reconnectBaseMs: 5 });
    await adapter.start();
    fake.fail();
    await vi.waitFor(() => expect(fake.conns.length).toBe(2)); // 重连成功

    await adapter.stop();
    expect(fake.conns[1]!.closed).toBe(true);

    fake.conns[1]!.onError(); // 迟到的错误回调
    fake.conns[0]!.onError();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fake.conns).toHaveLength(2); // 没有第三个连接
  });

  it("一个断连窗口只发一次重连通知；重连收到帧后的下一次断连再发一次", async () => {
    const { adapter, fake, notices } = setup([A], { reconnectBaseMs: 5 });
    await adapter.start();

    fake.conns[0]!.onError();
    fake.conns[0]!.onError(); // 同一窗口的重复报错
    expect(notices).toHaveLength(1);

    await vi.waitFor(() => expect(fake.conns.length).toBe(2)); // 重连完成
    fake.conns[1]!.onEvent({
      // 收到帧 = 流是活的 → 断连窗口复位
      event: "session.text.delta",
      data: { sessionId: "s-a", messageId: "m1", text: "x" },
    });
    fake.conns[1]!.onError(); // 新窗口：再通知一次
    expect(notices).toHaveLength(2);
    await adapter.stop();
  });

  it("默认 sse 工厂（手写 fetch 流解析）解析 event/data 帧", async () => {
    const sseText = [
      ": ping",
      "event: session.text.delta",
      'data: {"sessionId":"s-a","messageId":"m1","text":"hi"}',
      "",
      "event: session.execution.succeeded",
      'data: {"sessionId":"s-a","messageId":"m1"}',
      "",
      "",
    ].join("\n");
    const fetchFn = (async () =>
      new Response(sseText, { status: 200 })) as unknown as typeof fetch;
    const replies: Array<[string, string]> = [];
    const adapter = new OpenCodeAdapter({
      baseUrl: "http://127.0.0.1:4096",
      members: [A],
      fetchFn,
      onNotice: () => {},
    });
    adapter.onReply((name, text) => replies.push([name, text]));

    await adapter.start();
    await vi.waitFor(() =>
      expect(replies).toEqual([["a", "hi"]]),
    );
    await adapter.stop();
  });
});

describe("OpenCodeAdapter 鉴权（服务需 Basic 认证）", () => {
  it("配置 auth 时 deliver 请求头携带 authorization（默认用户名 opencode）", async () => {
    const { adapter, calls } = setup([A], {
      auth: { password: "pw" },
    });

    await adapter.deliver(A, "信封", "queue");

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe(basic("opencode", "pw"));
  });

  it("配置 auth（含用户名）时 deliver 请求头为该用户名", async () => {
    const { adapter, calls } = setup([A], {
      auth: { username: "opencode", password: "s3cret" },
    });

    await adapter.deliver(A, "信封", "queue");

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe(basic("opencode", "s3cret"));
  });

  it("未配置 auth 时不发送 authorization 头", async () => {
    const { adapter, calls } = setup([A]);

    await adapter.deliver(A, "信封", "queue");

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it("auth 为空对象时视为未配置：不发送 authorization 头", async () => {
    const { adapter, calls } = setup([A], { auth: {} });

    await adapter.deliver(A, "信封", "queue");

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it("默认 sse 工厂的握手请求也携带 authorization 头", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: any, init?: any) => {
      calls.push({ url: String(url), init: (init ?? {}) as RequestInit });
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = new OpenCodeAdapter({
      baseUrl: "http://127.0.0.1:4096",
      members: [A],
      fetchFn,
      auth: { password: "pw" },
      onNotice: () => {},
    });

    await adapter.start();

    expect(calls[0].url).toBe("http://127.0.0.1:4096/api/event");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe(basic("opencode", "pw"));
    await adapter.stop();
  });
});

describe("OpenCodeAdapter 真机帧嵌套结构（type 在根级，字段嵌在 data 里）", () => {
  /**
   * 逐字复刻 2026-11-11 本机 /api/event 抓包形态：根级有 id/created/type/
   * location/durable，而 sessionID、assistantMessageID、delta、text、
   * inboxID、item 全部嵌在内层 `data` 对象里。读根级字段会得到
   * undefined → 整帧被静默丢弃（真机冒烟发现的回归）。
   */
  function frame(type: string, inner: Record<string, unknown>) {
    return {
      id: "evt_real1",
      created: 1794372572604,
      type,
      location: { directory: "E:\\GroupChat" },
      data: inner,
      durable: { aggregateID: inner.sessionID, seq: 63, version: 1 },
    };
  }

  it("嵌套 delta/ended/succeeded → onReply 恰好一次（真机 PING3 抓包形态）", async () => {
    const { adapter, fake, replies } = setup();
    await adapter.start();

    fake.push(
      "message",
      frame("session.text.delta", {
        sessionID: "s-a",
        assistantMessageID: "msg_1",
        ordinal: 0,
        delta: "PING3",
      }),
    );
    fake.push(
      "message",
      frame("session.text.ended", {
        sessionID: "s-a",
        assistantMessageID: "msg_1",
        ordinal: 0,
        text: "PING3",
      }),
    );
    fake.push(
      "message",
      frame("session.execution.succeeded", { sessionID: "s-a" }),
    );

    expect(replies).toEqual([["a", "PING3"]]);
    await adapter.stop();
  });

  it("嵌套 inbox.enqueued：人类直发 → onHuman；带 groupchat 标记 → 过滤", async () => {
    const { adapter, fake } = setup();
    const humans: Array<[string, string]> = [];
    adapter.onHuman((member, text) => humans.push([member, text]));
    await adapter.start();

    fake.push(
      "message",
      frame("session.inbox.enqueued", {
        inboxID: "msg_h1",
        sessionID: "s-a",
        item: { type: "user", payload: { text: "人类在窗口里插话" } },
      }),
    );
    expect(humans).toEqual([["a", "人类在窗口里插话"]]);

    fake.push(
      "message",
      frame("session.inbox.enqueued", {
        inboxID: "msg_h2",
        sessionID: "s-a",
        item: {
          type: "user",
          payload: { text: "[GroupChat] from=you to=a …", metadata: { groupchat: true } },
        },
      }),
    );
    expect(humans).toHaveLength(1);
    await adapter.stop();
  });

  it("默认 sse 工厂解析真机原始 data: 行（字段嵌套）也能进群", async () => {
    // 真机抓包原文（id/durable 省略，嵌套结构不变）
    const sseText = [
      'data: {"id":"evt_1","created":1794372572604,"type":"session.text.delta","location":{"directory":"E:\\\\GroupChat"},"data":{"sessionID":"s-a","assistantMessageID":"m1","ordinal":0,"delta":"hi"}}',
      "",
      'data: {"id":"evt_2","created":1794372572604,"type":"session.text.ended","location":{"directory":"E:\\\\GroupChat"},"data":{"sessionID":"s-a","assistantMessageID":"m1","ordinal":0,"text":"hi"}}',
      "",
      'data: {"id":"evt_3","created":1794372572758,"type":"session.execution.succeeded","data":{"sessionID":"s-a"}}',
      "",
      "",
    ].join("\n");
    const fetchFn = (async () =>
      new Response(sseText, { status: 200 })) as unknown as typeof fetch;
    const replies: Array<[string, string]> = [];
    const adapter = new OpenCodeAdapter({
      baseUrl: "http://127.0.0.1:4096",
      members: [A],
      fetchFn,
      onNotice: () => {},
    });
    adapter.onReply((name, text) => replies.push([name, text]));

    await adapter.start();
    await vi.waitFor(() => expect(replies).toEqual([["a", "hi"]]));
    await adapter.stop();
  });
});

describe("OpenCodeAdapter 真机事件流（无 event 行，类型在 data.type 里）", () => {
  /** 载荷（dispatchFrame 输出 event="message"，类型在载荷里）。 */
  /** 真机载荷（dispatchFrame 输出 event="message"，类型在载荷里）。 */
  const delta = (text: string, ordinal = 0) => ({
    type: "session.text.delta",
    sessionID: "s-a",
    assistantMessageID: "m1",
    ordinal,
    delta: text,
  });
  const ended = (text: string, ordinal = 0) => ({
    type: "session.text.ended",
    sessionID: "s-a",
    assistantMessageID: "m1",
    ordinal,
    text,
  });
  const succeeded = { type: "session.execution.succeeded", sessionID: "s-a" };

  it("data.type 路由：delta 累积 → text.ended 整段覆盖 → succeeded 恰好一次 onReply", async () => {
    const { adapter, fake, replies } = setup();
    await adapter.start();

    fake.push("message", delta("PONG"));
    fake.push("message", ended("PONG"));
    fake.push("message", succeeded);

    expect(replies).toEqual([["a", "PONG"]]);

    // 重连重放同一批帧：不二次 onReply
    fake.push("message", delta("PONG"));
    fake.push("message", ended("PONG"));
    fake.push("message", succeeded);
    expect(replies).toEqual([["a", "PONG"]]);
    await adapter.stop();
  });

  it("多个文本分片（ordinal 0/1）按序拼成一条回复", async () => {
    const { adapter, fake, replies } = setup();
    await adapter.start();

    fake.push("message", delta("第一段，", 0));
    fake.push("message", ended("第一段，", 0));
    fake.push("message", delta("第二段", 1));
    fake.push("message", ended("第二段", 1));
    fake.push("message", succeeded);

    expect(replies).toEqual([["a", "第一段，第二段"]]);
    await adapter.stop();
  });

  it("execution.failed 丢弃在途缓冲：旧文本不流入下一轮", async () => {
    const { adapter, fake, replies, notices } = setup();
    await adapter.start();

    fake.push("message", delta("失败前的半截话"));
    fake.push("message", {
      type: "session.execution.failed",
      sessionID: "s-a",
    });
    expect(replies).toHaveLength(0);

    fake.push("message", {
      type: "session.text.delta",
      sessionID: "s-a",
      assistantMessageID: "m2",
      ordinal: 0,
      delta: "新回合",
    });
    fake.push("message", succeeded);
    expect(replies).toEqual([["a", "新回合"]]);
    expect(notices).toHaveLength(0); // failed 本身不打扰，只丢缓冲
    await adapter.stop();
  });

  it("成员窗口里人类直发（无 metadata.groupchat）→ onHuman；hub 注入的信封被过滤", async () => {
    const { adapter, fake } = setup();
    const humans: Array<[string, string]> = [];
    adapter.onHuman((member, text) => humans.push([member, text]));
    await adapter.start();

    const inbox = (inboxID: string, payload: Record<string, unknown>) => ({
      type: "session.inbox.enqueued",
      sessionID: "s-a",
      inboxID,
      item: { type: "user", payload },
    });

    fake.push(
      "message",
      inbox("in1", { text: "人类在窗口里插话" }),
    );
    expect(humans).toEqual([["a", "人类在窗口里插话"]]);

    // 重放同一 inbox 消息：幂等
    fake.push(
      "message",
      inbox("in1", { text: "人类在窗口里插话" }),
    );
    expect(humans).toHaveLength(1);

    // hub 注入的信封：metadata.groupchat 标记 → 不算人类发言
    fake.push(
      "message",
      inbox("in2", {
        text: "[GroupChat] from=you to=a …",
        metadata: { groupchat: true },
      }),
    );
    expect(humans).toHaveLength(1);

    // 非名册会话的插话不进群
    fake.push("message", {
      type: "session.inbox.enqueued",
      sessionID: "s-stranger",
      inboxID: "in3",
      item: { type: "user", payload: { text: "局外人" } },
    });
    expect(humans).toHaveLength(1);
    await adapter.stop();
  });

  it("默认 sse 工厂收到真机形态帧（只有 data: 行）也能进群", async () => {
    const sseText = [
      'data: {"type":"session.text.delta","sessionID":"s-a","assistantMessageID":"m1","ordinal":0,"delta":"hi"}',
      "",
      'data: {"type":"session.text.ended","sessionID":"s-a","assistantMessageID":"m1","ordinal":0,"text":"hi"}',
      "",
      'data: {"type":"session.execution.succeeded","sessionID":"s-a"}',
      "",
      "",
    ].join("\n");
    const fetchFn = (async () =>
      new Response(sseText, { status: 200 })) as unknown as typeof fetch;
    const replies: Array<[string, string]> = [];
    const adapter = new OpenCodeAdapter({
      baseUrl: "http://127.0.0.1:4096",
      members: [A],
      fetchFn,
      onNotice: () => {},
    });
    adapter.onReply((name, text) => replies.push([name, text]));

    await adapter.start();
    await vi.waitFor(() => expect(replies).toEqual([["a", "hi"]]));
    await adapter.stop();
  });
});

describe("OpenCodeAdapter 会话引导（hub 创建成员专用会话）", () => {
  const NEW_SID = "ses_created1";

  /** fetch: POST /api/session → 创建响应；其余 → 200 `{}`。 */
  function createRespond(
    status = 200,
  ): (url: string, init: RequestInit) => Response {
    return (url, init) => {
      if (
        url.endsWith("/api/session") &&
        String(init.method).toUpperCase() === "POST"
      ) {
        return status === 200
          ? new Response(JSON.stringify({ data: { id: NEW_SID } }), {
              status: 200,
            })
          : new Response("boom", { status });
      }
      return new Response("{}", { status: 200 });
    };
  }

  it("start() 为缺 sessionId 的 opencode 成员创建会话并写回，随后其事件进群", async () => {
    const noSession: Member = { name: "oc", type: "opencode" };
    const { adapter, fake, calls, replies } = setup([noSession], {
      respond: createRespond(),
    });

    await adapter.start();

    const create = calls.find((c) => c.url.endsWith("/api/session"));
    expect(create).toBeDefined();
    expect(create!.init.method).toBe("POST");
    const body = JSON.parse(String(create!.init.body));
    expect(typeof body.location.directory).toBe("string");
    expect(noSession.sessionId).toBe(NEW_SID);

    // 创建出的会话已在名册路由里：SSE 事件照常进群
    fake.push("session.text.delta", {
      sessionId: NEW_SID,
      messageId: "m1",
      text: "hi",
    });
    fake.push("session.execution.succeeded", {
      sessionId: NEW_SID,
      messageId: "m1",
    });
    expect(replies).toEqual([["oc", "hi"]]);
    await adapter.stop();
  });

  it("已有 sessionId 的成员不重复创建会话", async () => {
    const { adapter, calls } = setup([A], { respond: createRespond() });

    await adapter.start();

    expect(calls.some((c) => c.url.endsWith("/api/session"))).toBe(false);
    await adapter.stop();
  });

  it("deliver 遇到缺 sessionId 时惰性创建，随后注入到新会话", async () => {
    const noSession: Member = { name: "oc", type: "opencode" };
    const { adapter, calls } = setup([noSession], { respond: createRespond() });

    await adapter.deliver(noSession, "信封", "queue");

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("http://127.0.0.1:4096/api/session");
    expect(calls[1].url).toBe(
      `http://127.0.0.1:4096/api/session/${NEW_SID}/prompt`,
    );
    expect(noSession.sessionId).toBe(NEW_SID);
  });

  it("会话创建失败时 deliver 抛错（HTTP 状态可见）", async () => {
    const noSession: Member = { name: "oc", type: "opencode" };
    const { adapter } = setup([noSession], { respond: createRespond(500) });

    await expect(adapter.deliver(noSession, "信封", "queue")).rejects.toThrow(
      /会话创建失败: HTTP 500/,
    );
    expect(noSession.sessionId).toBeUndefined();
  });

  it("start() 创建会话失败只发通知不抛，SSE 连接照常建立", async () => {
    const noSession: Member = { name: "oc", type: "opencode" };
    const { adapter, fake, notices } = setup([noSession], {
      respond: createRespond(500),
    });

    await adapter.start();

    expect(notices.some((t) => t.includes("会话创建失败"))).toBe(true);
    expect(fake.conns).toHaveLength(1);
    expect(fake.conns[0].closed).toBe(false);
    await adapter.stop();
  });
});

describe("OpenCodeAdapter 会话模型固定（opencode.model 配置）", () => {
  const NEW_SID = "ses_pinned1";

  /** create → 200；POST /api/session/{sid}/model 按 pinStatus 应答；其余 200。 */
  function respond(pinStatus = 200) {
    const calls: string[] = [];
    const respondFn = (url: string, init: RequestInit): Response => {
      const method = String(init.method).toUpperCase();
      if (url.endsWith("/api/session") && method === "POST") {
        calls.push("create");
        return new Response(JSON.stringify({ data: { id: NEW_SID } }), {
          status: 200,
        });
      }
      if (url.endsWith(`/api/session/${NEW_SID}/model`) && method === "POST") {
        calls.push("pin");
        return new Response("", { status: pinStatus });
      }
      if (url.endsWith(`/api/session/${NEW_SID}/prompt`) && method === "POST") {
        calls.push("prompt");
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };
    return { respondFn, calls };
  }

  function adapterWith(
    respondFn: (url: string, init: RequestInit) => Response,
    model?: { providerID: string; modelID: string },
  ) {
    const member: Member = { name: "oc", type: "opencode" };
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: any, init?: any) => {
      const u = String(url);
      const i = (init ?? {}) as RequestInit;
      calls.push({ url: u, init: i });
      return respondFn(u, i);
    }) as unknown as typeof fetch;
    const adapter = new OpenCodeAdapter({
      baseUrl: "http://127.0.0.1:4096",
      members: [member],
      fetchFn,
      sse: createFakeSse().factory,
      model,
      onNotice: () => {},
    });
    return { adapter, member, calls };
  }

  it("配置 model 时：创建会话 → POST /model 固定模型 → 再注入 prompt", async () => {
    const { respondFn, calls: order } = respond();
    const { adapter, member, calls } = adapterWith(respondFn, {
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });

    await adapter.start();
    await adapter.deliver(member, "信封", "queue");

    expect(order).toEqual(["create", "pin", "prompt"]);
    expect(member.sessionId).toBe(NEW_SID);
    const pin = calls.find(
      (c) =>
        c.url.endsWith(`/api/session/${NEW_SID}/model`) &&
        c.init.method === "POST",
    );
    expect(pin).toBeDefined();
    // 线上服务要求 {model:{id, providerID}} 双键，缺 providerID → 400
    expect(JSON.parse(String(pin!.init.body))).toEqual({
      model: { id: "deepseek-flash", providerID: "deepseek" },
    });
  });

  it("未配置 model 时：不发 /model 固定请求（现有会话模型不被动）", async () => {
    const { respondFn, calls: order } = respond();
    const { adapter, member } = adapterWith(respondFn);

    await adapter.start();
    await adapter.deliver(member, "信封", "queue");

    expect(order).toEqual(["create", "prompt"]); // 无 pin
  });

  it("模型固定失败 → deliver 抛错；sid 已写回，下次投递重试固定", async () => {
    const failing = respond(500);
    const { adapter, member } = adapterWith(failing.respondFn, {
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });

    await expect(
      adapter.deliver(member, "信封", "queue"),
    ).rejects.toThrow(/模型设置失败: HTTP 500/);
    expect(member.sessionId).toBe(NEW_SID); // 会话不重复创建

    // 服务恢复：同一会话上重试固定成功后 prompt 才发出
    const ok = respond(200);
    const retry = adapterWith(ok.respondFn, {
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });
    retry.member.sessionId = NEW_SID; // 模拟沿用写回的会话
    await retry.adapter.deliver(retry.member, "信封", "queue");
    expect(ok.calls).toEqual(["pin", "prompt"]);
  });
});

describe("OpenCodeAdapter 运行时切模型（setModel）", () => {
  const SID = "ses_switch1";
  const MODEL_A: ModelRef = { providerID: "deepseek", modelID: "deepseek-flash" };
  const MODEL_B: ModelRef = {
    providerID: "anthropic",
    modelID: "claude-sonnet-4",
  };

  /**
   * fetch 应答：`POST /api/session` 创建固定会话；`POST .../model`
   * 按 `pinStatuses` 依次取状态码（耗尽后一律 200）——用于模拟
   * 首钉失败后恢复；prompt 其余调用一律 200。
   */
  function respond(pinStatuses: number[] = []) {
    let pinCount = 0;
    return (url: string, init: RequestInit): Response => {
      const method = String(init.method).toUpperCase();
      if (url.endsWith("/api/session") && method === "POST") {
        return new Response(JSON.stringify({ data: { id: SID } }), {
          status: 200,
        });
      }
      if (url.endsWith("/model") && method === "POST") {
        return new Response("", { status: pinStatuses[pinCount++] ?? 200 });
      }
      return new Response("{}", { status: 200 });
    };
  }

  /** 从调用记录里筛出 `POST .../model` 钉模请求。 */
  function pins(calls: Array<{ url: string; init: RequestInit }>) {
    return calls.filter(
      (c) =>
        c.url.endsWith("/model") &&
        String(c.init.method).toUpperCase() === "POST",
    );
  }

  /** 钉模请求体解析后的 `model` 键（线上服务要求 id+providerID 双键）。 */
  function pinBody(call: { init: RequestInit }) {
    return JSON.parse(String(call.init.body)).model;
  }

  it("setModel 后下一条投递用新模型重钉", async () => {
    const { adapter, calls } = setup([A], { model: MODEL_A, respond: respond() });

    await adapter.deliver(A, "信封1", "queue");
    expect(pins(calls)).toHaveLength(1);
    expect(pinBody(pins(calls)[0]!)).toEqual({
      id: MODEL_A.modelID,
      providerID: MODEL_A.providerID,
    });

    adapter.setModel(A, MODEL_B); // 运行时切换：状态改写下一条投递生效
    await adapter.deliver(A, "信封2", "queue");

    expect(pins(calls)).toHaveLength(2);
    expect(pinBody(pins(calls)[1]!)).toEqual({
      id: MODEL_B.modelID,
      providerID: MODEL_B.providerID,
    });
    const prompts = calls.filter((c) => c.url.endsWith("/prompt"));
    expect(prompts).toHaveLength(2); // prompt POST 照常发生
  });

  it("setModel(null) 后不再重钉", async () => {
    const { adapter, calls } = setup([A], { model: MODEL_A, respond: respond() });

    await adapter.deliver(A, "信封1", "queue");
    expect(pins(calls)).toHaveLength(1); // 初钉成功

    adapter.setModel(A, null); // 回到配置/工具默认模型
    await adapter.deliver(A, "信封2", "queue");

    expect(pins(calls)).toHaveLength(1); // /model POST 计数不变
    const prompts = calls.filter((c) => c.url.endsWith("/prompt"));
    expect(prompts).toHaveLength(2); // prompt POST 仍为 +1
  });

  it("首钉失败后 setModel 新模型 → 重试用新模型", async () => {
    const { adapter, calls } = setup([A], {
      model: MODEL_A,
      respond: respond([500]), // 首钉失败
    });

    await expect(adapter.deliver(A, "信封1", "queue")).rejects.toThrow(
      /模型设置失败: HTTP 500/,
    );
    expect(pins(calls)).toHaveLength(1);

    adapter.setModel(A, MODEL_B); // 失败未置位 modelApplied，切换后重试
    await adapter.deliver(A, "信封2", "queue");

    expect(pins(calls)).toHaveLength(2);
    expect(pinBody(pins(calls)[1]!)).toEqual({
      id: MODEL_B.modelID,
      providerID: MODEL_B.providerID,
    });
  });

  it("无会话成员先 setModel 再投递：创建会话即钉新模型", async () => {
    const noSession: Member = { name: "oc", type: "opencode" };
    const { adapter, calls } = setup([noSession], {
      model: MODEL_A,
      respond: respond(),
    });

    adapter.setModel(noSession, MODEL_B); // 会话尚未创建
    await adapter.deliver(noSession, "信封", "queue");

    expect(calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:4096/api/session",
      `http://127.0.0.1:4096/api/session/${SID}/model`,
      `http://127.0.0.1:4096/api/session/${SID}/prompt`,
    ]);
    expect(pinBody(pins(calls)[0]!)).toEqual({
      id: MODEL_B.modelID,
      providerID: MODEL_B.providerID,
    });
    // 全流程不出现构造时的 A 模型
    expect(JSON.stringify(calls.map((c) => c.init.body ?? ""))).not.toContain(
      MODEL_A.modelID,
    );
  });

  it("无配置默认可回退：已钉会话的 setModel(null) 推告警，且此后不重钉", async () => {
    const { adapter, calls, notices } = setup([A], {
      model: MODEL_A,
      respond: respond(),
    });

    await adapter.deliver(A, "信封1", "queue");
    expect(pins(calls)).toHaveLength(1); // 初钉成功

    adapter.setModel(A, MODEL_B); // 运行时 /model 切换
    await adapter.deliver(A, "信封2", "queue");
    expect(pins(calls)).toHaveLength(2); // 重钉到新模型

    adapter.setModel(A, null); // /reload 且 group.json 无 opencode.model
    expect(
      notices.some((t) => t.includes("无配置默认可回退") && t.includes("a")),
    ).toBe(true); // 告警点名被钉会话的成员

    await adapter.deliver(A, "信封3", "queue");
    expect(pins(calls)).toHaveLength(2); // 清空语义不变：不再发起钉模请求
    const prompts = calls.filter((c) => c.url.endsWith("/prompt"));
    expect(prompts).toHaveLength(3); // prompt 投递照常
  });

  it("从未钉过模的 setModel(null) 不告警", () => {
    // 无配置默认、也从未投递过 → 本就没有可回退的钉模状态
    const bare = setup([A], { respond: respond() });
    bare.adapter.setModel(A, null);
    expect(bare.notices).toHaveLength(0);

    // 有配置默认但从未投递（modelApplied 为空）→ 同样不告警
    const configured = setup([A], { model: MODEL_A, respond: respond() });
    configured.adapter.setModel(A, null);
    expect(configured.notices).toHaveLength(0);
  });

  it("reload 无 opencode.model：hub 分派 setModel(null) 触发告警并停钉", async () => {
    const { adapter, calls, notices } = setup([A], { respond: respond() });
    const config: GroupConfig = {
      maxTurns: 5,
      contextHistoryCount: 10,
      members: [A],
      opencode: { baseUrl: "http://127.0.0.1:4096" },
      commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
    };
    const hub = new Hub(
      config,
      { a: adapter },
      new History(join(tmpdir(), "groupchat-oc-reload.jsonl")),
      new RoundBudget(config.maxTurns),
    );

    // 运行时切换并投递一次 → 会话钉在 MODEL_B
    expect(hub.setModel("a", MODEL_B)).toBe(true);
    await adapter.deliver(A, "信封1", "queue");
    expect(pins(calls)).toHaveLength(1);

    // /reload 重读无 opencode.model 的 cfg → 分派 setModel(member, null)
    hub.reload({ ...config, members: [...config.members] });

    expect(notices.some((t) => t.includes("无配置默认可回退"))).toBe(true);
    expect(hub.modelOf("a")).toBeNull();

    await adapter.deliver(A, "信封2", "queue");
    expect(pins(calls)).toHaveLength(1); // 告警后语义不变：不重钉
  });
});

describe("rememberBounded (replay-dedup sets stay bounded)", () => {
  it("evicts the oldest ids once the cap is exceeded", () => {
    const set = new Set<string>();
    for (let i = 0; i < 5; i++) rememberBounded(set, `id-${i}`, 3);

    expect(set.size).toBe(3);
    expect(set.has("id-0")).toBe(false);
    expect(set.has("id-1")).toBe(false);
    expect([...set]).toEqual(["id-2", "id-3", "id-4"]);
  });

  it("defaults to DEDUP_CAP and never exceeds it", () => {
    const set = new Set<string>();
    for (let i = 0; i < DEDUP_CAP + 50; i++) rememberBounded(set, `m-${i}`);
    expect(set.size).toBe(DEDUP_CAP);
    expect(set.has("m-0")).toBe(false);
    expect(set.has(`m-${DEDUP_CAP + 49}`)).toBe(true);
  });
});

describe("stuck watchdog (execution silence notice)", () => {
  it("warns once when a live execution is silent past stuckMs, and again after new activity", async () => {
    const { adapter, fake, notices } = setup([A], { stuckMs: 1000 });
    await adapter.start();

    fake.push("session.execution.started", { sessionId: "s-a" });
    adapter.checkStuck(Date.now() + 500);
    expect(notices.some((n) => n.includes("无进展"))).toBe(false);

    const later = Date.now() + 2000;
    adapter.checkStuck(later);
    const stuck = () => notices.filter((n) => n.includes("无进展"));
    expect(stuck()).toHaveLength(1);
    expect(stuck()[0]).toContain("a");
    adapter.checkStuck(later + 5000); // same episode → not repeated
    expect(stuck()).toHaveLength(1);

    fake.push("session.step.started", { sessionId: "s-a" }); // activity resets
    adapter.checkStuck(Date.now() + 2000);
    expect(stuck()).toHaveLength(2);
  });

  it("does not warn after the execution ends or while waiting on a question", async () => {
    const { adapter, fake, notices } = setup([A], { stuckMs: 1000 });
    await adapter.start();

    fake.push("session.execution.started", { sessionId: "s-a" });
    fake.push("session.execution.succeeded", { sessionId: "s-a" });
    adapter.checkStuck(Date.now() + 5000);
    expect(notices.some((n) => n.includes("无进展"))).toBe(false);

    fake.push("session.execution.started", { sessionId: "s-a" });
    fake.push("form.created", {
      form: {
        id: "frm_q",
        sessionID: "s-a",
        metadata: { kind: "question" },
        fields: [{ key: "q0" }],
      },
    });
    adapter.checkStuck(Date.now() + 5000);
    expect(notices.some((n) => n.includes("无进展"))).toBe(false);
    await adapter.stop();
  });
});

describe("interrupt (cancel a long in-flight run)", () => {
  it("posts to the interrupt endpoint and clears the stuck timer", async () => {
    const { adapter, fake, calls, notices } = setup([A], { stuckMs: 1000 });
    await adapter.start();
    fake.push("session.execution.started", { sessionId: "s-a" });

    expect(await adapter.interrupt(A)).toBe(true);
    const call = calls.find((c) => c.url.includes("/s-a/interrupt"));
    expect(call).toBeDefined();
    expect(call!.url).toContain("resume=false");
    expect(call!.init.method).toBe("POST");

    adapter.checkStuck(Date.now() + 5000);
    expect(notices.some((n) => n.includes("无进展"))).toBe(false);
    await adapter.stop();
  });

  it("returns false when nothing was running or there is no session", async () => {
    const { adapter } = setup([A], {
      respond: () =>
        new Response(JSON.stringify({ interrupted: false }), { status: 200 }),
    });
    await adapter.start();
    expect(await adapter.interrupt(A)).toBe(false);

    const bare = setup([{ name: "b", type: "opencode" }]);
    expect(await bare.adapter.interrupt({ name: "b", type: "opencode" })).toBe(
      false,
    );
    await adapter.stop();
    await bare.adapter.stop();
  });
});

describe("adapter round tagging (inbox.delivered)", () => {
  const inboxResponse = (id: string): Response =>
    new Response(JSON.stringify({ data: { id } }), { status: 200 });

  it("stamps replies with the exact round of the queued item being consumed", async () => {
    const { adapter, fake, replies } = setup([A], {
      respond: (url) =>
        url.includes("/prompt")
          ? inboxResponse("inbox-3")
          : new Response("{}", { status: 200 }),
    });
    await adapter.start();
    await adapter.deliver(A, "信封", "queue", 3);

    fake.push("session.inbox.delivered", {
      sessionId: "s-a",
      inboxID: "inbox-3",
    });
    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "回复一",
    });
    fake.push("session.step.ended", { sessionId: "s-a", messageId: "m1" });
    expect(replies[0]![1]).toBe("[R3] 回复一");

    // The active round persists across steps of one execution.
    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m2",
      text: "回复二",
    });
    fake.push("session.step.ended", { sessionId: "s-a", messageId: "m2" });
    expect(replies[1]![1]).toBe("[R3] 回复二");

    fake.push("session.execution.succeeded", { sessionId: "s-a" });
    await adapter.stop();
  });

  it("does not duplicate an [Rn] echo the agent already wrote", async () => {
    const { adapter, fake, replies } = setup([A], {
      respond: (url) =>
        url.includes("/prompt")
          ? inboxResponse("inbox-2")
          : new Response("{}", { status: 200 }),
    });
    await adapter.start();
    await adapter.deliver(A, "信封", "queue", 2);
    fake.push("session.inbox.delivered", {
      sessionId: "s-a",
      inboxID: "inbox-2",
    });
    fake.push("session.text.delta", {
      sessionId: "s-a",
      messageId: "m1",
      text: "@b [R2] 我自己带了",
    });
    fake.push("session.step.ended", { sessionId: "s-a", messageId: "m1" });
    expect(replies[0]![1]).toBe("@b [R2] 我自己带了");
    await adapter.stop();
  });

  it("window-typed inbox.enqueued tags the opened round so the reply echoes [Rn]", async () => {
    const { adapter, fake, replies } = setup();
    adapter.onHuman(() => 7);
    await adapter.start();

    fake.push("session.inbox.enqueued", {
      sessionID: "s-a",
      inboxID: "in-window-1",
      item: { type: "user", payload: { text: "窗口直发" } },
    });
    fake.push("session.inbox.delivered", {
      sessionID: "s-a",
      inboxID: "in-window-1",
    });
    fake.push("session.text.delta", {
      sessionID: "s-a",
      messageId: "m1",
      text: "收到",
    });
    fake.push("session.step.ended", { sessionID: "s-a", messageId: "m1" });
    expect(replies).toEqual([["a", "[R7] 收到"]]);
    await adapter.stop();
  });

  it("session.revert.committed fires onRevert once for a staged+committed pair", async () => {
    const { adapter, fake } = setup();
    const reverted: string[] = [];
    adapter.onRevert((name) => reverted.push(name));
    await adapter.start();

    fake.push("session.revert.staged", {
      sessionID: "s-a",
      revert: { messageID: "m1" },
    });
    fake.push("session.revert.committed", { sessionID: "s-a", to: "m1" });
    expect(reverted).toEqual(["a"]);

    // A second undo (different boundary) fires again.
    fake.push("session.revert.committed", { sessionID: "s-a", to: "m2" });
    expect(reverted).toEqual(["a", "a"]);
    await adapter.stop();
  });
});

describe("OpenCodeAdapter.status", () => {
  it("tracks executing, last activity, stuck and question-form waiting", async () => {
    const { adapter, fake } = setup([A], { stuckMs: 50 });
    await adapter.start();
    expect(adapter.status(A)).toEqual({
      executing: false,
      lastActiveAt: null,
      stuck: false,
      awaitingAnswer: false,
    });

    fake.push("session.execution.started", { sessionID: "s-a" });
    const started = adapter.status(A);
    expect(started.executing).toBe(true);
    expect(started.stuck).toBe(false);
    expect(started.lastActiveAt).not.toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(adapter.status(A).stuck).toBe(true);

    // A pending question waits on the human, so it is not "stuck".
    fake.push("form.created", {
      form: {
        id: "frm_s",
        sessionID: "s-a",
        metadata: { kind: "question" },
        fields: [{ key: "q0", options: [{ value: "是", label: "是" }] }],
      },
    });
    const asking = adapter.status(A);
    expect(asking.awaitingAnswer).toBe(true);
    expect(asking.stuck).toBe(false);

    fake.push("session.execution.succeeded", { sessionID: "s-a" });
    const done = adapter.status(A);
    expect(done.executing).toBe(false);
    expect(done.stuck).toBe(false);
    expect(done.lastActiveAt).not.toBeNull(); // kept after execution ends
    await adapter.stop();
  });
});
