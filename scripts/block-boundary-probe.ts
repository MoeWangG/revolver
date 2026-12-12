/**
 * 切块判决的模型标定探针。
 *
 * 为什么必须先标定：切块器解析失败会退回 continue——**等于永远不切块**，
 * 而日志里只是几行 warn，属于最典型的静默坏。所以在写业务编排之前，
 * 先用真实会话数据跑一遍，确认这个模型能不能稳定给出 JSON 判决。
 *
 * 样本是**粗标注**，不是 m-Mind 那种人工 golden set：
 *  - 正样本（期望 continue）：同一会话里相邻的两条 user 消息（中间隔着 assistant）；
 *  - 负样本（期望 cut）：不同会话的两条 user 消息，用 A 的结尾去问 B 的开头。
 * 负样本只能当"上界估计"——跨会话也可能是同一目标的延续（例如两个会话都在做同一件事），
 * 所以这里只要求 6/8，不追求 8/8。
 *
 * 用法：
 *   node --experimental-strip-types scripts/block-boundary-probe.ts [model] [每侧条数]
 * 默认模型 gemma-4-26b-a4b-it-mlx，每侧 8 条。
 */
import { readSessionMessages, type ChatMessage } from '../src/core/sessionHistory.ts';
import { listSessions } from '../src/core/sessions.ts';
import { applyConfidenceGate, buildChunkPrompt, parseChunkVerdict } from '../src/core/blockChunker.ts';

const BASE = process.env.WAKER_LLM_BASE_URL ?? 'http://127.0.0.1:1234/v1';
const MODEL = process.argv[2] ?? 'gemma-4-26b-a4b-it-mlx';
const PER_SIDE = Number(process.argv[3] ?? 8);
const WAKER = process.env.PROBE_WAKER ?? 'chat';
const CALL_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS ?? 60000);

interface Case {
  kind: 'continue' | 'cut';
  label: string;
  sample: ChatMessage[];
  message: string;
}

function validDialog(wakerId: string, sessionId: string): ChatMessage[] {
  try {
    return readSessionMessages(wakerId, sessionId, 200).filter(
      (m) => (m.role === 'user' || m.role === 'assistant') && m.text.trim(),
    );
  } catch {
    return [];
  }
}

/**
 * 排除测试/调试会话：这类会话是连着让 agent 干几件不相干的事（"测睡眠"→"生成数字"→"跑 bash"），
 * 拿它当"同会话 = 同话题"的正样本会把模型判对的结果算成错。
 * 这是上一轮标定踩到的坑：正样本 1/4，看原文才发现是标注错了，不是模型错。
 */
const EXCLUDE = /测试|调试|test|deepseek 对话抓/i;
const sessions = listSessions(WAKER).filter(
  (s) => s.messageCount > 2 && !EXCLUDE.test(`${s.name} ${s.title ?? ''}`),
);
const dialogs = sessions
  .map((s) => ({ s, msgs: validDialog(WAKER, s.id) }))
  .filter((d) => d.msgs.some((m) => m.role === 'user'));

const cases: Case[] = [];

// 正样本：同一会话内相邻两条 user，上一条 user + 中间 assistant 当上下文
for (const d of dialogs) {
  const userIdx = d.msgs.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
  for (let k = 1; k < userIdx.length && cases.filter((c) => c.kind === 'continue').length < PER_SIDE; k += 1) {
    const prev = userIdx[k - 1]!;
    const cur = userIdx[k]!;
    const sample = d.msgs.slice(prev, cur).filter((m) => m.text.trim());
    const message = d.msgs[cur]!.text;
    if (!sample.length || !message.trim()) continue;
    // 只取半小时内的相邻 user：隔了一夜的两句，即便在同一会话里也很可能是新的一件事。
    const gapMs = Date.parse(d.msgs[cur]!.at) - Date.parse(d.msgs[prev]!.at);
    if (!Number.isFinite(gapMs) || gapMs > 30 * 60_000) continue;
    cases.push({
      kind: 'continue',
      label: `${d.s.name.slice(0, 10)} #${k}「${message.replace(/\s+/g, ' ').slice(0, 24)}」`,
      sample,
      message,
    });
  }
}

// 负样本：A 的结尾 + B 的最近一条 user
const withTail = dialogs.filter((d) => d.msgs.filter((m) => m.role === 'user').length >= 2);
for (let i = 0; i + 1 < withTail.length && cases.filter((c) => c.kind === 'cut').length < PER_SIDE; i += 1) {
  const a = withTail[i]!;
  const b = withTail[(i + 1) % withTail.length]!;
  if (a.s.id === b.s.id) continue;
  const aUsers = a.msgs.filter((m) => m.role === 'user');
  const bUsers = b.msgs.filter((m) => m.role === 'user');
  const sample = a.msgs.slice(-4);
  const message = bUsers[bUsers.length - 1]!.text;
  if (!sample.length || !message.trim()) continue;
  cases.push({
    kind: 'cut',
    label: `${a.s.name.slice(0, 10)} → ${b.s.name.slice(0, 10)}`,
    sample,
    message,
  });
}

interface Result {
  c: Case;
  ok: boolean | null;
  decision: string;
  confidence: number;
  degraded: boolean;
  ms: number;
  raw: string;
}

