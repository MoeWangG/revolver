/**
 * 块摘要（L4 → L3 的抽取）。
 *
 * 一个块摘要要同时回答三件事，所以只调一次模型、只出一段 JSON：
 *  1. `summary`    —— 这段在做什么、结论是什么、停在哪（给人和召回看）；
 *  2. `goal_name`  —— 这件事的目标短句（页面按它分组；目标清单建好后再映射成 id）；
 *  3. `deliverables` —— 明确产出了什么（块5 交付物的唯一来源）。
 *
 * 三条硬约束：
 *  - **失败必须显式**：解析不了就抛错，绝不返回一个空摘要冒充成功——否则库里会攒一批
 *    "看不见的问题块"（和记忆嵌入写 hash 向量同一种病）。
 *  - **模型先探活**：LM Studio 会在内存压力下把 26B 卸掉，请求回 `{"error":"Model is unloaded."}`。
 *    这里检测到就自动 `lms load` 再重试一次；仍失败才抛，且错误原样带出去。
 *  - **上下文有预算**：gemma 的 context 是 16384，长会话必须头尾裁。头 3 条保背景，
 *    其余从尾部往前填——摘一段长对话时，"最近发生了什么"比"中间说了什么"更重要。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SessionConfig } from '../types.ts';
import type { ChatMessage } from './sessionHistory.ts';
import { clipHeadTail, extractJsonObject } from './blockChunker.ts';

const execFileAsync = promisify(execFile);

export type BlockModelConfig = SessionConfig['block'];

export interface BlockInsight {
  /** ≤ `summaryChars` 字。 */
  summary: string;
  /** 目标短句，≤12 字；拿不到就空串。 */
  goalName: string;
  /** 显式产物，每项一句话；纯讨论时是空数组。 */
  deliverables: string[];
}

/** 摘要送模型的字符预算。gemma context 16384 token，中文约 1 字 1 token，留足余量。 */
const SUMMARY_CHAR_BUDGET = 12000;

/**
 * 头 3 条保背景 + 从尾部填满预算。
 * 超过预算时不均匀抽样：长对话的结论和停点都在尾部，中间过程对"这段在做什么"价值最低。
 */
export function fitForSummary(messages: ChatMessage[], budget = SUMMARY_CHAR_BUDGET): ChatMessage[] {
  const items = messages.map((m) => ({ ...m, text: clipHeadTail(m.text, 600, 600) }));
  const head = items.slice(0, 3);
  let used = head.reduce((n, m) => n + m.text.length, 0);
  const tail: ChatMessage[] = [];
  for (let i = items.length - 1; i >= head.length; i -= 1) {
    const m = items[i]!;
    if (used + m.text.length > budget) break;
    tail.unshift(m);
    used += m.text.length;
  }
  return [...head, ...tail];
}

export function buildBlockPrompt(messages: ChatMessage[], maxChars = 200): { system: string; user: string } {
  const system = [
    '你在给一段对话写「块卡片」。只输出一个 JSON 对象，不要代码块、不要解释、不要前后缀。',
    '',
    '要求：',
    '1. summary：这段在做什么、已得出的结论、停在哪；只写结论不复述过程；专名（产品名/项目名/技术名/地名）原样保留；',
    '2. goal_name：这件事的目标，不超过 20 个字；不要用「复盘 / 计划 / 评估 / 讨论」这类分类词，要写具体目标；',
    '3. deliverables：明确产出的东西（文件、报告、方案、结论、链接），每项一句话；纯讨论、没有产出就给空数组，不要编。',
  ].join('\n');

  const lines = fitForSummary(messages).map(
    (m) => `${m.role === 'user' ? '用户' : '助手'}：${m.text.replace(/\s+/g, ' ')}`,
  );

  const user = [
    `把下面这段对话整理成块卡片，summary 不超过 ${maxChars} 字：`,
    '{"summary":"…","goal_name":"…","deliverables":["…"]}',
    '',
    '对话：',
    ...lines,
  ].join('\n');

  return { system, user };
}

/** 解析模型输出。返回 null 表示不可用（调用方必须当失败处理，不能当空摘要）。 */
export function parseBlockInsight(raw: string, maxChars = 200): BlockInsight | null {
  const json = extractJsonObject(raw);
  if (!json) return null;
  try {
    const obj = JSON.parse(json) as {
      summary?: unknown;
      goal_name?: unknown;
      goalName?: unknown;
      deliverables?: unknown;
    };
    const summary = String(obj.summary ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!summary) return null;
    const goalRaw = typeof obj.goal_name === 'string' ? obj.goal_name : typeof obj.goalName === 'string' ? obj.goalName : '';
    const deliverables = Array.isArray(obj.deliverables)
      ? obj.deliverables
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.replace(/\s+/g, ' ').trim().slice(0, 80))
          .filter(Boolean)
          .slice(0, 5)
      : [];
    return {
      summary: summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary,
      goalName: cleanGoalName(goalRaw),
      deliverables,
    };
  } catch {
    return null;
  }
}

