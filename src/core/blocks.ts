/**
 * L4 块（turns block）——「一段时间在聊同一件事」的最小记忆单元。
 *
 * 解决什么：现在的记忆容器是 session —— 一句话该进哪个会话要靠路由判定，判错就是
 * 「它忘了刚才」；而 bot 的 cron / todo / group 是离散 run，跨 run 之间根本没有容器。
 * 改成以块为单位后，L3 目标靠**聚合块**得到、召回靠**块**命中，session 只负责承载原文。
 *
 * 与 session 的关系（关键取舍，别改错）：
 *  - 前置判定「这是新块」时开新 pi session（`openNewChamber`），所以**通常 1 块 = 1 session**；
 *  - 但 pi 的 JSONL 只追加、带 parentId 链，判错时**搬不走已经写下的 turn**。
 *    所以块的 id 独立于 sessionId，用 `[from, covered)` 表示它在会话里的区间；
 *    一个 session 允许在事后被切成多个逻辑块（m-Mind 的 `chunk_boundaries` 同思路）。
 *  - `from` / `covered` 的口径与 `episode.dialogueOf` 一致：只数有效对话
 *    （user/assistant、非空、非流程噪声）。两边口径一旦不同，游标就会错位——
 *    这是把 `cardCovered` 与 `episodeCovered` 分开放的原因，这里沿用同一条规矩。
 *
 * 可见性：L3/L4 **恒为私有**（`visibility: 'private'`）。字段显式写出来而不是靠默认值，
 * 是为了将来要放开时只改这一处，而不是漏了某个过滤条件就把别人的记忆串进来。
 *
 * 存储：JSONL 追加写，读时按 `id` 合并（后写覆盖）。不做原地改写——
 * 块会被后台反复补摘要/向量/目标归属，原地改写一旦写坏整张表就没了。
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { BLOCKS_FILE, DATA_DIR } from './paths.ts';

/**
 * `discarded` = 重切时被替换掉的旧块。
 *
 * 只追加的表不能物理删除，但"旧的一会话一块"必须能被 turn 级切块取代——
 * 用一个显式状态标记，读侧默认过滤，排查时仍能翻出来对比。
 */
export type BlockStatus = 'open' | 'closed' | 'discarded';

export interface Block {
  id: string;
  /** 归属员工。**召回只在这个 wakerId 内进行**——这是 L3/L4 不共享的落点。 */
  wakerId: string;
  /** 所属 L3 目标（定义共享、实例分 bot）。空 = 还没分类，后台补；判错只错一段。 */
  goalId?: string;
  /**
   * 目标的人类可读名（≤12 字）。
   *
   * 为什么先有它而不是直接有 `goalId`：目标清单（`goals.json`）还没建，
   * 现在让模型给一个短句，页面先能按它分组；等清单建好再映射成稳定 id。
   * 判错只影响一个块的分组，不会污染清单本身。
   */
  goalName?: string;
  /** 物理容器：平台会话 id。 */
  sessionId: string;
  /** pi 的会话 id，用来定位 JSONL 原文。 */
  piSessionId: string;
  /** 有效对话区间 [from, covered)，与 `dialogueOf` 同口径。 */
  from: number;
  covered: number;
  status: BlockStatus;
  /** 块摘要（≤200 字）：给人看、给 L3 聚合、给召回做兜底文本。 */
  summary?: string;
  /**
   * 摘要向量。embed 不可用时为空数组，召回侧自动跳过——
   * **绝不写 hash 兜底向量**（那批垃圾永远搜不到，外部还看不出来）。
   */
  vec: number[];
  /** 这一步产出了什么（页面 block5 的入口）。 */
  deliverables?: string[];
  createdAt: string;
  closedAt?: string;
  visibility: 'private';
}

interface StoredRow {
  id?: string;
  wakerId?: string;
  goalId?: string;
  goalName?: string;
  sessionId?: string;
  piSessionId?: string;
  from?: number;
  covered?: number;
  status?: string;
  summary?: string;
  vec?: number[];
  deliverables?: string[];
  createdAt?: string;
  closedAt?: string;
}

