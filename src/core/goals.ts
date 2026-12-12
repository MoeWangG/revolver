/**
 * L3 目标清单（`data/goals.json`）。
 *
 * 为什么必须有清单：块摘要会给每个块**现写**一个目标名，20 个块就有 20 个名字——
 * 页面按名字分组等于没分组。m-Mind 的教训是三次自动聚类都失败（P@5 只有 47%），
 * 最后改成"分类到固定清单"：判错只错一段，清单本身稳定。
 *
 * 这里做两件事：
 *  1. `consolidateGoals()`：把库里所有 goalName 用**一次**模型调用归并成清单（同义合并，
 *     不同的事不合并）。别名必须原样来自输入，防止模型编造不存在的目标。
 *  2. `applyGoals()`：按清单回填每个块的 `goalId` + 规范名 `goalName`。
 *
 * 清单是**全局共享**的（目标定义跨 bot 一致），但块本身仍按 bot 私有。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { GOALS_FILE } from './paths.ts';
import type { Block } from './blocks.ts';
import { listBlocks, patchBlock } from './blocks.ts';
import type { BlockModelConfig } from './blockSummary.ts';
import { callBlockModel, ensureBlockModel } from './blockSummary.ts';
import { extractJsonObject } from './blockChunker.ts';
import { loadAllWakers } from './registry.ts';

export interface Goal {
  /** 稳定标识（由规范名 slug 而来）。 */
  id: string;
  /** 规范名（≤20 字）。 */
  name: string;
  /** 历史说法：块上原来写的 goalName，全部原样保留，方便追溯。 */
  aliases: string[];
}

export function slugOf(name: string): string {
  const s = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || 'goal';
}

export function loadGoals(): Goal[] {
  if (!existsSync(GOALS_FILE)) return [];
  try {
    const parsed = JSON.parse(readFileSync(GOALS_FILE, 'utf-8')) as Goal[];
    return Array.isArray(parsed)
      ? parsed.filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string')
      : [];
  } catch {
    return [];
  }
}

export function saveGoals(list: Goal[]): void {
  writeFileSync(GOALS_FILE, `${JSON.stringify(list, null, 2)}\n`, 'utf-8');
}

/** 全部块（跨 bot），去重后按 wakerId 归组用。 */
function allBlocks(): Block[] {
  return loadAllWakers().flatMap((w) => listBlocks(w.def.id, { limit: 2000 }));
}

export function buildGoalPrompt(names: string[]): { system: string; user: string } {
  const system = [
    '你把一批工作目标短句合并成一份稳定清单。只输出一个 JSON 对象，不要代码块、不要解释。',
    '',
    '规则：',
    '1. 同一件事的不同说法合成一条；不同的事**不要**合并；',
    '2. 每个目标 2–20 字，写具体目标，禁止用「复盘 / 计划 / 评估 / 讨论 / 整理」这类分类词；',
    '3. aliases 必须**原样**来自输入列表，不许编造；',
    '4. **只合并确实是同一件事的说法**；不是同一件就各自保留一条，不要为了减少数量硬凑。',
  ].join('\n');
  const user = [
    '目标短句列表：',
    ...names.map((n, i) => `${i + 1}. ${n}`),
    '',
    '输出：{"goals":[{"name":"规范名","aliases":["输入里的原句"]}]}',
  ].join('\n');
  return { system, user };
}

export interface ConsolidateResult {
  goals: Goal[];
  blocksUpdated: number;
  /** 没能归入任何目标的块名（保留原样，不硬塞）。 */
  unmatched: string[];
}

