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

    expect(config.maxTurns).toBe(5);
    expect(config.contextHistoryCount).toBe(10);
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
});
