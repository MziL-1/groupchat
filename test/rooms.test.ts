import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildEnvelope} from "../src/addressing";
import {
  appendMember,
  createRoom,
  loadConfig,
  roomView,
  summarize,
} from "../src/config";
import { historyFileFor, History } from "../src/history";
import type { Hub } from "../src/hub";
import { handleCommand } from "../src/panel/commands";
import { RoundBudget } from "../src/rounds";
import { reconcile, type PanelEnv, type RoomNav, type RoomRuntime } from "../src/rooms";
import {
  DEFAULT_ROOM_ID,
  DEFAULT_ROOM_NAME,
  type AppConfig,
  type GroupConfig,
  type Member,
  type RoomConfig,
} from "../src/types";

const YOU: Member = { name: "you", type: "human" };

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-rooms-"));
  configPath = join(dir, "group.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A cannedGET /api/session response, so no test touches the network. */
function stubFetch(payload: unknown) {
  return (async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

function writeConfig(config: unknown): string {
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
  return configPath;
}

/** A flat, pre-split config— what every existing install has on disk. */
function flatConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { members: [YOU], ...extra };
}

function room(
  id: string,
  name: string,
  members: Member[],
): RoomConfig {
  return { id, name, maxTurns: 5, contextHistoryCount: 10, members };
}

describe("loadConfig migration", () => {
  it("把扁平配置折成一个 default 群聊", () => {
    const app = loadConfig(writeConfig(flatConfig({ maxTurns: 3 })));

    expect(app.rooms).toHaveLength(1);
    expect(app.rooms[0]!.id).toBe(DEFAULT_ROOM_ID);
    expect(app.rooms[0]!.name).toBe(DEFAULT_ROOM_NAME);
    expect(app.rooms[0]!.maxTurns).toBe(3);
    expect(app.rooms[0]!.members).toHaveLength(1);
    // 共享设置仍在顶层
    expect(app.opencode.baseUrl).toBe("http://127.0.0.1:4096");
    expect(app.commands.dshArgs).toEqual([]);
  });

  it("保留迁移前的原始键，直到某个命令真正写盘", () => {
    const path = writeConfig(flatConfig());
    loadConfig(path);

        const onDisk = JSON.parse(readFileSync(path, "utf8"));
    expect(onDisk.members).toHaveLength(1);
    expect(onDisk.rooms).toBeUndefined();
  });

  it("roomView 把某个群聊连同共享设置一起交给 Hub", () => {
    writeConfig({
      rooms: [room("a", "美术", [YOU]), room("b", "代码", [YOU])],
      opencode: {baseUrl: "http://127.0.0.1:28894" },
    });
    const app = loadConfig(configPath);

    const view = roomView(app, "b");
    expect(view.members).toHaveLength(1);
    expect(view.maxTurns).toBe(5);
    expect(view.opencode.baseUrl).toBe("http://127.0.0.1:28894");
    expect(() => roomView(app, "nope")).toThrow("Unknown group chat: nope");
  });

  it("roomView 是每个群聊各自的上下文窗口", () => {
    writeConfig({
      rooms: [
        room("a", "美术", [YOU]),
        { ...room("b", "代码", [YOU]), contextHistoryCount: 3},
      ],
    });
    const app = loadConfig(configPath);

    expect(roomView(app, "a").contextHistoryCount).toBe(10);
    expect(roomView(app, "b").contextHistoryCount).toBe(3);
  });
});

describe("跨群聊会话互斥", () => {
  it("同一个会话出现在两个群聊时，加载直接拒绝", () => {
    const path = writeConfig({
      rooms: [
        room("a", "美术", [{ name: "oc", type: "opencode", sessionId: "s1" }]),
        room("b", "代码", [{ name: "oc2", type: "opencode", sessionId: "s1"}]),
      ],
    });

    expect(() => loadConfig(path)).toThrow(
      /同时出现在群聊「美术」和「代码」/,
    );
  });

  it("同一群聊内重复 sessionId也拒绝", () => {
    const path = writeConfig({
      rooms: [
        room("a", "美术", [
{ name: "x", type: "opencode", sessionId: "s1" },
          { name: "y", type: "opencode", sessionId: "s1" },
        ]),
      ],
    });

    expect(() => loadConfig(path)).toThrow(
      /群聊「美术」内会话 s1 出现两次/,
    );
  });

  it("createRoom 拒绝把已被占用的会话拉进新群聊", () => {
    writeConfig({
      rooms: [
        room("a", "美术", [{ name: "oc", type: "opencode", sessionId: "s1" }]),
      ],
    });

    expect(() =>
      createRoom(configPath, {
        name: "代码",
        members: [{ name: "oc", type: "opencode", sessionId: "s1" }],
      }),
    ).toThrow("该会话已在群聊「美术」：oc");
    // 拒绝后文件里仍然只有一个群聊
    expect(loadConfig(configPath).rooms).toHaveLength(1);
  });
});

describe("createRoom", () => {
  it("写入新群聊并返回重载后的配置", () => {
    writeConfig(flatConfig());

    const app = createRoom(configPath, {
      name: "美术",
      members: [{ name: "oc", type: "opencode", sessionId: "s1" }],
    });

    expect(app.rooms).toHaveLength(2);
    const created = app.rooms.find((r) => r.name === "美术");
    expect(created).toBeDefined();
    expect(created!.members[0]!.sessionId).toBe("s1");
    // 中文名 slug 不出字符 → 回退到 room
    expect(created!.id).toBe("room");
    // 磁盘上也是两个群聊
    expect(loadConfig(configPath).rooms).toHaveLength(2);
  });

  it("英文名派生 id，冲突时加 -2", () => {
    writeConfig(flatConfig());
    createRoom(configPath, { name: "My Room"});
    const app = createRoom(configPath, { name: "My Room 2" });

    expect(app.rooms.map((r) => r.id)).toContain("My-Room");
    expect(app.rooms.map((r) => r.id)).toContain("My-Room-2");
});

  it("群聊重名拒绝，空名字拒绝", () => {
    writeConfig({ rooms: [room("a", "美术", [YOU])] });

    expect(() => createRoom(configPath, { name: "美术" })).toThrow(
      "已有群聊「美术」",
    );
    expect(() => createRoom(configPath, { name: "  "})).toThrow(
      "群聊名字不能为空",
    );
    expect(loadConfig(configPath).rooms).toHaveLength(1);
  });

  it("不带成员也能建群（空群聊）", () => {
    const app = createRoom(writeConfig(flatConfig()), { name: "新群" });

    const created = app.rooms.find((r) => r.name === "新群");
    expect(created!.members).toEqual([]);
  });
});

describe("群聊之间的上下文隔离", () => {
  it("每个群聊写自己的 history 文件", () => {
    expect(historyFileFor(DEFAULT_ROOM_ID)).toBe("group-history.jsonl");
    expect(historyFileFor("room")).toBe("group-history.room.jsonl");
    expect(historyFileFor("美术")).toBe("group-history.美术.jsonl");
  });

  it("一个群聊说的话不会出现在另一个群聊的信封里", () => {
    const aPath= historyFileFor("美术");
    const bPath = historyFileFor("代码");
    expect(aPath).not.toBe(bPath);

    const a = new History(join(dir, aPath));
    const b = new History(join(dir, bPath));
    a.append({
      id: "1",
      ts: 1,
      from: "you",
      to: ["oc"],
      text: "美术群的机密内容",
      kind: "human",
      round: 1,
    });
    b.append({
      id: "2",
      ts: 2,
      from: "you",
      to: ["oc"],
      text: "代码群的机密内容",
      kind: "human",
      round: 1,
    });

    const app: AppConfig = {
      rooms: [room("美术", "美术", [YOU]), room("代码", "代码", [YOU])],
      opencode: { baseUrl: "http://x" },
      commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
    };

const envelopeA = buildEnvelope("oc", "you", a.all(), roomView(app, "美术"));
    const envelopeB = buildEnvelope("oc", "you", b.all(), roomView(app, "代码"));

    expect(envelopeA).toContain("美术群的机密内容");
    expect(envelopeA).not.toContain("代码群的机密内容");
    expect(envelopeB).toContain("代码群的机密内容");
    expect(envelopeB).not.toContain("美术群的机密内容");
  });

  it("history 文件不存在时是空的，不会串到别的群聊", () => {
    const a = new History(join(dir, historyFileFor("美术")));
    const b = new History(join(dir, historyFileFor("代码")));

    expect(a.all()).toEqual([]);
    expect(b.all()).toEqual([]);
  });
});

describe("summarize", () => {
  it("把群聊数和成员数合成一行", () => {
    const app: AppConfig = {
      rooms: [room("a", "美术", [YOU]), room("b", "代码", [YOU, YOU])],
      opencode: { baseUrl: "http://x" },
      commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
    };

    expect(summarize(app)).toBe("已重载 2 个群聊 · 3 名成员");
  });
});

/**
 * Duck-typed stand-ins: /rooms and /new only read `hub.cfg`, so a full
 * Hub (adapters, budget, factory) would be noise here.
 */
function viewOf(r: RoomConfig): GroupConfig {
  return {
    maxTurns: r.maxTurns,
    contextHistoryCount: r.contextHistoryCount,
    members: r.members,
    opencode: { baseUrl: "http://127.0.0.1:4096" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
}

function fakeHub(cfg: GroupConfig): Hub {
  return { cfg, notice: [] } as unknown as Hub;
}

/** A nav backed by in-memory runtimes — no adapters, just identity. */
function navFor(
  rooms: RoomConfig[],
  activeId: string,
  overrides: Partial<RoomNav> = {},
): RoomNav {
  const runtimes: RoomRuntime[] = rooms.map((r) => ({
    id: r.id,
    name: r.name,
    hub: fakeHub(viewOf(r)),
    history: new History(join(dir, historyFileFor(r.id))),
  }));
  return {
    runtimes,
    currentId: () => activeId,
    go: () => {},
    open: () => {},
    apply: (app) => summarize(app),
    ...overrides,
  };
}

describe("群聊命令", () => {
  it("/rooms 列出全部群聊并标出当前", () => {
    writeConfig({
      rooms: [room("a", "美术", [YOU, YOU]), room("b", "代码", [YOU])],
    });
    const app = loadConfig(configPath);
    const history = new History(join(dir, historyFileFor("a")));
    const hub = fakeHub(roomView(app, "a"));
    const nav = navFor(app.rooms, "a");

    const out = handleCommand("/rooms", {
      hub,
      configPath,
      history,
      roomNav: nav,
    })as string;

    expect(out).toContain("群聊 2 个（* 为当前）");
    expect(out).toContain("* 美术 · 2 人 · 0 条");
    expect(out).toContain("代码 · 1 人 · 0 条");
  });

  it("/rooms 在没有 roomNav 时给出提示", () => {
    const out = handleCommand("/rooms", {
      hub: null as never,
      configPath,
      history: new History(join(dir, "h.jsonl")),
    }) as string;

    expect(out).toBe("（没有群聊）");
  });

  it("/switch 按名字切换，重复切换提示已在该群", () => {
    const app = loadConfig(writeConfig({
      rooms: [room("a", "美术", [YOU]), room("b", "代码", [YOU])],
    }));
    const history = new History(join(dir, historyFileFor("a")));
    const switched: string[] = [];
    const nav= navFor(app.rooms, "a", { go: (id) => switched.push(id) });
    const ctx = { hub: null as never, configPath, history, roomNav: nav };

    expect(handleCommand("/switch 代码", ctx) as string).toBe(
      "已切换到「代码」",
    );
    expect(switched).toEqual(["b"]);

    // nav.currentId 仍返回旧值（模拟 React 尚未重渲染）
    expect(handleCommand("/switch 代码", ctx) as string).toBe(
      "已切换到「代码」",
    );
    expect(handleCommand("/switch 美术", ctx) as string).toBe(
      "已经在群聊「美术」",
    );
    expect(handleCommand("/switch 不存在", ctx) as string).toContain(
      "没有群聊",
    );
    expect(handleCommand("/switch", ctx) as string).toBe(
"用法：/switch 群聊名|序号",
    );
  });

  it("/switch 支持序号", () => {
    const app = loadConfig(writeConfig({
rooms: [room("a", "美术", [YOU]), room("b", "代码", [YOU])],
    }));
    const switched: string[] = [];
    const nav = navFor(app.rooms, "a", { go: (id) => switched.push(id) });

    const out = handleCommand("/switch 2", {
      hub: null as never,
      configPath,
      history: new History(join(dir, historyFileFor("a"))),
      roomNav: nav,
    }) as string;

    expect(out).toBe("已切换到「代码」");
    expect(switched).toEqual(["b"]);
  });

  it("/new 写盘并把运行时交给面板", async () => {
    writeConfig(flatConfig());
    const history = new History(join(dir, historyFileFor(DEFAULT_ROOM_ID)));
    const opened: string[] = [];
    const nav = navFor(
      [{ ...room(DEFAULT_ROOM_ID, DEFAULT_ROOM_NAME, [YOU]) }],
      DEFAULT_ROOM_ID,
      { open: (r) => opened.push(r.id) },
    );

    const out = await handleCommand("/new 美术", {
      hub: fakeHub(viewOf(room(DEFAULT_ROOM_ID, DEFAULT_ROOM_NAME, [YOU]))),
      configPath,
      history,
      roomNav: nav,
      sessions: { list: [] },
      fetchFn: stubFetch({ data: [] }),
    }) as string;

    expect(out).toContain("已创建群聊「美术」");
    expect(out).toContain("用法：/add 序号");
    expect(opened).toEqual(["room"]);
    expect(loadConfig(configPath).rooms).toHaveLength(2);
  });

  it("/new 带序号时按 /sessions 列出的会话建成员", () => {
    writeConfig(flatConfig());
    const nav = navFor(
      [{ ...room(DEFAULT_ROOM_ID, DEFAULT_ROOM_NAME, [YOU]) }],
      DEFAULT_ROOM_ID,
      { open: (r) => expect(r.members).toHaveLength(1) },
    );

    const out = handleCommand("/new 美术 2", {
      hub: fakeHub(viewOf(room(DEFAULT_ROOM_ID, DEFAULT_ROOM_NAME, [YOU]))),
      configPath,
      history: new History(join(dir, historyFileFor(DEFAULT_ROOM_ID))),
      roomNav: nav,
      sessions: {
        list: [
          { id: "ses_a", title: "窗口甲", directory: "D:\\a", viewed: 1 },
          { id: "ses_b", title: "窗口乙", directory: "D:\\b", viewed: 2 },
        ],
      },
}) as string;

    expect(out).toContain("加入 1 个会话");
const created = loadConfig(configPath).rooms.find((r) => r.name === "美术");
    expect(created!.members[0]).toEqual({
      // 中文标题 slug 不出字符 → autoName 回退到 w（@寻址只认 ASCII）
      name: "w",
      type: "opencode",
      sessionId: "ses_b",
    });
  });

  it("/new 序号越界时先提示跑 /sessions，不写盘", () => {
    writeConfig(flatConfig());

    const out = handleCommand("/new 美术 3", {
      hub: null as never,
      configPath,
      history: new History(join(dir, historyFileFor(DEFAULT_ROOM_ID))),
      roomNav: navFor(
        [{ ...room(DEFAULT_ROOM_ID, DEFAULT_ROOM_NAME, [YOU]) }],
        DEFAULT_ROOM_ID,
      ),
      sessions: { list: [{ id: "ses_a", title: "t", directory: "", viewed: 0 }] },
    }) as string;

    expect(out).toContain("序号超出范围：3");
    expect(loadConfig(configPath).rooms).toHaveLength(1);
  });

  it("/new 群聊重名时拒绝，不写盘", () => {
    writeConfig({ rooms: [room("a", "美术", [YOU])] });

    const out = handleCommand("/new 美术", {
      hub: null as never,
      configPath,
      history: new History(join(dir, historyFileFor("a"))),
      roomNav: navFor([room("a", "美术", [YOU])], "a"),
      sessions: { list: [] },
    }) as string;

    expect(out).toContain("新建失败：已有群聊「美术」");
    expect(loadConfig(configPath).rooms).toHaveLength(1);
  });
});

/**
 * `reconcile` 是从 React 组件里抽出来的房间增删逻辑，ink 面板和 web 服务共用
 * —— 抽出来就没人测了，所以在这里钉死：新增要建、删除要停、改名要跟着变。
 */
describe("reconcile", () => {
  interface Recorder {
    reloaded: string[];
    stopped: string[];
    created: string[];
  }

  function fakeEnv(rooms: RoomConfig[]): { env: PanelEnv; rec: Recorder } {
    const rec: Recorder = { reloaded: [], stopped: [], created: [] };
    const stubHub = (id: string) =>
      ({
        reload: (cfg: GroupConfig) => rec.reloaded.push(`${id}:${cfg.members.length}`),
        stopAll: () => {
          rec.stopped.push(id);
        },
      }) as unknown as Hub;

    const env: PanelEnv = {
      runtimes: rooms.map((r) => ({
        id: r.id,
        name: r.name,
        hub: stubHub(r.id),
        history: new History(join(dir, historyFileFor(r.id))),
      })),
      initialRoomId: rooms[0]?.id ?? DEFAULT_ROOM_ID,
      configPath,
      createRuntime: (room) => {
        rec.created.push(room.id);
        return {
          id: room.id,
          name: room.name,
          hub: stubHub(room.id),
          history: new History(join(dir, historyFileFor(room.id))),
        };
      },
      publishConfig: () => {},
      stopAll: () => {},
    };
    return { env, rec };
  }

  const cfg = (rooms: RoomConfig[]): AppConfig => ({
    rooms,
    opencode: { baseUrl: "http://127.0.0.1:4096" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
});

  it("新增的群聊被创建，已有的原地重载", () => {
    const { env, rec } = fakeEnv([room("a", "美术", [YOU])]);
    const next = cfg([
      room("a", "美术", [YOU, YOU]),
      room("b", "代码", [YOU]),
    ]);

    const result = reconcile(env, next);

    expect(rec.created).toEqual(["b"]);
    expect(rec.stopped).toEqual([]);
    expect(rec.reloaded).toEqual(["a:2"]);
    expect(env.runtimes.map((r) => r.id)).toEqual(["a", "b"]);
    expect(result.summary).toContain("已重载 2 个群聊");
    expect(result.summary).toContain("新建 1 个");
    expect(result.removed).toEqual([]);
  });

  it("被删掉的群聊停止适配器并从列表移除", () => {
    const { env, rec } = fakeEnv([
      room("a", "美术", [YOU]),
      room("b", "代码", [YOU]),
    ]);

    const result = reconcile(env, cfg([room("a", "美术", [YOU])]));

    expect(rec.stopped).toEqual(["b"]);
    expect(env.runtimes.map((r) => r.id)).toEqual(["a"]);
    expect(result.removed).toEqual(["b"]);
    expect(rec.created).toEqual([]);
  });

  it("改名的群聊跟着更新显示名", () => {
    const { env } = fakeEnv([room("a", "美术", [YOU])]);

    reconcile(env, cfg([room("a", "插画", [YOU])]));

    expect(env.runtimes[0]!.name).toBe("插画");
  });

  it("配置没变时不重建也不停止", () => {
    const { env, rec } = fakeEnv([room("a", "美术", [YOU])]);

    reconcile(env, cfg([room("a", "美术", [YOU])]));

    expect(rec.created).toEqual([]);
    expect(rec.stopped).toEqual([]);
    expect(rec.reloaded).toEqual(["a:1"]);
});
});
