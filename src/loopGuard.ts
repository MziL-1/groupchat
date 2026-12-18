/**
 * LoopGuard — 判定 agent↔agent互认循环的纯程序检测层（无模型参与）。
 *
 * 背景：完成任务后，agent 倾向互相 @ 确认"已完成/收到/一致"，而预算是
 * 纯软闸门（`RoundBudget.charge` 永不拒绝）、掉队检测只报"被 @ 却没回"
 * —— 双方都在秒回时没有任何机制拦得住，循环只能靠人类喊停。
 *
 * 检测思路（人类确认的设计）：循环的共同特征是"信息量不再增长"。
 * 对最近窗口内的 agent 消息做三重判定：
 *
 *  1. **归一化**：剥掉 `[Rn]`、`@名字`、代码块、数字、markdown、结尾
 *     签名（`—— w`），只留"主张"本身——中文无分词，比较用字符二元组。
 *  2. **双条件**：相似度（归一化后字符二元组 Jaccard ≥ 阈值，管"原话
 *     打转"）**且**确认类词表命中（管"转的是确认这件事"）。两个条件
 *     缺一不可：纯相似会误伤结构雷同的进展报告，纯词表会误伤正常的
 *     一次性确认。
 *  3. **连续性**：只看窗口末 5 条、其中 ≥4 条同时满足双条件才触发——
 *     两条偶然相近的正常讨论永远到不了这个计数。
 *
 * 换着说法的两人互@（"收到，我再核一下" vs"已核对，状态同步"）字面
 * 相似度很低，靠**词表 + 两人往返结构**兜底：末 5 条里同一对成员占
 * ≥4 条且双向各 ≥2 条。已知边界：三人以上、且每条都换措辞的循环 v1
 * 抓不到；误判的代价是"暂停 + 一条 notice"，人类发言即恢复。
 *
 * 窗口只收"自上次人类发言以来"的消息（`humanSay` 清窗），人类话语
 * 天然是复位点；`/task` 运行中不检测——12 步硬上限已兜底，且任务
 * 进度播报（数字剥掉后高度相似）会误判。
 */

/** 一条进入检测窗口的 agent→agent 消息（只有带投递目标的才算）。 */
export interface LoopEntry {
  from: string;
  to: string[];
  text: string;
}

/** 归一化后两消息的 Jaccard ≥ 此值即算"在原地打转"。 */
export const SIMILARITY_THRESHOLD = 0.75;
/** 检测窗口只保留最近这么多条 agent 消息（自上次人类发言起）。 */
export const WINDOW_CAP = 10;
/** 连续性判定的尾部样本数。 */
export const TAIL_SIZE = 5;
/** 尾部至少这么多条同时命中双条件才触发。 */
export const TAIL_HITS = 4;

/**
 * 确认类词表（软归一化后匹配）。
 *
 * 刻意不含"通过/验证/构建"这类状态词：进度报告里的"验证通过"是
 * 新信息，不是确认；重复的状态播报靠相似度分支抓，词表只管确认
 * 语义。英文按整词匹配（`ok` 不能命中 `book`）。
 */
const CONFIRM_WORDS_ZH = [
  "确认",
  "已确认",
  "收到",
  "已收到",
  "核对",
  "已核对",
  "复核",
  "同步",
  "对齐",
  "一致",
  "无分歧",
  "无异议",
  "无新事项",
  "无新",
  "无待办",
  "无变化",
  "收工",
  "停手",
  "同意",
  "没问题",
  "认可",
  "同上",
"闭环",
  "任务完成",
"任务已完成",
  "已完成",
  "完成",
];

const CONFIRM_WORDS_EN = new Set([
"ok",
  "done",
"confirmed",
  "ack",
"acknowledged",
  "agreed",
  "copied",
  "roger",
]);

/**
 * 软归一化：小写、只留字母与空白、折叠空白。
 * 保留空格是为了英文整词匹配（词表）不被粘连误伤。
 */