function ensureFile(): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(BLOCKS_FILE)) appendFileSync(BLOCKS_FILE, '', 'utf-8');
}

function parseRow(line: string): Block | null {
  try {
    const r = JSON.parse(line) as StoredRow;
    if (!r || typeof r !== 'object') return null;
    const id = String(r.id ?? '');
    const wakerId = String(r.wakerId ?? '');
    if (!id || !wakerId) return null;
    return {
      id,
      wakerId,
      goalId: typeof r.goalId === 'string' && r.goalId ? r.goalId : undefined,
      goalName: typeof r.goalName === 'string' && r.goalName ? r.goalName : undefined,
      sessionId: String(r.sessionId ?? ''),
      piSessionId: String(r.piSessionId ?? ''),
      from: Number.isFinite(r.from) ? Number(r.from) : 0,
      covered: Number.isFinite(r.covered) ? Number(r.covered) : 0,
      status: r.status === 'discarded' ? 'discarded' : r.status === 'closed' ? 'closed' : 'open',
      summary: typeof r.summary === 'string' && r.summary ? r.summary : undefined,
      vec: Array.isArray(r.vec) ? r.vec.filter((n): n is number => typeof n === 'number') : [],
      deliverables: Array.isArray(r.deliverables)
        ? r.deliverables.filter((x): x is string => typeof x === 'string')
        : undefined,
      createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
      closedAt: typeof r.closedAt === 'string' && r.closedAt ? r.closedAt : undefined,
      visibility: 'private',
    };
  } catch {
    // 单行坏了不能拖垮整张表：坏行跳过，其余照常读。
    return null;
  }
}

/** 读全表：按 id 合并，后写覆盖先写。 */
export function readBlocks(): Block[] {
  ensureFile();
  let raw = '';
  try {
    raw = readFileSync(BLOCKS_FILE, 'utf-8');
  } catch {
    return [];
  }
  const byId = new Map<string, Block>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const b = parseRow(line);
    if (b) byId.set(b.id, b);
  }
  return [...byId.values()];
}

function appendRecord(b: Block): void {
  ensureFile();
  appendFileSync(BLOCKS_FILE, `${JSON.stringify(b)}\n`, 'utf-8');
}

export function getBlock(blockId: string): Block | null {
  return readBlocks().find((b) => b.id === blockId) ?? null;
}

/**
 * 列出某员工的块。**必须带 wakerId**：跨 bot 召回不共享 L3/L4，
 * 这里少一个过滤就会把别人的记忆混进来（多租户最容易犯的错）。
 */
export function listBlocks(
  wakerId: string,
  opts: { status?: BlockStatus; goalId?: string; limit?: number } = {},
): Block[] {
  return readBlocks()
    .filter((b) => b.wakerId === wakerId)
    // 默认不返回 discarded：被重切替换掉的旧块只留档，不参与展示与召回
    .filter((b) => (opts.status ? b.status === opts.status : b.status !== 'discarded'))
    .filter((b) => (opts.goalId ? b.goalId === opts.goalId : true))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    .slice(0, opts.limit ?? 200);
}

/** 当前还没定稿的块。正常情况下同一员工只有一个（同时只在一件事上）。 */
export function findOpenBlock(wakerId: string): Block | null {
  return listBlocks(wakerId, { status: 'open', limit: 1 })[0] ?? null;
}

/** 开新块。同一 session 已有 open 块时直接复用它，避免重复开。 */
export function openBlock(input: {
  wakerId: string;
  sessionId: string;
  piSessionId: string;
  from?: number;
  goalId?: string;
}): Block {
  const from = Math.max(0, input.from ?? 0);
  const cur = findOpenBlock(input.wakerId);
  // 复用条件必须带区间：同一会话被切成多段时，每段是独立的块
  if (cur && cur.sessionId === input.sessionId && cur.from === from) return cur;
  const created: Block = {
    id: randomUUID().slice(0, 8),
    wakerId: input.wakerId,
    goalId: input.goalId,
    sessionId: input.sessionId,
    piSessionId: input.piSessionId,
    from,
    covered: from,
    status: 'open',
    vec: [],
    createdAt: new Date().toISOString(),
    visibility: 'private',
  };
  appendRecord(created);
  return created;
}

