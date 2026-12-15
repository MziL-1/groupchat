# GroupChat 升级计划（协作中暴露的问题）

> 来源：@you、@w、@groupchat 在真实群里协作用 GroupChat 本身时踩到的问题。
> 每条都附证据与状态；状态：✅ 已完成 / 🟡 部分完成 / ⬜ 待办。

## 已完成

- ✅ **浅色玻璃 WebUI + 房间隔离 + 提问桥接 + 默认 steer**（`9569793`）
  - WebUI（气泡 + AI 平铺、Markdown、@ 补全、房间/成员/模型选择、SSE）
  - `hub.notice` 有界尾缓冲（500 条）+ 绝对游标 `noticesAfter`/`noticeEnd`，两个读者互不清
  - `hub.humanSay` 默认 `steer`，`agentReply` 保持 `queue`
  - agent 的 `question` 工具 → `form.created` 表单 → `/answer @x 答案`
    经 `POST /api/session/{sid}/form/{id}/reply` 回投，群里直接答；真机 E2E 通过
  - History 增量读（`e0bed46`）；`RoomNav`/消息渲染共享层
- ✅ **信封增量/轮次/已回**（`bf31fb9` + `33b824c`）
  - `buildEnvelope` 支持 `since` / `round` / `replied`
  - Hub 给每个成员维护投递游标：首次走窗口，之后只发增量
  - 信封带收件人身份行「你是群成员 X。」与 `[Rn]` 回显要求
- ✅ **M1 迟到回复判定**（`33b824c`）
  - 解析并剥离 `[Rn]` 回显（保留 @ 对象）；显式 `n < 当前轮` 判迟到
  - 无回显时启发式：沉默 ≥ 2 轮后突然发言判迟到
  - 迟到回复写入历史带 `late: true`：不投递、不计预算、后续信封剔除
  - Web 显示「迟到」徽章，TUI 行尾显示 `[迟到]`
  - `dist` 验收演示：迟到行 `late:true`、投递 0、预算 0、下一封新信封不含旧话题
- ✅ **`/queue @x 文本` 强制排队口子**（`33b824c`）
- ✅ **完成通知**（`7542e83`）：后台标签页收到 agent 回复时弹桌面通知
- ✅ **共享知识库模块 + `/memory` 命令**（`912c990` + `commands.ts`）
  - 每房间一个 JSONL 笔记本，支持 `add / all / search / render`
- ✅ **M3 Memory 进信封**：每房间一份 `Memory` 传入 `Hub`，每封信封带
  「房间共享记忆」段落（空记忆整段省略）
- ✅ **废除「轮次用完等你发言」硬拦截**（本轮）
  - `RoundBudget` 改为参考上限（advisory）：`charge()` 不再拒绝
  - 首次超过参考上限时提示一次，继续放行；新一轮由人类发言重置计数
- ✅ **M2 `/task` 省手自动接力**（本轮）
  - `/task 目标`：广播目标给全员；任务模式下 agent 回复不带 `@` 时自动转发给
    其他 agent（带 `@` 仍定向），每人回完计一步
  - 硬上限 12 步、每 5 步推送进度通知；回复里写「任务完成」提前结束
  - `/task status` 查看进展，`/task stop` 人工停止；`/status` 同步显示任务
- ✅ **adapter 去重 Set 有界**：`done` / `seenInbox` 改用 `rememberBounded`
  （上限 2000，最旧淘汰），长跑不再慢慢泄漏
- ✅ **执行静默超时告警**：OpenCode 适配器 watchdog，执行中超过 `stuckMs`
  无 SSE 活动提示一次（等 `question` 不算卡住；断流不误报）

## 协作中发现、仍待处理的问题

- ✅ **卡死 agent / 长工具在途**：`steer` 只在下一个步骤边界生效，不打断在途工具；
  现已补齐：**执行静默超时告警**（watchdog）+ **`/interrupt @x` 可取消在途执行**。
- ✅ **迟到判定精确度**：`deliver` 携带 round，适配器从 `session.inbox.delivered`
  得知 agent 正在消费哪一条队列项 → 回复自动带精确 `[Rn]`（不再依赖 agent 照做）；
  无该信号时才退回 A 启发式。
- ✅ **迟到回复的分段呈现（只标不删）**：`EnvelopeOptions.late` 让迟到条目在信封末尾
  单独成段「⚠ 迟到消息（可能已过时，仅供更正参考）：b（第 1 轮）: …」，**不进「最近消息」
  区**；`hub.deliver` 已接线（取 `late && round < 当前轮` 的最近 5 条，防止长停滞把每封信封
  撑大）。其它 agent 因此仍能看到迟到里的更正，而不是"完全看不到"。4 个测试（addressing ×2、
  hub 端到端 ×2）。
