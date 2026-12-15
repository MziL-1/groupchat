import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-config-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(config: unknown): string {
  const file = join(dir, "group.json");
  writeFileSync(file, JSON.stringify(config));
  return file;
}

describe("loadConfig", () => {
  it("throws when members is missing", () => {
    const path = writeConfig({});
    expect(() => loadConfig(path)).toThrow(/members/);
  });

  it("applies default values when fields are absent", () => {
    const path = writeConfig({ members: [] });
    const config = loadConfig(path);

    // A flat file migrates into exactly one room carrying the defaults.
    expect(config.rooms).toHaveLength(1);
    expect(config.rooms[0]!.id).toBe("default");
    expect(config.rooms[0]!.name).toBe("默认");
    expect(config.rooms[0]!.maxTurns).toBe(5);
    expect(config.rooms[0]!.contextHistoryCount).toBe(10);
    expect(config.opencode.baseUrl).toBe("http://127.0.0.1:4096");
    expect(config.commands.codex).toBe("codex");
    expect(config.commands.dsh).toBe(
      "E:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
    );
    expect(config.commands.dshArgs).toEqual([]);
  });

  it("falls back to [] when dshArgs contains non-string entries", () => {
    const path = writeConfig({
      members: [],
      commands: { dshArgs: [1, 2, {}] },
    });
    const config = loadConfig(path);
    expect(config.commands.dshArgs).toEqual([]);
  });

  it("throws on unknown member type", () => {
    const path = writeConfig({
      members: [{ name: "agent-x", type: "chatgpt" }],
    });
    expect(() => loadConfig(path)).toThrow(/Unknown member type/);
  });

  it("loads opencode.auth username/password when present", () => {
    const path = writeConfig({
      members: [],
      opencode: {
        baseUrl: "http://127.0.0.1:28894",
        auth: { username: "opencode", password: "pw" },
      },
    });
    const config = loadConfig(path);
    expect(config.opencode.baseUrl).toBe("http://127.0.0.1:28894");
    expect(config.opencode.auth).toEqual({
      username: "opencode",
      password: "pw",
    });
  });

  it("keeps partial auth records (password only / username only)", () => {
    const path = writeConfig({
      members: [],
      opencode: { auth: { password: "pw" } },
    });
    expect(loadConfig(path).opencode.auth).toEqual({ password: "pw" });
  });

  it("ignores auth entries that are not an object", () => {
    const path = writeConfig({ members: [], opencode: { auth: "pw" } });
    expect(loadConfig(path).opencode.auth).toBeUndefined();
  });

  it("treats an empty auth object as absent (no empty Basic header)", () => {
    const path = writeConfig({ members: [], opencode: { auth: {} } });
    expect(loadConfig(path).opencode.auth).toBeUndefined();
  });

  it("rejects non-positive / fractional maxTurns with a clear config error", () => {
    for (const bad of [-1, 0, 1.5]) {
      const path = writeConfig({ members: [], maxTurns: bad });
      expect(() => loadConfig(path)).toThrow(/maxTurns.*positive integer/);
    }
  });

  it("rejects negative / fractional contextHistoryCount", () => {
    for (const bad of [-1, 2.5]) {
      const path = writeConfig({ members: [], contextHistoryCount: bad });
      expect(() => loadConfig(path)).toThrow(
        /contextHistoryCount.*non-negative integer/,
      );
    }
    // 0 是合法值（信封不带历史）
    expect(
      loadConfig(writeConfig({ members: [], contextHistoryCount: 0 })).rooms[0]!
        .contextHistoryCount,
    ).toBe(0);
  });

  it("loads opencode.model (providerID/modelID) when both are strings", () => {
    const path = writeConfig({
      members: [],
      opencode: {
        model: { providerID: "deepseek", modelID: "deepseek-flash" },
      },
    });
    expect(loadConfig(path).opencode.model).toEqual({
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });
  });

  it("ignores opencode.model entries missing a field or not an object", () => {
    expect(
      loadConfig(
        writeConfig({ members: [], opencode: { model: { providerID: "x" } } }),
      ).opencode.model,
    ).toBeUndefined();
    expect(
      loadConfig(
        writeConfig({ members: [], opencode: { model: "deepseek-chat" } }),
      ).opencode.model,
    ).toBeUndefined();
  });
});
