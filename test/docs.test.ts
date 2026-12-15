import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from"vitest";

/**
 * 文档契约测试 ——给 Markdown补上代码已有的那道防线。
 *
 * 源码有tsc + vitest，文档什么都没有：写入时偶尔被吃掉的空格会让
 * `/new群聊名` 这种命令悄悄变成用户复制了会失败的字符串，而渲染出来的
 * Markdown看起来完全正常。这里断言"用户会照抄的那些字符串"必须原样
 * 出现，把文档损坏变成测试失败。
 */
const readme = readFileSync("README.md", "utf8");
const changelog = readFileSync("CHANGELOG.md", "utf8");
const example = JSON.parse(readFileSync("group.example.json", "utf8"));
const gitignore = readFileSync(".gitignore", "utf8").split(/\r?\n/);

describe("文档契约", () => {
  it("README 逐字列出每个面板命令", () => {
    const commands = [
      "/help",
"/status",
      "/members",
      "/history [n]",
      "/model @x provider/model",
      "/sessions",
      "/add 序号\\|ses_id [名字]",
      "/rooms",
      "/new 群聊名 [序号…]",
      "/switch 群聊名\\|序号",
      "/reload",
      "/steer @x 文本",
    ];
    const missing = commands.filter((command) => !readme.includes(command));
    // 直接把缺失项列进失败信息——否则"哪条命令没了"还得靠另一个可能同样
    // 被损坏的临时脚本去猜。
    expect(missing, "README 缺少这些命令").toEqual([]);
  });

  it("README 写明每个群聊的历史文件名", () => {
    expect(readme).toContain("group-history.jsonl");
    expect(readme).toContain("group-history.<id>.jsonl");
  });

  it("示例配置是 rooms 结构且能被解析", () => {
    expect(Array.isArray(example.rooms)).toBe(true);
    expect(example.rooms.length).toBeGreaterThan(0);
    const members = example.rooms[0].members;
    expect(members.some((m) => m.type === "human")).toBe(true);
    // opencode / commands 是所有群共享的顶层设置
    expect(example.opencode.baseUrl).toMatch(/^http/);
    expect(typeof example.commands.dsh).toBe("string");
  });

  it("group.json 和所有群聊历史都在 gitignore 里", () => {
    expect(gitignore).toContain("group.json");
    expect(gitignore).toContain("group-history*.jsonl");
  });
});

/**
 *结构检查 —— 把"你在 Typora 里一眼能看出不对"的那类损坏变成断言。
 *
 * 写入被吃掉的空格经常落在表格分隔行（`|---|---|---|`）或代码围栏上：
 *渲染出来整张表塌成普通文本，命令字符串测试管不到这种"字还在、格式
 * 坏了"的情况。上一版 README 的表头分隔行就被吃掉过一次，只能靠人眼回读发现。
 */
describe("文档结构", () => {
  // 仓库里所有 Markdown：README、CHANGELOG，以及 docs/ 下的设计文档与计划。
  const files = [
    "README.md",
    "CHANGELOG.md",
    ...readdirSync("docs", { recursive: true })
      .filter((name) => typeof name === "string" && name.endsWith(".md"))
      .map((name) => `docs/${String(name).replace(/\\/g,"/")}`),
  ];

  /** 单行内的列数：转义的 `\|` 是内容，不算分隔符。 */
  const columns = (row: string): number =>
    row.replace(/\\\|/g, "").split("|").length;

  it("覆盖仓库里所有 Markdown 文件（glob没匹配到时测试会空转）", () => {
    expect(files).toContain("README.md");
    expect(files).toContain("CHANGELOG.md");
    expect(files.some((f) => f.includes("2026-12-12-webui-design"))).toBe(
      true,
    );
    expect(files.length).toBeGreaterThanOrEqual(5);
  });

  it("每个 Markdown 表格都有分隔行，且各行列数与表头一致", () => {
for (const file of files) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      let rows: number[] = [];

      const flush = () => {
        if (rows.length >= 2) {
          const header = rows[0]!;
          const separator = rows[1]!;
          expect(
            lines[separator],
            `${file}:${separator + 1} 表头下缺少 |---| 分隔行`,
          ).toMatch(/^\|[\s:|-]+\|$/);

          const want = columns(lines[header]!);
          for (const index of rows) {
            expect(
              columns(lines[index]!),
              `${file}:${index + 1} 列数与表头不一致`,
            ).toBe(want);
          }
        }
        rows = [];
      };

      lines.forEach((line, index) => {
        if (line.startsWith("|")) rows.push(index);
        else if (line.trim() !== "") flush();
      });
      flush();
    }
  });

  it("代码围栏成对闭合", () => {
    for (const file of files) {
      const fences = readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.startsWith("```")).length;
      expect(fences % 2, `${file} 有未闭合的代码围栏（共 ${fences} 个）`).toBe(
        0,
      );
    }
  });
});

/**
 * 静态资源的结构检查 —— Markdown有表格/围栏那套，HTML 和 CSS 没有编译器，
 * 写入被吃掉的空格会让引用悄悄失效而页面只是"白屏"。
 */
describe("静态资源", () => {
  const html = readFileSync("public/index.html", "utf8");
  const css = readFileSync("public/style.css", "utf8");

  it("入口页挂了根节点、样式和打包产物", () => {
    expect(html).toContain('<div id="root">');
    expect(html).toContain('href="/style.css"');
    expect(html).toContain('src="/app.js"');
  });

  it("CSS花括号配平（吃掉一个括号就会吞掉后面的全部规则）", () => {
    const open = (css.match(/\{/g) ?? []).length;
const close = (css.match(/\}/g) ?? []).length;
    expect(open).toBeGreaterThan(0);
    expect(close).toBe(open);
  });
});