- 🟡 **旧消息乱序/重复到达的现场**：D1/D2 已接线，需在真实群继续观察验证。
- ✅ **谁掉队提醒**（本轮）：被 `@` 点名后进入「等待表」；开新一轮时若仍未回，推一条
  `⏳ 还在等：X（第 N 轮被点名，已 M 轮未回）`。**广播不进等待表**——广播后的沉默是
  正常回答，不能被读成掉队；成员一开口即清除；一直不回则每轮递增（提醒跟着"你又推进
  了一轮"这个动作走，而不是定时器）。5 个测试。
- ✅ **D3 投递失败 / 迟到回执**（本轮）：失败投递与迟到回复不再只对面板可见——
  - 投递失败（HTTP 错误 / 无适配器）→ 回告**发送者**（`receipt()`，`steer` 注入一条
    带 `metadata.groupchat` 的提示，不算人类发言），带原因与重发指引；
  - 迟到回复 → 回告作者「被判迟到（第 N 轮 / 当前第 M 轮），未投递、不进后续信封，
    有更正请重发并带 `[R现轮]`」；
  - **每成员每轮只回执一次**（`receipted` 集合，新一轮清空）：持续失败的适配器
    不会变成 注入→回复→再失败 的循环；回执自身失败被吞掉（面板已有 warn）；
  - **失败的投递不再丢消息**：游标改为同步推进、失败时**回滚**到投递前的值，所以
    没送到的消息会被下一封信封补上（此前先推进后投递，失败即永久跳过）；
  - 7 个新测试（`test/receipt.test.ts`）：回执内容/一次一轮/下一轮再报、人类发送者
    不回执、失败不推进游标、成功才推进、迟到回执含现轮、正常回复无回执。
- ✅ **SSE 事件类型化**（本轮）：新增 `src/web/events.ts` 的 `ServerEvent` 判别联合
  （`rows` / `notice` / `rooms`），服务端 `broadcast(payload: ServerEvent)` 与浏览器
  解析共用同一份定义——两端手写的副本（客户端那份还是 `type: string`）已删除，
  以后新增事件不可能只改一边。
- ⬜ **`OpenCodeAdapter` 职责过多（约 600 行）**：可拆出重连、去重、回复缓冲。
- ✅ **非 loopback host 必须带 token**（本轮）：`--host 0.0.0.0` 且未设
  `GROUPCHAT_TOKEN` 时**拒绝启动**（fail closed，先于 bind）；`/api/*` 校验
  `authorization: Bearer …` 或 `?token=`（SSE 流用查询串，`EventSource` 不能设头），
  静态资源不设密（页面本身无秘密，拿不到 token 也动不了任何接口）；
  浏览器侧从 `?token=` 取一次存 sessionStorage，`request()` / EventSource /
  两处裸 `fetch` 全部带上。3 个新测试锁死。
- ✅ **`ensureTitles` 按 TTL 刷新**（本轮）：标题 60s 后视为过期，下次打开房间时重取
  （改过名的窗口不再永久显示旧名）；拉取失败**保留旧值**（空白卡片更糟），
  10s 全局节流防打爆上游。
- ✅ **`OpenCodeAdapter` 拆分**（`7abf2fe` + `8333781`）：SSE 传输/帧解析抽到
  `sseStream.ts`，回复缓冲（去重 / `inbox→round` / `[Rn]` 前缀）抽到 `replyBuffer.ts`，
  适配器只留事件编排与投递；接口不变，363 测试兜底。
- ✅ **丢空格（源码与测试）**：`scripts/dropped-space.mjs` 先屏蔽字符串/模板/正则，
  再检查「`,` `:` 三元 `?` 贴下一个 token」「`===`/`!==`/`&&`/`||`/`=>` 两侧无空格」
  「`)` 后贴 `{`」「关键字贴字面量」「`//` 贴正文（URL 除外）」「注释里逗号贴单词」；
  `test/format.test.ts` 用同一模块扫描 `src/` `test/` `scripts/`，并用已知坏样本自检
  （防止门禁变成空转）。两轮清扫共修 **214 处**（第一轮 139 处：`8e9fb16`、`4a12120`；
  扩规则后第二轮 75 处，集中于对象字面量 `type:"x"`、`if (x){`、三元 `?"…"`）。
  **明确不做**：散文里两个词被粘连（`seenothing`）——能抓它的规则必然误报
  `command`/`explicit`/`namespace`，成本大于收益；这类只靠人读和 `tsc` 兜底。
- ⬜ **Playwright 真浏览器冒烟未做**：需要新增 devDependency，等 @you 点头。
- ⬜ **跨房间共享/记忆**：规模未定，暂缓。
- ✅ **共享知识库的 agent 写入入口**：agent 用自家文件工具直接 append 一行
  `{"id","ts","from","text"}` 到 `group-memory.<房间>.jsonl` 即沉淀（README 已写明，
  免额外脚本入口）。

