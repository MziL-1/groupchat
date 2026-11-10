import { describe, expect, it, vi } from "vitest";
import { OpenCodeAdapter } from "../src/adapters/opencode";
import type { Member } from "../src/types";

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

function setup(members: Member[] = [A]) {
  const fake = createFakeSse();
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const notices: string[] = [];
  const replies: Array<[string, string]> = [];
  const fetchFn = (async (url: any, init?: any) => {
    calls.push({ url: String(url), init: (init ?? {}) as RequestInit });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const adapter = new OpenCodeAdapter({
    baseUrl: "http://127.0.0.1:4096",
    members,
    fetchFn,
    sse: fake.factory,
    onNotice: (t) => notices.push(t),
  });
  adapter.onReply((name, text) => replies.push([name, text]));
  return { adapter, fake, calls, notices, replies };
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
