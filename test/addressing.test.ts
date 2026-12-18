import { describe, expect, it } from "vitest";
import { buildEnvelope, parseMentions } from "../src/addressing";
import type { GroupMessage } from "../src/history";
import type { GroupConfig } from "../src/types";

const RULE_1 = "1. 你在多人 agent 群聊中，只有被点名（@你的名字）时才回应。";
const RULE_2 = "2. 回应开头写清你要 @谁；没人点名你就不必回复。";
const RULE_3 = "3. 需要改文件时小步提交，用 git 解决与他人的冲突。";
const RULE_4 =
  "4. 回复前自查：若只是确认对方上一条（收到/已完成/一致）且没有新信息，就不要再回——确认最多一来一回。";
const RULE_5 =
  "5. 开动前先和群里成员沟通好、做好分工：任务重就分工协作，任务轻就交给一个人做。";

function makeCfg(contextHistoryCount = 10): GroupConfig {
  return {
    maxTurns: 5,
    contextHistoryCount,
    members: [
      { name: "you", type: "human" },
      { name: "codex", type: "codex" },
      { name: "opencode-b", type: "opencode" },
    ],
    opencode: { baseUrl: "http://127.0.0.1:4096" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
}

function msg(from: string, text: string): GroupMessage {
  return {
    id: `${from}-${text}`,
    ts: 1700000000000,
    from,
    to: ["bob"],
    text,
    kind: "agent",
    round: null,
  };
}

describe("parseMentions", () => {
  it("matches an exact roster mention", () => {
    expect(parseMentions("@codex 看下这个", ["codex", "opencode-b"])).toEqual([
      "codex",
    ]);
  });

  it("ignores mentions inside fenced code blocks", () => {
    expect(parseMentions("```\n@codex\n```", ["codex"])).toEqual([]);
    expect(
      parseMentions("```js\n@codex\n```\n@opencode-b 看", [
        "codex",
        "opencode-b",
      ]),
    ).toEqual(["opencode-b"]);
  });

  it("never matches a roster name by prefix", () => {
    expect(parseMentions("@opencode 稿", ["opencode-b"])).toEqual([]);
    expect(parseMentions("@opencode 稿", ["opencode", "opencode-b"])).toEqual([
      "opencode",
    ]);
  });

  it("@all expands to the whole roster; the sender is excluded by the caller", () => {
    const roster = ["you", "codex", "opencode-b"];
    expect(parseMentions("@all 开工", roster)).toEqual(roster);
    // parseMentions has no sender param — the hub (Task 5) drops `from` before delivering
    expect(
      parseMentions("@all 开工", roster).filter((m) => m !== "you"),
    ).toEqual(["codex", "opencode-b"]);
  });

  it("returns [] when no roster member is mentioned", () => {
    expect(parseMentions("收到，我先看看", ["codex", "opencode-b"])).toEqual([]);
  });

  it("collects multiple mentions in text order without duplicates", () => {
    expect(
      parseMentions("@codex @opencode-b @codex 开工", [
        "codex",
        "opencode-b",
      ]),
    ).toEqual(["codex", "opencode-b"]);
  });
});

describe("buildEnvelope", () => {
  it("contains [GroupChat], the sender, the three rules, and recent history lines", () => {
    const history = [msg("alice", "first"), msg("bob", "second")];

    const envelope = buildEnvelope("dave", "carol", history, makeCfg());

    expect(envelope).toContain("[GroupChat]");
    expect(envelope).toContain("carol"); // sender
    expect(envelope).toContain("dave"); // recipient
expect(envelope).toContain(RULE_1);
    expect(envelope).toContain(RULE_2);
    expect(envelope).toContain(RULE_3);
    // 互认循环的提示层防线（M4）：与 hub 的程序化熔断互补
    expect(envelope).toContain(RULE_4);
    expect(envelope).toContain(RULE_5);
    expect(envelope).toContain("alice: first");
    expect(envelope).toContain("bob: second");
  });

  it("keeps only the most recent min(10, history.length) messages", () => {
    const texts = [
      "alpha",
      "bravo",
      "charlie",
      "delta",
      "echo",
      "foxtrot",
      "golf",
      "hotel",
      "india",
      "juliet",
      "kilo",
      "lima",
    ];
    const history = texts.map((t) => msg("alice", t));

    const envelope = buildEnvelope("bob", "carol", history, makeCfg(10));

    expect(envelope).toContain("alice: charlie"); // 3rd of the last 10
    expect(envelope).toContain("alice: lima"); // newest
    expect(envelope).not.toContain("alice: alpha"); // 11th from the end — dropped
    expect(envelope).not.toContain("alice: bravo"); // 10th from the end — dropped
  });

  it("honors cfg.contextHistoryCount for the history window", () => {
    const history = ["alpha", "bravo", "charlie", "delta", "echo"].map((t) =>
      msg("alice", t),
    );

    const envelope = buildEnvelope("bob", "carol", history, makeCfg(3));

expect(envelope).toContain("alice: charlie");
    expect(envelope).toContain("alice: echo");
    expect(envelope).not.toContain("alice: alpha");
    expect(envelope).not.toContain("alice: bravo");
  });

  it("since= 只给该成员还没见过的增量，旧行不再重放", () => {
    const history = ["one", "two", "three", "four"].map((t) =>
      msg("alice", t),
    );

    const envelope = buildEnvelope("bob", "carol", history, makeCfg(10), {
      since: 2,
    });

    expect(envelope).toContain("alice: three");
    expect(envelope).toContain("alice: four");
    expect(envelope).not.toContain("alice: one");
    expect(envelope).not.toContain("alice: two");
  });

  it("since 太旧时兜底回 contextHistoryCount窗口，不会整段重放", () => {
    const history = ["one", "two", "three"].map((t) => msg("alice", t));

    const envelope = buildEnvelope("bob", "carol", history, makeCfg(2), {
      since: 0,
    });

    expect(envelope).toContain("alice: two");
    expect(envelope).toContain("alice: three");
    expect(envelope).not.toContain("alice: one"); // 被窗口截掉
  });

  it("增量为空时明说无新增，而不是把全历史再贴一遍", () => {
    const history = [msg("alice", "old")];

    const envelope = buildEnvelope("bob", "carol", history, makeCfg(10), {
      since: history.length,
    });

    expect(envelope).toContain("无新增");
    expect(envelope).not.toContain("alice: old");
  });

  it("round / replied 进信封头；不传则头行与旧版逐字一致", () => {
    const history = [msg("alice", "hi")];

    const plain = buildEnvelope("bob", "carol", history, makeCfg());
    expect(plain).toContain("[GroupChat] from=carol to=bob");
    expect(plain).not.toContain("round=");
    expect(plain).not.toContain("本轮已回");

    const tagged = buildEnvelope("bob", "carol", history, makeCfg(), {
      round: 5,
      replied: ["alice"],
    });
    expect(tagged).toContain("[GroupChat] from=carol to=bob round=R5");
    expect(tagged).toContain("本轮已回: alice");
  });

  it("names the recipient's own group identity in the envelope", () => {
    const envelope = buildEnvelope(
      "bob",
      "carol",
      [msg("alice", "hi")],
      makeCfg(),
    );
    expect(envelope).toContain("你是群成员 bob。");
  });

  it("asks for the [Rn] round echo only when a round is known", () => {
    const history = [msg("alice", "hi")];
    const plain = buildEnvelope("bob", "carol", history, makeCfg());
    expect(plain).not.toContain("[R");
    const tagged = buildEnvelope("bob", "carol", history, makeCfg(), {
      round: 4,
    });
    expect(tagged).toContain("回复开头请带 [R4]");
  });

  it("excludes late replies from the context window", () => {
    const late: GroupMessage = {
      ...msg("a", "旧话题迟到回复"),
      late: true,
    };
    const history = [msg("alice", "新话题"), late];
    const envelope = buildEnvelope("bob", "carol", history, makeCfg());
    expect(envelope).toContain("alice: 新话题");
    expect(envelope).not.toContain("旧话题迟到回复");
  });

  it("includes the room memory section only when memory text is non-empty", () => {
    const history = [msg("alice", "hi")];
    const plain = buildEnvelope("bob", "carol", history, makeCfg());
    expect(plain).not.toContain("房间共享记忆");

    const withMemory = buildEnvelope("bob", "carol", history, makeCfg(), {
      memory: "- 约定：测试先跑\n- 目录：D:/GroupChat",
    });
    expect(withMemory).toContain("房间共享记忆");
    expect(withMemory).toContain("- 约定：测试先跑");
    expect(withMemory.indexOf("房间共享记忆")).toBeLessThan(
      withMemory.indexOf("最近消息:"),
    );

    const blank = buildEnvelope("bob", "carol", history, makeCfg(), {
      memory: "   ",
    });
    expect(blank).not.toContain("房间共享记忆");
  });
});

describe("迟到分段（只标不删）", () => {
  const lateMessage = { ...msg("bob", "旧话题的更正"), round: 3, late: true };

  it("迟到消息单独成段并标出轮次，不混进最近消息", () => {
    const envelope = buildEnvelope(
      "carol",
      "alice",
      [msg("alice", "正常"), lateMessage],
      makeCfg(),
      { late: [lateMessage] },
    );
    expect(envelope).toContain("⚠ 迟到消息");
    expect(envelope).toContain("bob（第 3 轮）: 旧话题的更正");
    // 最近消息区不含迟到条目
    expect(envelope.split("⚠ 迟到消息")[0]).not.toContain("旧话题的更正");
  });

  it("没有迟到消息就不出现该段", () => {
    const envelope = buildEnvelope(
      "carol",
      "alice",
      [msg("alice", "正常")],
      makeCfg(),
    );
    expect(envelope).not.toContain("迟到消息");
  });
});
