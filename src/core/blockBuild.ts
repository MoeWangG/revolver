/**
 * 把历史会话抽成 L4 块（turn 级切分，一次跑完可重跑）。
 *
 * 与上一版的区别：**不再"一个会话一个块"**。一个会话内部常混着几件事，
 * 按会话切出来的块目标必然偏（400 条那条最典型）。这里按 m-Mind 的切片 v2 口径逐条判：
 *
 *   1. 只在 **user turn 之前**切（切在助手半句话上，摘要立刻塌）；
 *   2. 规则优先、模型兜底：
 *      - 空闲 ≥30 分钟且当前块 ≥2 轮 → 直接切（人走开了是强切点）；
 *      - 当前块 <400 字 → 不判（短块就是碎片）；
 *      - 当前块 >6000 字 → 直接切（防无限膨胀）；
 *      - 其余才调模型问「这是另一件事吗」，置信度 <0.6 一律不切（宁可块大）。
 *   3. 切点后不足 2 轮不切（避免"顺手问一句"变成一块）；
 *   4. 每段**连续、不重叠**，区间 `[from, covered)` 与 `dialogueOf` 同口径。
 *
 * 成本控制：规则先筛掉绝大多数 turn，只有"块已经够长、且不是明显同话题"的位置才调模型。
 * 全部串行 + 间隔，因为 LM Studio 是单进程推理（并行只会互相拖死）。
 *
 * 重切：`resplit` 会先把该会话的旧块标成 discarded（只追加表不能物理删），再重新切。
 * 失败**显式**：单段失败只记进 `errors` 并丢弃半成品块，不留下没有摘要的幽灵块。
 */
import { DEFAULT_SESSION_CONFIG } from '../types.ts';
import type { ChatMessage } from './sessionHistory.ts';
import type { BlockModelConfig, BlockInsight } from './blockSummary.ts';
import { callBlockModel, summarizeBlock } from './blockSummary.ts';
import {
  applyConfidenceGate,
  buildChunkPrompt,
  parseChunkVerdict,
} from './blockChunker.ts';
import {
  closeBlock,
  discardBlock,
  discardSessionBlocks,
  listBlocks,
  openBlock,
  patchBlock,
} from './blocks.ts';
import { embedTexts } from './embeddings.ts';
import { dialogueOf } from './episode.ts';
import { loadWaker } from './registry.ts';
import { listSessions } from './sessions.ts';

/** 少于这么多条有效对话就整段一块，不问模型（首尾短块合法）。 */
const MIN_TURNS_WITHOUT_JUDGE = 3;
/** 空闲超过这么多分钟是强切点。 */
const IDLE_SPLIT_MINUTES = 30;
/** 当前块小于这么多字，不判（碎片）。600 是实测值：400 会把「长问一句 + 长答一句」判成候选。 */
const MIN_BLOCK_CHARS = 600;
/** 当前块大于这么多字，无条件切（防膨胀）。 */
const MAX_BLOCK_CHARS = 6000;
/** 切点后剩余不足这么多条就不再判。 */
const MIN_REMAINING_TURNS = 2;

export interface BlockSegment {
  from: number;
  covered: number;
}

export interface SegmentStats {
  segments: BlockSegment[];
  cutByRule: number;
  cutByModel: number;
  judgeFailed: number;
}

export interface BuildBlocksResult {
  wakerId: string;
  /** 参与处理的会话数（含跳过）。 */
  sessions: number;
  blocksCreated: number;
  blocksReplaced: number;
  sessionsSkipped: number;
  failed: number;
  cutByRule: number;
  cutByModel: number;
  judgeFailed: number;
  /** 目标聚合：同名目标下有多少块。 */
  goals: Array<{ name: string; blocks: number }>;
  errors: string[];
}

export interface BuildBlocksOptions {
  limit?: number;
  /** 重新切分（丢弃该会话旧块）。不传则已有块直接跳过。 */
  resplit?: boolean;
  /** 只重算摘要、不重切（区间保持不动）。 */
  resummarize?: boolean;
  onProgress?: (line: string) => void;
  gapMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function minutesBetween(a: string, b: string): number {
  const t1 = Date.parse(a);
  const t2 = Date.parse(b);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 0;
  return Math.max(0, (t2 - t1) / 60_000);
}

function charsIn(msgs: ChatMessage[], from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i += 1) n += msgs[i]?.text.length ?? 0;
  return n;
}

export function blockEnabled(wakerId: string): boolean {
  const rec = loadWaker(wakerId);
  if (!rec) return false;
  return (rec.def.session?.block ?? DEFAULT_SESSION_CONFIG.block).enabled;
}