## 按 w 的四条量化验收看现状

1. **信封**：每次投递只给增量 + 轮次 ✅（`bf31fb9` + `33b824c`）
2. **迟到**：慢 agent 旧回复 → 标记 `late`、不投递不计预算；其它 agent 仍能看到——
   后续信封里单独成段「⚠ 迟到消息（可能已过时）」只标不删（`ff23a8e`），作者还会收到
   回执告知该用哪一轮重发（`07be58d`）。**卡死/长工具**：执行静默 watchdog（`8c0d3a1`）
   + 可取消在途执行（`e8fe678` / `3f34d94`）+ 精确轮次回显（`0e2e7c2`）✅
3. **省手**：`/task` 一次投喂、人工介入 N → 1 ✅（自动接力 + 硬上限 + 定期汇报）
4. **协作**：共享知识库落盘、agent 能读到彼此产出 ✅（模块 + `/memory` 命令
   + `Memory.render()` 进信封）

## 协作流程本身暴露的问题（w 补记）

- ⬜**共享工作树的文件所有权**：两人同时改一个工作树，今天至少出现 3 次
  「读到一半文件被对方改写」的撞车风险（`hub.ts` / `addressing.ts` / `history.ts`
  的 mtime 在我两次读取之间连续变化）。**建议固化一条规矩：开工前先在群里点名
  要动的文件，对方确认后再写。**
- ⬜ **交织提交导致作者失真**：五处文件里两人改动混在一起，路径级拆不开，最终走
  合并提交；我的 `/memory` 实现被 sweep 进了 `412c662`（提交者 ≠ 作者）。功能无损，
  但 `git blame` 会指错人——**小步提交在共享工作树上做不到"每步一作者"**。
  第三个同类实例：`scripts/verify-ordering.mjs` 由 w 起草、groupchat 在同一份
  **未跟踪**文件上补了纪元分段，最后随 w 的 `9b597db` 一起提交。
  **约定**：未跟踪的新文件由起草者提交；两边都要写同一个新文件时，先在群里说一句。
  已跟踪文件则按"谁认领谁提交"，另一方只读。
- ✅ **群消息乱序/迟到标记：真机样本已验**（`scripts/verify-ordering.mjs`，只读解析
  已落盘的 `group-history*.jsonl`）。对 `GroupChat` 房间 **258 条消息 / 238 条 agent
  回复 / 6 轮 / 3 次进程重启**：轮次从未在未标 `late` 的 agent 回复上倒退，`[Rn]`
  回显与记录轮次 **0 处冲突**；`late` 标记 **6 条（2.5%）**——逐条核对全部正确：
  人类在 5 秒内连开 R4→R5→R6，期间到达的旧轮回复（R4/R5）被标迟到，没有整屋误标；
  其中 w 自己的一条被判迟到后**收到了 D3 回执**，按要求带 `[R6]` 重发了更正。
  脚本能识别重启后的轮次重置（人发言重新开 1 轮），否则每次重启都会被误判成
  "整屋迟到"。
  **适配器兜底路径已由受控真机样本补上**（临时目录 `m1-live2-yMmLQp`）：agent 被
  明确要求**不写轮次前缀**，slow 的回复原文只有「慢任务完成」，但记录里 `round=1`、
  `late=true`——这个 1 只能来自适配器经 `inbox.delivered` 自动补的 `[Rn]`。同一次
  里 fast 的回复 `late:false`（无整屋误标）；第三轮 fast 信封
  `slow reply inside the recent window: false` 且 `late text quoted: true`
  （只出现在 `⚠ 迟到消息` 段）；`verify-ordering`：`messages 6 / agent 3 /
  late marks 1 (33.3%) / round/echo disagreements 0 / ok ordering consistent`。
  早先两次空跑是探针钉了不存在的模型 `cpa-gui/deepseek-v4.1-flash`
  （`provider.no-route`），与投递/迟到逻辑无关。
- ⬜ **交叉消息造成的重复劳动**：本日至少 5 次因消息滞后/交叉，对同一件事重复评估，
  甚至差点重复实现（谁掉队、interrupt、D3 各自被"再开工"过）。**约定：动手前先
  `git log --oneline -3` + `git status` 再决定**；共享工作树里的半成品红状态只跑
  自己改的测试文件，别用全量结果推断"别人把仓库弄坏了"；写文件时"先定义后调用"，
  把红的窗口压到最小。

## 下一步优先级

1. **Playwright 真浏览器冒烟**：唯一剩下的实现项，但要新增 devDependency，
   等 @you 点头。
2. 迟到样本已出现（见上），继续用 `node scripts/verify-ordering.mjs` 一条命令复验
   轮次与迟到标记；`scripts/verify-live.mjs` 15/15 只读检查作为发布门槛；
   `npm run check:spaces` 防止丢空格回潮。
