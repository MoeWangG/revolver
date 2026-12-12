/**
 * 切块判决（纯函数层）。
 *
 * 只做两件事：**把判决输入压成一段提示词**、**把模型输出解析成结构化判决**。
 * 调模型、落库、开新 session 都在调用方（`blocks.ts` / 渠道层），所以这一层可以单测，
 * 也可以在探针里用真实样本批量验证——不达标就换模型，不用改业务代码。
 *
 * 口径来自 m-Mind 的切片 v2（`07-chunking-v2.md`），但只取其中能在本机跑的部分：
 *  - 判断窗口只给「当前块最近内容」+「新这句话」，不喂整块（26B 模型吃不下，也没必要）；
 *  - `minConfidence` 以下一律 continue（**宁可块大，不要碎片**）；
 *  - 解析失败记为 `degraded`，由调用方记账并继续——**不能静默当成 continue 还不留痕**，
 *    那会变成"切块器从某天起再也不切，日志里只有几行 warn"（这正是最典型的静默坏）。
 */
import type { ChatMessage } from './sessionHistory.ts';

export type ChunkDecision = 'cut' | 'continue';

export interface ChunkVerdict {
  decision: ChunkDecision;
  /** 0~1。低于 `minConfidence` 时调用方应把 decision 拉回 continue。 */
  confidence: number;
  reason: string;
  /** 新的一件事的短句概括（≤10 字），只作 goalRouter 的线索，不直接当目标名。 */
  goalHint?: string;
  /**
   * 输出不可解析、只能靠正则猜出来的判决。
   * 调用方**必须**把这种判决记账（`degraded: true`），否则切块器坏了没人知道。
   */
  degraded?: boolean;
}

/** 低于它当 continue。m-Mind 实测 0.6：再低会把「顺手问一句」切成碎片。 */
export const MIN_CHUNK_CONFIDENCE = 0.6;

/** 单条消息进窗口的长度（头尾各一份，中间省略并显式标注）。 */
const CLIP_HEAD = 1000;
const CLIP_TAIL = 1000;

/** 超长文本保留头尾、中间显式标注省略——静默截断会让模型以为话说到这里就完了。 */
export function clipHeadTail(text: string, head = CLIP_HEAD, tail = CLIP_TAIL): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= head + tail) return s;
  const omitted = s.length - head - tail;
  return `${s.slice(0, head)} [[省略 ${omitted} 字]] ${s.slice(-tail)}`;
}

export interface ChunkPromptInput {
  /** 当前块最近几轮对话（通常取最后 2~4 条）。 */
  blockSample?: ChatMessage[];
  /** 用户新说的这句话。 */
  message: string;
}

export function buildChunkPrompt(input: ChunkPromptInput): { system: string; user: string } {
  const system = [
    '你是对话切块器。判断「用户新这句话」是不是开始了另一件事，从而应该在这里切一个新块。',
    '',
    '切（cut）：',
    '- 明确换了对象：换项目、换人、换话题；',
    '- 明确说「不聊这个了」「换个话题」；',
    '- 上一件事已收尾，这句是全新的目标。',
    '',
    '不切（continue）：',
    '- 同一件事的追问、补充、纠错、换说法；',
    '- 接着上一个结论往下推进；',
    '- 只是顺口一问（时间/天气/确认），没有独立的长期目标。',
    '',
    '拿不准一律 continue：块大一点还能靠召回救回来，切碎了上下文就断了。',
    '只输出一个 JSON 对象，不要代码块、不要解释、不要前后缀。',
  ].join('\n');

  const lines = (input.blockSample ?? [])
    .filter((m) => m.text.trim())
    .slice(-4)
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${clipHeadTail(m.text)}`);

  const user = [
    '【当前块最近内容】',
    lines.length ? lines.join('\n') : '（这是第一句，还没有上下文）',
    '',
    '【用户新这句话】',
    clipHeadTail(input.message),
    '',
    '请输出：',
    '{"decision":"cut 或 continue","confidence":0到1的小数,"reason":"不超过30字","goal_hint":"若为新的一件事，用不超过10个字概括"}',
  ].join('\n');

  return { system, user };
}

/** 去掉 ```json 围栏与前后废话，取出第一个看起来完整的 JSON 对象。 */
export function extractJsonObject(raw: string): string | null {
  const s = String(raw ?? '').replace(/```(?:json)?/gi, '').trim();
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function normalizeDecision(v: unknown): ChunkDecision | null {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'cut' || s === 'new' || s === 'new_topic' || s === 'split') return 'cut';
  if (s === 'continue' || s === 'same' || s === 'merge') return 'continue';
  return null;
}

/**
 * 解析模型输出。返回 `null` 表示连正则都救不回来（调用方当 continue 并记账）。
 *
 * 正常路径是 JSON；正则兜底只为了"模型多写了一句解释但把 cut/continue 写在里面"这种情况。
 * 兜底成功也要带 `degraded: true`——它不是正常判决，不能和正常判决混在一个统计里。
 */
export function parseChunkVerdict(raw: string): ChunkVerdict | null {
  const json = extractJsonObject(raw);
  if (json) {
    try {
      const obj = JSON.parse(json) as {
        decision?: unknown;
        confidence?: unknown;
        reason?: unknown;
        goal_hint?: unknown;
        goalHint?: unknown;
      };
      const decision = normalizeDecision(obj.decision);
      if (decision) {
        const conf = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence) ? clamp01(obj.confidence) : 0.5;
        const hint = typeof obj.goal_hint === 'string' ? obj.goal_hint : typeof obj.goalHint === 'string' ? obj.goalHint : '';
        return {
          decision,
          confidence: conf,
          reason: String(obj.reason ?? '').slice(0, 60),
          goalHint: hint.trim() ? hint.trim().slice(0, 20) : undefined,
        };
      }
    } catch {
      /* 落到正则兜底 */
    }
  }

  const m = String(raw ?? '').match(/\b(cut|continue|new_topic|new|same)\b/i);
  const decision = m ? normalizeDecision(m[1]) : null;
  if (!decision) return null;
  return {
    decision,
    // 兜底判决给低于阈值的置信度：正常调用方会把它拉回 continue，只留一条 degraded 记账。
    confidence: 0.5,
    reason: '输出非 JSON，按正则兜底',
    degraded: true,
  };
}

/**
 * 把判决按阈值收敛成最终动作。低于阈值的 cut 一律降为 continue。
 * 单独抽出来是为了让单测只测这一条规则，不用碰模型。
 */
export function applyConfidenceGate(
  verdict: ChunkVerdict,
  minConfidence = MIN_CHUNK_CONFIDENCE,
): ChunkVerdict {
  if (verdict.decision === 'cut' && verdict.confidence < minConfidence) {
    return {
      ...verdict,
      decision: 'continue',
      reason: `${verdict.reason}（置信度 ${verdict.confidence.toFixed(2)} < ${minConfidence}，按 continue）`,
    };
  }
  return verdict;
}