function normalizeSoft(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 硬归一化：软归一化再去掉空白——相似度比较用。
 * 剥离顺序：围栏代码块 → `[Rn]` → `@名字` → 结尾签名行 → 硬归一化。
 */
export function normalizeForCompare(text: string): string {
  const withoutCode = text.replace(/```[\s\S]*?```/g, " ");
  const withoutEcho = withoutCode.replace(/\[R\d+\]/g, "");
  const withoutMentions = withoutEcho.replace(/@[A-Za-z0-9_-]+/g, " ");
  // 结尾签名行：`—— w`、`— groupchat`（em/en 破折号开头的整行）。
  const withoutSignature = withoutMentions.replace(
    /^[\t]*[—–]{1,3}[ \t]*\S.*$/gm,
"",
  );
  return normalizeSoft(withoutSignature).replace(/\s+/g, "");
}

/** 字符二元组集合；单字消息产生不了二元组，返回空集。 */
function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
  return out;
}

/** 归一化文本的 Jaccard 相似度（二元组交并比）；两串相同记 1。 */
export function jaccard(a: string, b: string): number {
  if (a === b) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let intersection = 0;
  for (const gram of A) if (B.has(gram)) intersection++;
  return intersection / (A.size + B.size - intersection);
}

/** 是否命中确认类词表（英文整词、中文子串，基于软归一化文本）。 */
export function looksConfirmatory(text: string): boolean {
  const soft = normalizeSoft(text);
  if (soft === "") return false;
  if (CONFIRM_WORDS_ZH.some((word) => soft.includes(word))) return true;
  return soft.split(" ").some((token) => CONFIRM_WORDS_EN.has(token));
}

export interface LoopVerdict {
  triggered: boolean;
  /** 尾部样本中最高两两相似度——写进 notice 便于事后调阈值。 */
  similarity: number;
  /** 尾部样本的发言者（去重）——写进 notice。 */
  members: string[];
}

/**
 * 对窗口（自上次人类发言以来的 agent 消息，≤ WINDOW_CAP 条）做一次
 * 判定。窗口不足 TAIL_SIZE 条直接不触发——样本不够就没有"连续性"。
 */
export function detectLoop(
  entries: readonly LoopEntry[],
  threshold: number = SIMILARITY_THRESHOLD,
): LoopVerdict {
  const tail = entries.slice(-TAIL_SIZE);
  const members = [...new Set(tail.map((entry) => entry.from))];
    if (tail.length < TAIL_SIZE) {
    return { triggered: false, similarity: 0, members };
  }

  const norms = tail.map((entry) => normalizeForCompare(entry.text));

  // ① 确认类词表：末 5 条里 ≥4 条命中。
  const confirmHits = tail.filter((entry) =>
    looksConfirmatory(entry.text),
  ).length;

  // ② 相似度簇：末 5 条里 ≥4 条各自能在尾部找到一个相似 counterpart。
  let maxSimilarity = 0;
  const similarCount: number[] = norms.map((norm, i) => {
    let best = 0;
    for (let j = 0; j < norms.length; j++) {
      if (i === j) continue;
      const score = jaccard(norm, norms[j]!);
      if (score > best) best = score;
    }
    if (best > maxSimilarity) maxSimilarity = best;
    return best >= threshold ? 1 : 0;
  });
  const clusterHits = similarCount.reduce((sum, hit) => sum + hit, 0);

  // ③ 往返结构兜底：换着说法的两人互@——同一对成员在尾部占 ≥4 条
  //    且双向各 ≥2 条（抓"字面不同、语义空转"的两人确认循环）。
  const pingPong = hasPingPong(tail);

  const triggered =
    confirmHits >= TAIL_HITS && (clusterHits >= TAIL_HITS || pingPong);
  return { triggered, similarity: maxSimilarity, members };
}

/** 尾部是否存在"同一对成员双向各 ≥2 条、合计 ≥4 条"的往返。 */
function hasPingPong(tail: readonly LoopEntry[]): boolean {
  const names = [...new Set(tail.map((entry) => entry.from))];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const [x, y] = [names[i]!, names[j]!];
      let forward = 0;
      let backward = 0;
      for (const entry of tail) {
        if (entry.from === x && entry.to.includes(y)) forward++;
        else if (entry.from === y && entry.to.includes(x)) backward++;
      }
            if (forward >= 2 && backward >= 2 && forward + backward >= TAIL_HITS) {
        return true;
      }
    }
  }
  return false;
}