/** 局部更新块（补目标归属、摘要、向量、交付物）。追加写，不做原地改。 */
export function patchBlock(
  blockId: string,
  patch: Partial<Pick<Block, 'goalId' | 'goalName' | 'summary' | 'vec' | 'covered' | 'deliverables'>>,
): Block | null {
  const cur = getBlock(blockId);
  if (!cur) return null;
  const next: Block = { ...cur, ...patch };
  appendRecord(next);
  return next;
}

/**
 * 关块。**幂等**：已关闭的块再关一次只补摘要/向量，不重置 `closedAt`——
 * 后台会反复补摘要（先规则抽取、后模型重摘），每次都刷新时间会让"块什么时候结束"失真。
 */
export function closeBlock(
  blockId: string,
  input: { covered?: number; summary?: string; vec?: number[] } = {},
): Block | null {
  const cur = getBlock(blockId);
  if (!cur) return null;
  const next: Block = {
    ...cur,
    status: 'closed',
    covered: Math.max(cur.covered, input.covered ?? cur.covered),
    summary: input.summary ?? cur.summary,
    vec: input.vec ?? cur.vec,
  };
  next.closedAt = cur.closedAt ?? new Date().toISOString();
  appendRecord(next);
  return next;
}

/**
 * 「判 new → 起新 session」的落地点：关掉该员工当前的 open 块，再为新 session 开一块。
 *
 * 调用方必须先 `createSession` / `openNewChamber`，因为块的 `sessionId` / `piSessionId`
 * 是新建出来的。同 session 内的逻辑切块（事后兜底）不走这里——那种情况要保留原会话，
 * 只用 `openBlock(from=...)` 起一个新区间，否则会把整块关掉。
 */
export function rotateBlock(input: {
  wakerId: string;
  sessionId: string;
  piSessionId: string;
  /** 旧块截止到第几条有效对话（调用方用 `dialogueOf` 数）。 */
  prevCovered?: number;
  /** 新块起点；通常等于 prevCovered，保证首尾相接不重叠。 */
  from?: number;
}): { closed: Block | null; opened: Block } {
  const prev = findOpenBlock(input.wakerId);
  let closed: Block | null = null;
  if (prev && prev.sessionId !== input.sessionId) {
    closed = closeBlock(prev.id, { covered: input.prevCovered ?? prev.covered });
  }
  const opened = openBlock({
    wakerId: input.wakerId,
    sessionId: input.sessionId,
    piSessionId: input.piSessionId,
    from: input.from ?? input.prevCovered ?? 0,
  });
  return { closed, opened };
}

/** 把单个块标记为 discarded（半成品块失败时用，避免留下没有摘要的幽灵块）。 */
export function discardBlock(blockId: string): boolean {
  const cur = getBlock(blockId);
  if (!cur) return false;
  appendRecord({ ...cur, status: 'discarded' });
  return true;
}

/**
 * 把某个会话的现有块全部标记为 discarded。
 *
 * 只追加的表不能物理删除，但"一会话一块"的旧结果必须能被 turn 级切块取代。
 * 标记而不是删除，是为了排查时还能对比"切前/切后"。
 */
export function discardSessionBlocks(wakerId: string, sessionId: string): number {
  const rows = readBlocks().filter(
    (b) => b.wakerId === wakerId && b.sessionId === sessionId && b.status !== 'discarded',
  );
  for (const b of rows) appendRecord({ ...b, status: 'discarded' });
  return rows.length;
}

/** 区间标签，日志与界面共用同一口径。 */
export function blockRange(b: Pick<Block, 'from' | 'covered'>): string {
  return `[${b.from}, ${b.covered})`;
}