async function judge(c: Case): Promise<Result> {
  const { system, user } = buildChunkPrompt({ blockSample: c.sample, message: c.message });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0,
        // 只要一个 JSON；thinking 模型会先写思考，给足余量——
        // 200 会被思考段吃光，content 为空，表现为"600ms 就返回、不可解析"。
        max_tokens: 800,
      }),
      signal: ctrl.signal,
    });
    // 必须检查状态码：LM Studio 在排队/限流时可能回 4xx/5xx，
    // 直接把 body 当 JSON 读会得到 undefined，表现成"600ms 就返回空"——
    // 看起来像模型不听话，其实是请求根本没被受理。
    const text = await r.text();
    if (!r.ok) {
      return {
        c,
        ok: null,
        decision: `(HTTP ${r.status})`,
        confidence: 0,
        degraded: true,
        ms: Date.now() - t0,
        raw: text.slice(0, 400),
      };
    }
    let data: {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      error?: { message?: string };
    };
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      return {
        c,
        ok: null,
        decision: '(非 JSON 响应)',
        confidence: 0,
        degraded: true,
        ms: Date.now() - t0,
        raw: text.slice(0, 400),
      };
    }
    const msg = data.choices?.[0]?.message;
    const raw = (msg?.content?.trim() || msg?.reasoning_content?.trim() || data.error?.message || '').trim();
    const v = parseChunkVerdict(raw);
    const gated = v ? applyConfidenceGate(v) : null;
    return {
      c,
      ok: gated ? gated.decision === c.kind : null,
      decision: gated?.decision ?? '(不可解析)',
      confidence: gated?.confidence ?? 0,
      degraded: gated?.degraded === true,
      ms: Date.now() - t0,
      raw: raw.slice(0, 400),
    };
  } catch (e) {
    return {
      c,
      ok: null,
      decision: '(请求失败)',
      confidence: 0,
      degraded: true,
      ms: Date.now() - t0,
      raw: (e as Error)?.message ?? String(e),
    };
  } finally {
    clearTimeout(timer);
  }
}

function pct(n: number, d: number): string {
  return d ? `${Math.round((n / d) * 100)}%` : 'n/a';
}

function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const a = [...xs].sort((x, y) => x - y);
  const i = Math.min(a.length - 1, Math.floor(p * (a.length - 1)));
  return a[i]!;
}

/**
 * 预检：LM Studio 在内存压力下会把 26B 直接卸掉，请求回 `{"error":"Model is unloaded."}`。
 * 不先探一次的话，每一条都会被记成"不可解析"，看起来像模型不会出 JSON——
 * 上一轮就是这么误判的（真实原因是模型被卸载）。
 */
async function preflight(): Promise<boolean> {
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 4 }),
    });
    const text = await r.text();
    if (!r.ok) {
      console.error(`预检失败：HTTP ${r.status} ${text.slice(0, 200)}`);
      return false;
    }
    const d = JSON.parse(text) as { error?: { message?: string }; choices?: unknown[] };
    if (d.error || !d.choices?.length) {
      console.error(`预检失败：${d.error?.message ?? '无 choices'}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`预检失败：${(e as Error)?.message ?? e}`);
    return false;
  }
}

if (!(await preflight())) {
  console.error(`\n先加载模型再跑：lms load ${MODEL} --gpu max --context-length 16384 -y`);
  process.exit(1);
}

console.log(`模型：${MODEL}`);
console.log(`端点：${BASE}`);
console.log(`样本：正 ${cases.filter((c) => c.kind === 'continue').length} / 负 ${cases.filter((c) => c.kind === 'cut').length}\n`);

const results: Result[] = [];
for (const c of cases) {
  const r = await judge(c);
  results.push(r);
  const mark = r.ok === null ? '?' : r.ok ? '✓' : '✗';
  console.log(
    `  ${mark} [${c.kind === 'continue' ? '继续' : '切块'}] ${c.label} → ${r.decision} ` +
      `${r.confidence.toFixed(2)}${r.degraded ? ' [degraded]' : ''} ${r.ms}ms` +
      (r.ok !== true ? `\n      raw: ${r.raw || '(空)'}` : ''),
  );
}

const parsed = results.filter((r) => !r.degraded && r.ok !== null);
const pos = results.filter((r) => r.c.kind === 'continue');
const neg = results.filter((r) => r.c.kind === 'cut');
const posOk = pos.filter((r) => r.ok === true).length;
const negOk = neg.filter((r) => r.ok === true).length;
const times = results.map((r) => r.ms);

console.log('\n—— 汇总 ——');
console.log(`JSON 可解析率：${parsed.length}/${results.length}（${pct(parsed.length, results.length)}）`);
console.log(`正样本判 continue：${posOk}/${pos.length}（${pct(posOk, pos.length)}）`);
console.log(`负样本判 cut：${negOk}/${neg.length}（${pct(negOk, neg.length)}）`);
console.log(`延迟：p50 ${percentile(times, 0.5)}ms / p90 ${percentile(times, 0.9)}ms`);

const okJson = results.length > 0 && parsed.length / results.length >= 0.9;
/**
 * 阈值按**粗标注集**定，比 m-Mind 的人工 golden set（100%/92%）低：
 * 这里漏判的两条人工复核后都是标注噪声（一条其实是换了话题、一条是负样本取了 B 的反馈语），
 * 所以 0.8 是"能开工"的下限，不是"做得好"。要收紧必须先补人工标定集。
 */
const okPos = pos.length === 0 || posOk / pos.length >= 0.8;
const okNeg = neg.length === 0 || negOk / neg.length >= 0.75;
const okLatency = percentile(times, 0.5) < 5000;
const pass = okJson && okPos && okNeg && okLatency;
console.log(
  `\n判定：${pass ? '通过（粗标注集下限，剩 1~2 条错例需人工复核）' : '不通过'}` +
    `（JSON ${okJson ? '✓' : '✗'} / 正样本 ${okPos ? '✓' : '✗'} / 负样本 ${okNeg ? '✓' : '✗'} / 延迟 ${okLatency ? '✓' : '✗'}）`,
);
if (!pass) {
  console.log('不通过就先换模型或改提示词，不要带着一个"永远判 continue"的切块器往下写业务。');
  process.exitCode = 1;
}
