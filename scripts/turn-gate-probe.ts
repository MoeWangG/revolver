#!/usr/bin/env node
/**
 * 回归探针：把"这句话和当前会话**上一条机器回复**比对"当成切话题的闸门，
 * 用历史真实数据看它会不会比现在少打扰。
 *
 * 数据源：`data/decisions.jsonl`（route + ask + answer 的闭环）+ pi 会话 jsonl（原文）。
 * 标签来源：用户在飞书询问卡上的点击——`candidate` = 想切（正例），
 * `stay` / `none` = 不想切（负例）。这只是一种代理标签，不是绝对的真值。
 *
 * 判定模型：laya，走 `/v1/systemone`，两选一（same = 接得上 / new = 另一件事）。
 * 与生产里 `topicArbiter.buildSystemOneRequest` 同一套回包格式，只是问题换成二分类。
 *
 * 用法：
 *   node --experimental-strip-types scripts/turn-gate-probe.ts
 *   node --experimental-strip-types scripts/turn-gate-probe.ts --model laya --json
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DATA_DIR = process.env.WAKER_DATA ?? 'data';
const DECISIONS = join(DATA_DIR, 'decisions.jsonl');
const SESSIONS_DIR = join(process.env.PI_HOME ?? join(homedir(), '.pi'), 'agent', 'sessions');

const argv = process.argv.slice(2);
const pick = (flag: string, dflt: string): string => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt;
};
const MODEL = pick('--model', 'laya');
const BASE = pick('--base', 'http://127.0.0.1:1234/v1');
const API = pick('--api', 'systemone') as 'systemone' | 'chat';
const JSON_OUT = argv.includes('--json');

/**
 * 输入预算。
 *
 * laya 是编码器，**物理 batch 上限很小**：实测 state 超过约 220 字（586 token）直接
 * HTTP 500 `input is too large to process`。生产里 `MAX_STATE_CHARS` 也是 220，
 * 所以这里必须按同一个预算截断，否则测出来的不是模型能力而是接口报错。
 *
 * 对话模型没这个限制，可以喂完整一点的上一条回复。
 */
const REPLY_CHARS = API === 'systemone' ? 110 : 500;
const MSG_CHARS = API === 'systemone' ? 55 : 180;

interface Evt {
  evt: 'route' | 'ask' | 'answer' | 'final';
  id: string;
  at: string;
  wakerId?: string;
  message?: string;
  active?: { id: string; name?: string };
  [k: string]: unknown;
}

interface Turn {
  ts: number;
  role: 'user' | 'assistant';
  text: string;
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c): c is { type?: string; text?: string } => Boolean(c) && typeof c === 'object')
    .filter((c) => (c.type ?? 'text') === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n')
    .trim();
};

/** 按 pi 会话 id 定位 jsonl（文件名 `<ts>_<piSessionId>.jsonl`，散落在各 project 子目录里）。 */
function findSessionFile(piSessionId: string): string | null {
  if (!existsSync(SESSIONS_DIR)) return null;
  const suffix = `_${piSessionId}.jsonl`;
  let best: { path: string; mtime: number } | null = null;
  for (const sub of readdirSync(SESSIONS_DIR)) {
    const dir = join(SESSIONS_DIR, sub);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(suffix)) continue;
      const p = join(dir, f);
      try {
        const mtime = statSync(p).mtimeMs;
        if (!best || mtime > best.mtime) best = { path: p, mtime };
      } catch {
        /* 跳过 */
      }
    }
  }
  return best?.path ?? null;
}

/** 读出会话里所有带时间戳的消息（只看 user / assistant 的纯文本）。 */
function readTurns(file: string): Turn[] {
  const out: Turn[] = [];
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    let e: { type?: string; timestamp?: string; message?: { role?: string; content?: unknown } };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type !== 'message') continue;
    const role = e.message?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const text = textOf(e.message?.content);
    if (!text) continue;
    const ts = Date.parse(String(e.timestamp ?? ''));
    if (!Number.isFinite(ts)) continue;
    out.push({ ts, role, text });
  }
  return out;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

interface ProbeAnswer {
  choice: string;
  probs?: Record<string, number>;
  ms: number;
  error?: string;
}