/** 解析归并结果；aliases 只接受输入里出现过的原句。 */
export function parseGoalMerge(raw: string, names: string[]): Goal[] | null {
  const json = extractJsonObject(raw);
  if (!json) return null;
  try {
    const obj = JSON.parse(json) as { goals?: Array<{ name?: unknown; aliases?: unknown }> };
    if (!Array.isArray(obj.goals)) return null;
    const allowed = new Set(names);
    const out: Goal[] = [];
    const usedIds = new Set<string>();
    for (const g of obj.goals) {
      const name = String(g?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 20);
      if (!name) continue;
      const aliases = Array.isArray(g?.aliases)
        ? g.aliases
            .filter((x): x is string => typeof x === 'string' && allowed.has(x.trim()))
            .map((x) => x.trim())
        : [];
      // 规范名本身也算一种说法，允许它同时出现在 aliases 里
      if (allowed.has(name) && !aliases.includes(name)) aliases.push(name);
      let id = slugOf(name);
      let n = 2;
      while (usedIds.has(id)) id = `${slugOf(name)}-${n++}`;
      usedIds.add(id);
      out.push({ id, name, aliases });
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

/** 按清单回填每个块的 goalId 与规范名。 */
export function applyGoals(goals: Goal[]): { updated: number; unmatched: string[] } {
  const byAlias = new Map<string, Goal>();
  for (const g of goals) {
    byAlias.set(g.name, g);
    for (const a of g.aliases) byAlias.set(a, g);
  }
  let updated = 0;
  const unmatched: string[] = [];
  for (const b of allBlocks()) {
    const name = b.goalName?.trim();
    if (!name) continue;
    const g = byAlias.get(name);
    if (!g) {
      unmatched.push(name);
      continue;
    }
    if (b.goalId !== g.id || b.goalName !== g.name) {
      patchBlock(b.id, { goalId: g.id, goalName: g.name });
      updated += 1;
    }
  }
  return { updated, unmatched };
}

/**
 * 归并一次：读库里所有 goalName → 一次模型调用 → 写 goals.json → 回填块。
 * `keepExisting` 时把已有清单也喂给模型，避免每次重跑目标名漂移。
 */
export async function consolidateGoals(opts: {
  cfg: BlockModelConfig;
  onProgress?: (line: string) => void;
}): Promise<ConsolidateResult> {
  const progress = opts.onProgress ?? (() => undefined);
  const blocks = allBlocks();
  const names = [...new Set(blocks.map((b) => b.goalName?.trim()).filter((x): x is string => Boolean(x)))];
  if (!names.length) {
    return { goals: loadGoals(), blocksUpdated: 0, unmatched: [] };
  }

  const existing = loadGoals();
  const input = [...new Set([...existing.map((g) => g.name), ...names])];
  progress(`待归并目标名 ${input.length} 个（已有清单 ${existing.length} 条）`);

  // 一次喂 162 个名字 → 要求输出几十条 JSON：26B 在 180s 内也跑不完（实测连续两次 abort）。
  // 改成分批，每批只做"批内同义合并"，跨批不强行归并——大多数目标确实是不同的事，
  // 硬压成十几条只会错，而错的目标名比多几条清单更糟。
  const mergeCfg = { ...opts.cfg, timeoutMs: Math.max(opts.cfg.timeoutMs, 120_000) };
  await ensureBlockModel(mergeCfg);

  // 每批 15 个：30 个名字的输出会超过 max_tokens 被截断成半截 JSON（实测 5/6 批失败）。
  // 批小一点、多跑几轮，比"截断后静默丢一批"便宜。
  const batches: string[][] = [];
  for (let i = 0; i < input.length; i += 15) batches.push(input.slice(i, i + 15));

  const perBatch: Goal[] = [];
  let failedBatches = 0;
  for (const [i, batch] of batches.entries()) {
    const { system, user } = buildGoalPrompt(batch);
    const reply = await callBlockModel(mergeCfg, system, user, 1200);
    if (!reply.ok) {
      failedBatches += 1;
      progress(`  第 ${i + 1}/${batches.length} 批失败：${reply.error ?? '无响应'}`);
      continue;
    }
    const got = parseGoalMerge(reply.text, batch);
    if (!got) {
      failedBatches += 1;
      progress(`  第 ${i + 1}/${batches.length} 批输出无法解析`);
      continue;
    }
    perBatch.push(...got);
    progress(`  第 ${i + 1}/${batches.length} 批：${batch.length} 个名字 → ${got.length} 条`);
  }

  if (!perBatch.length) {
    throw new Error(`目标归并全部失败（${failedBatches}/${batches.length} 批），清单未改动`);
  }

  // 跨批同名合并 aliases（不改变语义，只去重）
  const byName = new Map<string, Goal>();
  for (const g of perBatch) {
    const cur = byName.get(g.name);
    if (cur) cur.aliases = [...new Set([...cur.aliases, ...g.aliases])];
    else byName.set(g.name, { ...g, aliases: [...g.aliases] });
  }
  const merged = [...byName.values()];

  saveGoals(merged);
  const applied = applyGoals(merged);
  progress(`清单 ${merged.length} 条；回填块 ${applied.updated} 个；未归类 ${applied.unmatched.length} 个`);
  return { goals: merged, blocksUpdated: applied.updated, unmatched: applied.unmatched };
}

/** 按清单给一个块找规范名（在线判 new 时用）。找不到就返回 null，让调用方保留原名字。 */
export function matchGoal(goalName: string): Goal | null {
  const name = goalName.trim();
  if (!name) return null;
  for (const g of loadGoals()) {
    if (g.name === name || g.aliases.includes(name)) return g;
  }
  return null;
}