/**
 * 目标名是**标签**，不是句子：去掉模型偶尔带上的书名号、结尾标点，
 * 截断也只截到 20 字——12 字会把「完成高度近视 AI 眼镜」这种正常目标切掉半句。
 */
function cleanGoalName(raw: string): string {
  const s = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[《「『【]+/, '')
    .replace(/[》」』】。，、；：！？…\s]+$/, '')
    .trim();
  return s.slice(0, 20);
}

export interface ModelReply {
  ok: boolean;
  text: string;
  error?: string;
}

/** 模块级"模型已就绪"标记：探活一次就够，不要每个块都 ping 一遍。 */
let modelReady = false;

/** 供测试与 CLI 复位（例如用户手动卸载模型后）。 */
export function resetModelReady(): void {
  modelReady = false;
}

/**
 * 调一次切块模型。导出给判决器（`blockBuild` 的 turn 级切分）复用同一套调用与错误语义，
 * 避免"一个地方超时 60s、另一个地方 30s"这种口径漂移。
 */
export async function callBlockModel(
  cfg: BlockModelConfig,
  system: string,
  user: string,
  maxTokens: number,
): Promise<ModelReply> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const r = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0,
        max_tokens: maxTokens,
      }),
      signal: ctrl.signal,
    });
    const text = await r.text();
    if (!r.ok) return { ok: false, text: '', error: `HTTP ${r.status} ${text.slice(0, 200)}` };
    let data: { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>; error?: { message?: string } };
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      return { ok: false, text: '', error: `响应不是 JSON：${text.slice(0, 160)}` };
    }
    if (data.error?.message) return { ok: false, text: '', error: data.error.message };
    const msg = data.choices?.[0]?.message;
    const out = (msg?.content?.trim() || msg?.reasoning_content?.trim() || '').trim();
    return out ? { ok: true, text: out } : { ok: false, text: '', error: '模型返回空内容' };
  } catch (e) {
    return { ok: false, text: '', error: (e as Error)?.message ?? String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 模型探活。被卸载时自动 `lms load` 一次再重试；仍不可用就抛，把原因原样带出去。
 *
 * 为什么要自动 load：26B 在 32GB 机器上会被 LM Studio 在内存压力下卸掉，
 * 而"卸载"的表现是 600ms 返回 400 + 空内容——不诊断就像"模型不会出 JSON"。
 */
export async function ensureBlockModel(cfg: BlockModelConfig, force = false): Promise<void> {
  if (modelReady && !force) return;
  const ping = await callBlockModel(cfg, '你是探活助手。', 'ping', 4);
  if (ping.ok) {
    modelReady = true;
    return;
  }
  if (/unloaded/i.test(ping.error ?? '')) {
    try {
      await execFileAsync(
        'lms',
        ['load', cfg.model, '--gpu', 'max', '--context-length', '16384', '-y'],
        { timeout: 180_000 },
      );
    } catch (e) {
      throw new Error(`模型 ${cfg.model} 已卸载，自动加载失败：${(e as Error)?.message ?? e}`);
    }
    const again = await callBlockModel(cfg, '你是探活助手。', 'ping', 4);
    if (again.ok) {
      modelReady = true;
      return;
    }
    throw new Error(`模型 ${cfg.model} 加载后仍不可用：${again.error}`);
  }
  throw new Error(`模型 ${cfg.model} 不可用：${ping.error}`);
}

/** 对一段对话做摘要。失败抛错，**不返回空摘要**。 */
export async function summarizeBlock(
  messages: ChatMessage[],
  cfg: BlockModelConfig,
  maxChars = 200,
): Promise<BlockInsight> {
  await ensureBlockModel(cfg);
  const { system, user } = buildBlockPrompt(messages, maxChars);
  // 600：给 thinking 留余量；200 会被思考段吃光，content 为空
  const reply = await callBlockModel(cfg, system, user, 600);
  if (!reply.ok) throw new Error(reply.error ?? '模型调用失败');
  const parsed = parseBlockInsight(reply.text, maxChars);
  if (!parsed) throw new Error(`输出无法解析：${reply.text.slice(0, 160)}`);
  return parsed;
}
