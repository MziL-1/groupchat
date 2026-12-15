import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from"vitest";
import { appendMember, loadConfig, roomView } from "../src/config";
import { History } from "../src/history";
import { Hub } from"../src/hub";
import {
  listOpenCodeSessions,
  renderSessionList,
  type SessionCache,
  type SessionInfo,
} from "../src/opencodeSessions";
import { handleCommand } from "../src/panel/commands";
import { RoundBudget } from "../src/rounds";
import { DEFAULT_ROOM_ID } from "../src/types";
import type { GroupConfig, Member } from"../src/types";

const YOU: Member = { name: "you", type: "human" };

function makeCfg(members: Member[]): GroupConfig {
    return {
    maxTurns: 5,
    contextHistoryCount: 10,
    members,
    opencode: { baseUrl: "http://127.0.0.1:4096" },
commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
}

/** Service payloadfor one session — the shape `/api/session` really has. */
function serviceSession(over: Record<string, unknown>): unknown {
  return {
    id: "ses_x",
    title: "",
location: { directory: "D:\\proj" },
    time: { viewed: 1000, updated: 900 },
    ...over,
  };
}

function fetchReturning(payload: unknown, status = 200) {
  return (async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

let dir: string;
let configPath: string;
let history: History;
let hub: Hub;
let cache: SessionCache;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-sessions-"));
  configPath = join(dir, "group.json");
  history = new History(join(dir, "history.jsonl"));
  cache = { list: [] };
  const cfg = makeCfg([YOU]);
  hub = new Hub(cfg, {}, history, new RoundBudget(cfg.maxTurns));
  writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ctx = (fetchFn?: typeof fetch) => ({
  hub,
  configPath,
  history,
  sessions: cache,
  ...(fetchFn ? { fetchFn } : {}),
});

describe("listOpenCodeSessions", () => {
  it("读 data[] 的 id/title/directory/viewed 并按最近查看排序", async () => {
        const fetchFn = fetchReturning({
      data: [
        serviceSession({ id: "ses_old", time: { viewed: 1, updated: 1 } }),
        serviceSession({
          id: "ses_new",
          title: "修 bug",
          location: { directory: "F:/xuanxu" },
          time: { viewed: 5000, updated: 4000},
        }),
      ],
    });

    const list = await listOpenCodeSessions(makeCfg([YOU]), fetchFn);

    expect(list.map((s) => s.id)).toEqual(["ses_new", "ses_old"]);
    expect(list[0]).toEqual({
      id: "ses_new",
      title: "修 bug",
      directory: "F:/xuanxu",
      viewed: 5000,
    });
  });

  it("没有 viewed 时回退 updated，字段缺失给空串而非undefined", async () => {
    const fetchFn = fetchReturning({
      data: [serviceSession({id: "ses_a", time: { updated: 42 } })],
    });

    const [row] = await listOpenCodeSessions(makeCfg([YOU]), fetchFn);

    expect(row?.viewed).toBe(42);
    expect(row?.title).toBe("");
    expect(row?.directory).toBe("D:\\proj");
  });

  it("丢弃没有 id 的条目（无法寻址）与非对象条目", async () => {
        const fetchFn = fetchReturning({
      data: [serviceSession({ id: "" }), "junk", null, serviceSession({ id: "ses_ok" })],
    });

    const list = await listOpenCodeSessions(makeCfg([YOU]), fetchFn);

    expect(list.map((s) => s.id)).toEqual(["ses_ok"]);
  });

  it("非 2xx 抛出 HTTP 状态，data 不是数组时给空表", async () => {
    await expect(
      listOpenCodeSessions(makeCfg([YOU]), fetchReturning({}, 500)),
    ).rejects.toThrow("HTTP 500");

    const list = await listOpenCodeSessions(
      makeCfg([YOU]),
      fetchReturning({ data: "not-an-array" }),
    );
    expect(list).toEqual([]);
  });

  it("配置了 auth 时带 Basic 头，未配置时不带头", async () => {
    const seen: Array<Record<string, string>> = [];
    const spy = (async (url: any, init?: any) => {
      seen.push(((init as RequestInit)?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const open= makeCfg([YOU]);
    await listOpenCodeSessions(open, spy);
    const authed = makeCfg([YOU]);
authed.opencode.auth = { password: "pw" };
    await listOpenCodeSessions(authed, spy);

    expect(seen[0]).toEqual({});
    expect(Object.keys(seen[1]!)).toEqual(["authorization"]);
    expect(seen[1]!.authorization).toBe(
      "Basic " +Buffer.from("opencode:pw").toString("base64"),
    );
  });
});

describe("renderSessionList", () => {
  const rows: SessionInfo[] = [
    { id: "ses_1", title: "改配置", directory: "D:\\GroupChat", viewed: 0 },
    { id: "ses_2", title: "", directory: "", viewed: 0 },
  ];

  it("标题空显示（未命名），工作区空显示 ?，时间 0 显示 —", () => {
    const out= renderSessionList(rows);

    expect(out).toContain("[1] 改配置 · D:\\GroupChat · —");
    expect(out).toContain("[2] （未命名） · ? · —");
  });

  it("超出上限时标注只列最近 N 个，序号仍指向完整缓存", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      id: `ses_${i}`,
      title: `t${i}`,
      directory: "d",
      viewed: 0,
    }));

    const out = renderSessionList(many, 20);

    expect(out).toContain("仅列最近 20 个，共 25 个");
    expect(out).toContain("[20] t19");
    expect(out).not.toContain("[21]");
  });

  it("尾行给出 /add 用法", () => {
    expect(renderSessionList(rows)).toContain(
      "用法：/add 序号 [名字] 或 /add ses_id [名字]",
    );
  });
});

describe("handleCommand/sessions", () => {
  it("拉取列表、写入缓存并回显编号清单", async () => {
    const fetchFn = fetchReturning({
      data: [
        serviceSession({
          id: "ses_a",
          title: "窗口甲",
          location: { directory: "D:\\CLIProxyAPI" },
          time: { viewed: 7000 },
        }),
],
    });

    const out = await handleCommand("/sessions", ctx(fetchFn));

    expect(out).toContain("[1] 窗口甲 · D:\\CLIProxyAPI");
    expect(cache.list.map((s) => s.id)).toEqual(["ses_a"]);
  });

  it("请求失败回错误文案，不抛异常、缓存不动", async () => {
    const before = cache.list;

    const out = await handleCommand("/sessions", ctx(fetchReturning({}, 401)));

    expect(out).toBe("查询会话失败：HTTP 401");
    expect(cache.list).toBe(before);
  });
});

describe("handleCommand /help 含新命令", () => {
  it("/help 列出 /sessions 与 /add 及其用法", () => {
    const out = handleCommand("/help", ctx());

    expect(out).toContain("/sessions 列出本机 OpenCode 会话");
    expect(out).toContain("/add 序号|ses_id [名字] 把已有窗口拉进当前群聊");
  });
});

describe("handleCommand /add", () => {
  const session: SessionInfo = {
    id: "ses_attach",
    title: "重构 CLI",
    directory: "D:\\CLIProxyAPI",
    viewed: 123,
  };

  it("按序号把窗口写进 group.json 并热加入名册", () => {
    cache.list = [session];

    const out = handleCommand("/add 1", ctx());

    expect(out).toContain("已加入");
    expect(out).toContain("ses_attach");
        expect(hub.cfg.members.map((m) => m.name)).toContain("CLI");

        const onDisk = JSON.parse(readFileSync(configPath, "utf8"));
    expect(onDisk.rooms[0].members).toHaveLength(2);
    expect(onDisk.rooms[0].members[1]).toEqual({
      name: "CLI",
      type: "opencode",
      sessionId: "ses_attach",
    });
  });

  it("显式名字优先于自动命名", () => {
    cache.list = [session];

    const out = handleCommand("/add 1 cli", ctx());

    expect(out).toContain("已加入 cli");
    expect(hub.cfg.members.map((m) => m.name)).toContain("cli");
  });

  it("标题 slug 不出字符时回退到 w，重名加 -2 后缀", () => {
    cache.list = [
      { id: "ses_1", title: "中文标题", directory: "D:\\中文", viewed: 0 },
      {id: "ses_2", title: "", directory: "D:\\中文", viewed: 0 },
    ];
    writeFileSync(
      configPath,
      JSON.stringify(makeCfg([YOU, { name: "w", type: "opencode", sessionId: "s0" }])),
      "utf8",
    );
        hub = new Hub(
      roomView(loadConfig(configPath), DEFAULT_ROOM_ID),
      {},
      history,
      new RoundBudget(5),
    );

    handleCommand("/add 1", ctx());
    handleCommand("/add 2", ctx());

    expect(hub.cfg.members.map((m) => m.name)).toEqual(["you", "w", "w-2", "w-3"]);
  });

  it("非法成员名被拒（@ 寻址只认 [A-Za-z0-9_-]），不写盘", () => {
    cache.list = [session];
    const before = readFileSync(configPath, "utf8");

    const out = handleCommand("/add 1 bad!", ctx());

    expect(out).toContain("成员名只能用字母、数字、_、-");
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(hub.cfg.members).toHaveLength(1);
  });

  it("序号越界与未先 /sessions 各给提示", () => {
    cache.list = [session];
    expect(handleCommand("/add 9", ctx())).toContain("序号超出范围：9");

    cache.list = [];
    expect(handleCommand("/add 1", ctx())).toContain("先执行 /sessions");
  });

  it("直接给 ses_ id 也能加，且不依赖缓存", () => {
    const out =handleCommand("/add ses_direct pro", ctx());

    expect(out).toContain("已加入 pro");
    expect(hub.cfg.members.map((m) => m.name)).toContain("pro");
  });

  it("名册重名与同会话重复加入都被拒", () => {
cache.list = [session];
    expect(handleCommand("/add 1 you", ctx())).toContain("名册已有成员 you");

    handleCommand("/add 1 cli", ctx());
        const again = handleCommand("/add ses_attach other", ctx());
    expect(again).toContain("该会话已在名册：cli");
    expect(hub.cfg.members).toHaveLength(2); // 拒绝写入，没多出成员
  });

  it("用法行", () => {
    expect(handleCommand("/add", ctx())).toContain(
            "用法：/add 序号|ses_id [名字]",
    );
        expect(handleCommand("/add 1 a b", ctx())).toContain(
      "用法：/add 序号|ses_id [名字]",
    );
  });

  it("config 文件缺失/损坏时回加入失败而非抛异常", () => {
    cache.list = [session];
    writeFileSync(configPath, "{ not json", "utf8");

    expect(handleCommand("/add 1", ctx())).toContain("加入失败");
  });
});

describe("appendMember", () => {
  it("保留 _comment 等 loader 忽略的键", () => {
    const cfg = makeCfg([YOU]);
    writeFileSync(
      configPath,
      JSON.stringify(
        { _comment: "keep me", _codex_member_disabled: { a: 1 }, ...cfg },
        null,
        2,
      ),
      "utf8",
    );

    appendMember(configPath, DEFAULT_ROOM_ID, {
      name: "oc",
      type: "opencode",
      sessionId: "s1",
    });

    const onDisk = JSON.parse(readFileSync(configPath, "utf8"));
    expect(onDisk._comment).toBe("keep me");
    expect(onDisk._codex_member_disabled).toEqual({ a: 1 });
    // 迁移后 members挪进 rooms，旧的顶层键被丢弃 —— 否则两处 maxTurns
    // 会打架，读的人不知道哪个生效。
    expect(onDisk.members).toBeUndefined();
    expect(onDisk.rooms[0].members).toHaveLength(2);
  });

  it("members 里有非对象条目时拒绝，避免静默删除用户数据", () => {
    writeFileSync(
      configPath,
      JSON.stringify({ ...makeCfg([YOU]), members: [YOU, "oops"] }),
      "utf8",
    );

    expect(() =>
      appendMember(configPath, DEFAULT_ROOM_ID, {
        name: "oc",
        type: "opencode",
        sessionId: "s1",
      }),
    ).toThrow("Member at index 1 must be an object");
    // 抛在写盘之前 → 文件保持原来的（legacy）形状，一条没少
    expect(
      JSON.parse(readFileSync(configPath, "utf8")).members,
    ).toHaveLength(2);
  });

  it("重名或同会话在写盘前就抛出，文件保持原样", () => {
    const cfg = makeCfg([
      YOU,
      { name: "oc", type: "opencode", sessionId: "s1" },
    ]);
    writeFileSync(configPath, JSON.stringify(cfg), "utf8");

    expect(() =>
      appendMember(configPath, DEFAULT_ROOM_ID, {
        name: "oc",
        type: "opencode",
      }),
    ).toThrow("名册已有成员 oc");
    expect(() =>
      appendMember(configPath, DEFAULT_ROOM_ID, {
        name: "other",
        type: "opencode",
        sessionId: "s1",
      }),
    ).toThrow("该会话已在名册：oc");
    // 两次都抛在写盘之前，文件一字未动
    expect(
      JSON.parse(readFileSync(configPath, "utf8")).members,
    ).toHaveLength(2);
  });

  it("会话已被别的群聊占用时，报错点名那个群聊", () => {
    writeFileSync(
      configPath,
      JSON.stringify({
        rooms: [
          {
            id: "a",
            name: "美术",
            maxTurns: 5,
            contextHistoryCount: 10,
            members: [{ name: "oc", type: "opencode", sessionId: "s1" }],
          },
          {
            id: "b",
            name: "代码",
            maxTurns: 5,
            contextHistoryCount: 10,
            members: [YOU],
          },
        ],
      }),
      "utf8",
    );

    expect(() =>
      appendMember(configPath, "b", {
        name: "other",
        type: "opencode",
        sessionId: "s1",
      }),
    ).toThrow("该会话已在群聊「美术」：oc");
    // 拒绝后 b 群聊没有被改动
    expect(
      JSON.parse(readFileSync(configPath, "utf8")).rooms[1].members,
    ).toHaveLength(1);
  });

  it("返回重载后的配置（含新成员）", () => {
    const cfg = makeCfg([YOU]);
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");

    const next = appendMember(configPath, DEFAULT_ROOM_ID, {
      name: "oc",
      type: "opencode",
      sessionId: "s9",
    });

    expect(next.rooms[0].members).toHaveLength(2);
    expect(next.rooms[0].members[1]).toEqual({
      name: "oc",
      type: "opencode",
      sessionId: "s9",
    });
  });
});