/**
 * 判断一个候选切点是否该切。失败一律**不切**（fail-open），但计入 `judgeFailed`——
 * 静默失败会变成"切块器从某天起再也不切，日志里只有几行 warn"。
 */
async function judgeCut(
  cfg: BlockModelConfig,
  sample: ChatMessage[],
  message: string,
): Promise<{ cut: boolean; degraded: boolean }> {
  const { system, user } = buildChunkPrompt({ blockSample: sample, message });
  const r = await callBlockModel(cfg, system, user, 300);
  if (!r.ok) return { cut: false, degraded: true };
  const v = parseChunkVerdict(r.text);
  if (!v) return { cut: false, degraded: true };
  return { cut: applyConfidenceGate(v, cfg.minConfidence).decision === 'cut', degraded: v.degraded === true };
}

/** 把一个会话的有效对话切成若干连续段。纯规则 + 模型兜底，不落库。 */
export async function segmentSession(
  msgs: ChatMessage[],
  cfg: BlockModelConfig,
  opts: { gapMs?: number; onProgress?: (line: string) => void } = {},
): Promise<SegmentStats> {
  const stats: SegmentStats = { segments: [], cutByRule: 0, cutByModel: 0, judgeFailed: 0 };
  if (msgs.length === 0) return stats;

  if (msgs.length <= MIN_TURNS_WITHOUT_JUDGE) {
    stats.segments.push({ from: 0, covered: msgs.length });
    return stats;
  }

  const bounds: number[] = [0];
  let start = 0;
  const progress = opts.onProgress ?? (() => undefined);
  const gapMs = Math.max(0, opts.gapMs ?? 120);

  for (let i = 1; i < msgs.length; i += 1) {
    const m = msgs[i]!;
    if (m.role !== 'user') continue;
    if (msgs.length - i < MIN_REMAINING_TURNS) break;

    const turns = i - start;
    if (turns < MIN_REMAINING_TURNS) continue;

    const chars = charsIn(msgs, start, i);
    const idle = minutesBetween(msgs[i - 1]!.at, m.at);

    if (idle >= IDLE_SPLIT_MINUTES && turns >= 2) {
      bounds.push(i);
      start = i;
      stats.cutByRule += 1;
      continue;
    }
    if (chars < MIN_BLOCK_CHARS) continue;
    if (chars > MAX_BLOCK_CHARS) {
      bounds.push(i);
      start = i;
      stats.cutByRule += 1;
      continue;
    }

    const sample = msgs.slice(Math.max(start, i - 4), i);
    const verdict = await judgeCut(cfg, sample, m.text);
    if (verdict.degraded) stats.judgeFailed += 1;
    if (verdict.cut) {
      bounds.push(i);
      start = i;
      stats.cutByModel += 1;
      progress(`  切点 @${i}（${chars} 字 / 空闲 ${idle.toFixed(0)}min）`);
    }
    await sleep(gapMs);
  }

  bounds.push(msgs.length);
  const raw: BlockSegment[] = [];
  for (let i = 0; i < bounds.length - 1; i += 1) {
    const from = bounds[i]!;
    const covered = bounds[i + 1]!;
    if (covered > from) raw.push({ from, covered });
  }
  stats.segments = mergeShortSegments(raw, MIN_REMAINING_TURNS + 1);
  return stats;
}

/**
 * 合并过短的**中间段**：切点后只隔两三轮又被切，说明那几轮大概率是插话/追问，
 * 单独成块既没信息量、又白花一次摘要（实测 41 条的会话切出 `[13,15)` 这种 2 条段）。
 *
 * 首段和尾段不合并：首段短是「就聊了两句」，尾段短是「刚开的新事」，都不是碎片。
 */
export function mergeShortSegments(segs: BlockSegment[], minTurns = 3): BlockSegment[] {
  const out: BlockSegment[] = [];
  for (let i = 0; i < segs.length; i += 1) {
    const s = segs[i]!;
    const isLast = i === segs.length - 1;
    if (out.length > 0 && s.covered - s.from < minTurns && !isLast) {
      out[out.length - 1]!.covered = s.covered;
      continue;
    }
    out.push({ ...s });
  }
  return out;
}