const CRITERIA = {
  same: '接着上一条回复继续同一件事：追问细节、补充条件、回答刚才的问题、让我继续做',
  new: '开始了另一件事：换了对象或目标，或原来那件事已经收尾',
};

/** laya：`/v1/systemone` 只回概率，不回文本。 */
async function askSystemOne(state: string): Promise<ProbeAnswer> {
  const t0 = Date.now();
  try {
    const r = await fetch(`${BASE}/systemone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        state,
        questions: {
          where: {
            type: 'choice',
            instructions: '用户新这句话，是在接上一条回复，还是开始了另一件事？',
            criteria: CRITERIA,
          },
        },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return { choice: '(failed)', ms: Date.now() - t0, error: `HTTP ${r.status} ${(await r.text()).slice(0, 80)}` };
    const data = (await r.json()) as {
      answers?: Record<string, { choice?: string; probabilities?: Record<string, number> }>;
    };
    const where = data.answers?.where;
    if (!where?.choice) return { choice: '(failed)', ms: Date.now() - t0, error: 'no-choice' };
    return { choice: String(where.choice), probs: where.probabilities, ms: Date.now() - t0 };
  } catch (e) {
    return { choice: '(failed)', ms: Date.now() - t0, error: (e as Error)?.message ?? String(e) };
  }
}

/** 对话模型：`/v1/chat/completions`，要求只吐 SAME / NEW 一个词。 */
async function askChat(state: string): Promise<ProbeAnswer> {
  const system = [
    '你在判断一段连续对话有没有换话题。',
    '只看「上一条回复」和「用户新消息」两段。',
    '',
    'SAME = 这句话是在接上一条回复：追问、补充、纠错、回答刚才的问题、让对方继续做；',
    'NEW  = 这句话开始了另一件事：换了对象或目标，或上一件事已经收尾。',
    '明确说「换个话题」「不聊这个了」一定是 NEW。拿不准就 SAME（少切一次比误开新话题便宜）。',
    '',
    '只输出一个词：SAME 或 NEW。',
  ].join('\n');
  const t0 = Date.now();
  const body = JSON.stringify({
    model: MODEL,
    temperature: 0,
    max_tokens: 8,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: state },
    ],
  });
  let lastErr = '';
  // LM Studio 会在空闲后卸载模型（400 "Model is unloaded."），重发即可 JIT 重新加载。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const r = await fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) {
        lastErr = `HTTP ${r.status} ${(await r.text()).replace(/\s+/g, ' ').slice(0, 100)}`;
        await new Promise((res) => setTimeout(res, 1500));
        continue;
      }
      const data = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const raw = String(data.choices?.[0]?.message?.content ?? '');
      const hits = [...raw.matchAll(/\b(SAME|NEW)\b/gi)];
      if (!hits.length) {
        lastErr = `unparsed: ${raw.slice(0, 60)}`;
        continue;
      }
      return { choice: hits[hits.length - 1]![1]!.toLowerCase(), ms: Date.now() - t0 };
    } catch (e) {
      lastErr = (e as Error)?.message ?? String(e);
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
  return { choice: '(failed)', ms: Date.now() - t0, error: lastErr };
}

const askLaya = (state: string): Promise<ProbeAnswer> =>
  API === 'chat' ? askChat(state) : askSystemOne(state);

const groups = new Map<string, Evt[]>();
for (const line of readFileSync(DECISIONS, 'utf-8').split('\n')) {
  if (!line.trim()) continue;
  let e: Evt;
  try {
    e = JSON.parse(line) as Evt;
  } catch {
    continue;
  }
  if (!e?.id || !e?.evt) continue;
  const list = groups.get(e.id) ?? [];
  list.push(e);
  groups.set(e.id, list);
}

interface Sample {
  at: string;
  wakerId: string;
  sid: string;
  message: string;
  label: 'want-switch' | 'no-switch';
  answerKind: string;
  proposed: string;
  lastReply: string | null;
  replyAt: string | null;
}

const samples: Sample[] = [];
for (const g of groups.values()) {
  const route = g.find((e) => e.evt === 'route');
  const ask = g.find((e) => e.evt === 'ask');
  const answer = g.find((e) => e.evt === 'answer');
  if (!route || !ask || !answer) continue;
  const wakerId = String(route.wakerId ?? '');
  const sid = String(route.active?.id ?? '');
  if (!wakerId || !sid) continue;
  const kind = String(answer.kind ?? '');
  const label: Sample['label'] = kind === 'candidate' ? 'want-switch' : 'no-switch';

  // 决策发生在"这句话发出去之前"，所以只能取时间早于 route.at 的最后一条 assistant 消息。
  let lastReply: string | null = null;
  let replyAt: string | null = null;
  const piId = `waker-${wakerId}${sid === 'default' ? '' : `-${sid}`}`;
  const file = findSessionFile(piId);
  if (file) {
    const cut = Date.parse(route.at);
    const turns = readTurns(file).filter((t) => t.ts <= cut);
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]!.role === 'assistant') {
        lastReply = turns[i]!.text;
        replyAt = new Date(turns[i]!.ts).toISOString();
        break;
      }
    }
  }
  samples.push({
    at: route.at,
    wakerId,
    sid,
    message: String(route.message ?? ''),
    label,
    answerKind: kind,
    proposed: String((ask as unknown as { proposed?: string }).proposed ?? '?'),
    lastReply,
    replyAt,
  });
}

const results: Array<Sample & { choice: string; probs?: Record<string, number>; ms: number; error?: string }> = [];
for (const s of samples) {
  if (!s.lastReply) {
    results.push({ ...s, choice: '(no-reply)', ms: 0 });
    continue;
  }
  const state =
    `上一条回复：${clip(s.lastReply.replace(/\s+/g, ' '), REPLY_CHARS)}\n` +
    `用户新消息：${clip(s.message.replace(/\s+/g, ' '), MSG_CHARS)}`;
  const r = await askLaya(state);
  results.push({ ...s, ...r });
}

const usable = results.filter((r) => r.choice === 'same' || r.choice === 'new');
const pos = usable.filter((r) => r.label === 'want-switch');
const neg = usable.filter((r) => r.label === 'no-switch');
const pct = (n: number, d: number): string => (d ? `${((n / d) * 100).toFixed(0)}%` : '-');

const summary = {
  samples: samples.length,
  missingReply: results.filter((r) => r.choice === '(no-reply)').length,
  failed: results.filter((r) => r.choice === '(failed)').length,
  usable: usable.length,
  // 负例：用户不想切。闸门说 same = 成功拦下这次打扰。
  negative_suppressed: neg.filter((r) => r.choice === 'same').length,
  negative_total: neg.length,
  negativeSuppressRate: pct(neg.filter((r) => r.choice === 'same').length, neg.length),
  // 正例：用户点了某个候选（想切）。闸门说 new = 放行，still ask。
  positive_kept: pos.filter((r) => r.choice === 'new').length,
  positive_total: pos.length,
  positiveKeepRate: pct(pos.filter((r) => r.choice === 'new').length, pos.length),
  medianMs: (() => {
    const a = usable.map((r) => r.ms).sort((x, y) => x - y);
    return a.length ? a[Math.floor(a.length / 2)] : undefined;
  })(),
};

if (JSON_OUT) {
  console.log(JSON.stringify({ summary, results }, null, 2));
} else {
  console.log(`样本 ${summary.samples}（缺上一条回复 ${summary.missingReply}，调用失败 ${summary.failed}）`);
  console.log(
    `负例（用户没切）${summary.negative_total} 条：laya 判"接得上"从而拦下打扰 ${summary.negative_suppressed} 条（${summary.negativeSuppressRate}）`,
  );
  console.log(
    `正例（用户想切）${summary.positive_total} 条：laya 判"另一件事"从而放行 ${summary.positive_kept} 条（${summary.positiveKeepRate}）`,
  );
  console.log(`laya 延迟中位 ${summary.medianMs ?? '-'}ms`);
  console.log('\n明细（新 → 旧）：');
  for (const r of [...results].reverse()) {
    const tag = r.label === 'want-switch' ? '想切' : '不切';
    const prob = r.probs ? ` p=${Number(r.probs.same ?? 0).toFixed(2)}` : '';
    console.log(
      `${r.at.slice(0, 16)} ${tag} ${String(r.answerKind).padEnd(9)} laya=${r.choice.padEnd(9)}${prob} 「${r.message.replace(/\s+/g, ' ').slice(0, 34)}」`,
    );
  }
}