function goalStats(wakerId: string): Array<{ name: string; blocks: number }> {
  const m = new Map<string, number>();
  for (const b of listBlocks(wakerId, { limit: 2000 })) {
    const name = b.goalName?.trim() || '未命名目标';
    m.set(name, (m.get(name) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([name, blocks]) => ({ name, blocks }))
    .sort((a, b) => b.blocks - a.blocks);
}

async function writeSegment(
  wakerId: string,
  sessionId: string,
  piSessionId: string,
  msgs: ChatMessage[],
  seg: BlockSegment,
  cfg: BlockModelConfig,
): Promise<BlockInsight> {
  const slice = msgs.slice(seg.from, seg.covered);
  const block = openBlock({ wakerId, sessionId, piSessionId, from: seg.from });
  try {
    const insight = await summarizeBlock(slice, cfg, cfg.summaryChars);
    // 向量失败不影响块本身：留空数组，召回侧跳过（绝不写垃圾向量）
    const vec = (await embedTexts([insight.summary]).catch(() => null))?.[0] ?? [];
    closeBlock(block.id, { covered: seg.covered, summary: insight.summary, vec });
    patchBlock(block.id, { goalName: insight.goalName, deliverables: insight.deliverables });
    return insight;
  } catch (e) {
    // 半成品块必须显式丢弃：留着会变成一个"没有摘要的幽灵块"，下次还会被当成已有块跳过
    discardBlock(block.id);
    throw e;
  }
}

export async function buildBlocksForWaker(
  wakerId: string,
  opts: BuildBlocksOptions = {},
): Promise<BuildBlocksResult> {
  const rec = loadWaker(wakerId);
  if (!rec) throw new Error(`员工不存在：${wakerId}`);
  const cfg = rec.def.session?.block ?? DEFAULT_SESSION_CONFIG.block;
  if (!cfg.enabled) throw new Error(`${wakerId} 关闭了块抽取（session.block.enabled=false）`);

  const limit = Math.max(1, opts.limit ?? 50);
  const gapMs = Math.max(0, opts.gapMs ?? 120);
  const progress = opts.onProgress ?? (() => undefined);

  const sessions = listSessions(wakerId)
    .sort((a, b) => (a.lastActiveAt < b.lastActiveAt ? 1 : a.lastActiveAt > b.lastActiveAt ? -1 : 0))
    .slice(0, limit);

  const result: BuildBlocksResult = {
    wakerId,
    sessions: sessions.length,
    blocksCreated: 0,
    blocksReplaced: 0,
    sessionsSkipped: 0,
    failed: 0,
    cutByRule: 0,
    cutByModel: 0,
    judgeFailed: 0,
    goals: [],
    errors: [],
  };

  for (const s of sessions) {
    const msgs = dialogueOf(wakerId, s.id);
    if (msgs.length < 2) {
      result.sessionsSkipped += 1;
      progress(`跳过《${s.name}》：有效对话只有 ${msgs.length} 条`);
      continue;
    }

    const existing = listBlocks(wakerId, { limit: 2000 }).filter((b) => b.sessionId === s.id);
    if (existing.length && !opts.resplit && !opts.resummarize) {
      result.sessionsSkipped += 1;
      progress(`跳过《${s.name}》：已有 ${existing.length} 块`);
      continue;
    }

    try {
      if (opts.resplit && existing.length) {
        const n = discardSessionBlocks(wakerId, s.id);
        result.blocksReplaced += n;
        progress(`《${s.name}》丢弃旧块 ${n} 个，重新切分`);
      }

      // resummarize：沿用已有区间，只重算摘要
      const segments: BlockSegment[] = opts.resummarize && !opts.resplit && existing.length
        ? existing
            .map((b) => ({ from: b.from, covered: b.covered }))
            .sort((a, b) => a.from - b.from)
        : await segmentSession(msgs, cfg, { gapMs, onProgress: progress }).then((r) => {
            result.cutByRule += r.cutByRule;
            result.cutByModel += r.cutByModel;
            result.judgeFailed += r.judgeFailed;
            return r.segments;
          });

      for (const seg of segments) {
        try {
          await writeSegment(wakerId, s.id, s.piSessionId, msgs, seg, cfg);
          result.blocksCreated += 1;
        } catch (e) {
          result.failed += 1;
          result.errors.push(`《${s.name}》[${seg.from},${seg.covered})：${(e as Error)?.message ?? e}`);
        }
        await sleep(gapMs);
      }
      progress(`《${s.name}》→ ${segments.length} 段`);
    } catch (e) {
      result.failed += 1;
      const msg = (e as Error)?.message ?? String(e);
      result.errors.push(`《${s.name}》：${msg}`);
      progress(`失败《${s.name}》：${msg}`);
      if (/不可用|unloaded|ECONNREFUSED/.test(msg)) break;
    }
  }

  result.goals = goalStats(wakerId);
  return result;
}

/** 批量：对所有启用的 bot 跑一遍。 */
export async function buildBlocksAll(opts: BuildBlocksOptions = {}): Promise<BuildBlocksResult[]> {
  const { loadAllWakers } = await import('./registry.ts');
  const ids = loadAllWakers()
    .filter((w) => w.def.enabled)
    .map((w) => w.def.id);
  const out: BuildBlocksResult[] = [];
  for (const id of ids) out.push(await buildBlocksForWaker(id, opts));
  return out;
}
