#!/usr/bin/env node
/**
 * 提示词实验台：**同一条消息、同一批历史，换不同问法**，看模型能不能判对。
 *
 * 任务：判断「用户新消息」和上文的关系——继续同一件事，还是另起一件事。
 * 先用 10 条一眼可辨的合成样本做能力底线，再用历史真实样本看拦截效果。
 *
 * 两种接口：
 *   systemone（laya）：只回概率；输入上限实测约 220 字（586 token），超过直接 500。
 *   chat（gemma / qwen）：回文字，长度宽松，但慢得多。
 *
 * 用法：
 *   node --experimental-strip-types scripts/laya-prompt-lab.ts
 *   node --experimental-strip-types scripts/laya-prompt-lab.ts --api chat --model qwen3-4b-instruct-2507 --only 7
 *   node --experimental-strip-types scripts/laya-prompt-lab.ts --api chat --model gemma-4-26b-a4b-it-mlx --only 7
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const pick = (flag: string, dflt: string): string => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt;
};
const API = pick('--api', 'systemone') as 'systemone' | 'chat';
const MODEL = pick('--model', 'laya');
const BASE = pick('--base', 'http://127.0.0.1:1234/v1');
const ONLY = pick('--only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const DATA_DIR = process.env.WAKER_DATA ?? 'data';
const SESSIONS_DIR = join(process.env.PI_HOME ?? join(homedir(), '.pi'), 'agent', 'sessions');

/** laya 的物理上限是硬的；对话模型可以放宽。 */
const STATE_CAP = API === 'systemone' ? 200 : 900;
const LINE_CAP = API === 'systemone' ? 34 : 120;

type Role = 'user' | 'assistant';
interface Turn {
  role: Role;
  text: string;
}
interface Pair {
  /** 最近两轮（最多 4 条），按时间顺序。 */
  recent: Turn[];
  message: string;
  /** 人工判定：用户这句话是不是还在说同一件事。 */
  same: boolean;
  /** 当前会话叫什么（线上 prompt 里有，早期的实验版漏了）。 */
  title?: string;
  /** 会话卡摘要：一段话说明这个会话在聊什么。 */
  card?: string;
}

const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** 把最近两轮渲染成"用户：/助手："的行；超预算就从最早的一行开始丢。 */
function dialogLines(recent: Turn[], message: string): string[] {
  const lines = recent.map((t) => `${t.role === 'user' ? '用户' : '助手'}：${clip(t.text, LINE_CAP)}`);
  lines.push(`用户新消息：${clip(message, LINE_CAP)}`);
  let total = lines.join('\n').length;
  while (total > STATE_CAP && lines.length > 2) {
    lines.shift();
    total = lines.join('\n').length;
  }
  return lines;
}

const SANITY: Pair[] = [
  {
    recent: [
      { role: 'user', text: '我想把这个脚本发到群里给大家用。' },
      { role: 'assistant', text: '可以，先把上传逻辑改一下。' },
      { role: 'user', text: '好，怎么改？' },
      { role: 'assistant', text: '已经改成支持批量上传，单次上限 20MB。' },
    ],
    message: '那一次最多能传几张图？',
    same: true,
    title: '脚本批量上传',
  },
  {
    recent: [
      { role: 'user', text: '这个数据处理怎么设计？' },
      { role: 'assistant', text: '分三步：先抓数据，再清洗，最后入库。' },
    ],
    message: '第二步用什么工具？',
    same: true,
    title: '数据处理流程',
  },
  {
    recent: [
      { role: 'user', text: '内容先发哪个平台好？' },
      { role: 'assistant', text: '我建议先做小红书，再做视频号。' },
    ],
    message: '行，那小红书先发哪几篇？',
    same: true,
    title: '内容发布平台',
  },
  {
    recent: [
      { role: 'user', text: '板子还没到，先看看选型。' },
      { role: 'assistant', text: '树莓派那块要用 3B+。' },
    ],
    message: '电源用几伏的？',
    same: true,
    title: '树莓派选型',
  },
  {
    recent: [
      { role: 'user', text: '周报帮我改改格式。' },
      { role: 'assistant', text: '周报模板我改好了，你看看。' },
    ],
    message: '第三段的数字是不是旧数据？',
    same: true,
    title: '周报模板',
  },
  {
    recent: [
      { role: 'user', text: '我想把这个脚本发到群里给大家用。' },
      { role: 'assistant', text: '已经改成支持批量上传，单次上限 20MB。' },
    ],
    message: '帮我想想周末去杭州怎么安排。',
    same: false,
    title: '脚本批量上传',
  },
  {
    recent: [
      { role: 'user', text: '这个数据处理怎么设计？' },
      { role: 'assistant', text: '分三步：先抓数据，再清洗，最后入库。' },
    ],
    message: '我最近睡眠特别差，有什么办法。',
    same: false,
    title: '数据处理流程',
  },
  {
    recent: [
      { role: 'user', text: '内容先发哪个平台好？' },
      { role: 'assistant', text: '我建议先做小红书，再做视频号。' },
    ],
    message: '公司期权一般怎么行权？',
    same: false,
    title: '内容发布平台',
  },
  {
    recent: [
      { role: 'user', text: '板子还没到，先看看选型。' },
      { role: 'assistant', text: '树莓派那块要用 3B+。' },
    ],
    message: '帮我把去年的报销单整理成表格。',
    same: false,
    title: '树莓派选型',
  },
  {
    recent: [
      { role: 'user', text: '周报帮我改改格式。' },
      { role: 'assistant', text: '周报模板我改好了，你看看。' },
    ],
    message: '我想换个方向，做 AI 硬件。',
    same: false,
    title: '周报模板',
  },
];

interface Variant {
  id: string;
  name: string;
  note: string;
  /** 哪些选项算"同一件事"。 */
  sameKeys: string[];
  /** 对话模型允许的输出长度（要它先写判断理由时放宽）。 */
  maxTokens?: number;
  build(p: Pair): { state: string; instructions: string; criteria: Record<string, string> };
}

const lastReplyOf = (p: Pair): string => {
  for (let i = p.recent.length - 1; i >= 0; i -= 1) if (p.recent[i]!.role === 'assistant') return p.recent[i]!.text;
  return '';
};

const V: Variant[] = [
  {
    id: '1',
    name: '1-单行两选',
    note: '只给上一条回复 + 两个选项（我之前的基线）',
    sameKeys: ['same'],
    build: (p) => ({
      state: `上一条回复：${clip(lastReplyOf(p), 110)}\n用户新消息：${clip(p.message, 55)}`,
      instructions: '用户新这句话，是在接上一条回复，还是开始了另一件事？',
      criteria: { same: '接着上一条回复继续同一件事', new: '开始了另一件事' },
    }),
  },
  {
    id: '2',
    name: '2-两轮两选',
    note: '最近两轮原文 + 两个选项',
    sameKeys: ['same'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions: '用户新这句话，是在接上文，还是开始了另一件事？',
      criteria: { same: '接着上文继续同一件事', new: '开始了另一件事' },
    }),
  },
  {
    id: '3',
    name: '3-两轮三选',
    note: '最近两轮 + 回复/继续/新话题 三选（你的方案）',
    sameKeys: ['reply', 'continue'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions: '用户新这句话，是在回复上文的内容，还是继续讨论上文内容，还是完全新的话题？',
      criteria: {
        reply: '在回复上文的内容',
        continue: '继续讨论上文内容',
        new: '完全新的话题',
      },
    }),
  },
  {
    id: '4',
    name: '4-两轮三选细',
    note: '三选，但每个选项补一句解释',
    sameKeys: ['reply', 'continue'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions: '用户新这句话和上文是什么关系？',
      criteria: {
        reply: '在回复上文：回答或追问上文提到的具体内容',
        continue: '继续讨论上文：同一件事往前推进，没直接回应某句',
        new: '完全新的话题：换了对象或目标',
      },
    }),
  },
  {
    id: '5',
    name: '5-两轮是三否',
    note: '两轮 + 单个判断题（是/否）',
    sameKeys: ['yes'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions: '用户新这句话，是否还在说上文这件事？',
      criteria: { yes: '是，同一件事', no: '不是，另起一件事' },
    }),
  },
  {
    id: '6',
    name: '6-三选换序',
    note: '三选但把"新话题"放第一个，测位置偏置',
    sameKeys: ['reply', 'continue'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions: '用户新这句话，是在回复上文的内容，还是继续讨论上文内容，还是完全新的话题？',
      criteria: {
        new: '完全新的话题',
        reply: '在回复上文的内容',
        continue: '继续讨论上文内容',
      },
    }),
  },
  {
    id: '7',
    name: '7-三选+标题',
    note: '你的三选，补上"当前会话叫什么"',
    sameKeys: ['reply', 'continue'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions:
        (p.title ? `当前会话叫《${p.title}》。\n` : '') +
        '用户新这句话，是在回复上文的内容，还是继续讨论上文内容，还是完全新的话题？',
      criteria: {
        reply: '在回复上文的内容',
        continue: '继续讨论上文内容',
        new: '完全新的话题',
      },
    }),
  },
  {
    id: '8',
    name: '8-三选+规则',
    note: '补上"什么算继续"的硬规则（针对误报样本写的）',
    sameKeys: ['reply', 'continue'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions:
        (p.title ? `当前会话叫《${p.title}》。\n` : '') +
        '用户新这句话和上文是什么关系？\n' +
        '判定规则：\n' +
        '- 补充数字/事实、回答上文的问题、追问上文某句、说"你做吧"、发牢骚或补充背景 → 同话题（1 或 2）\n' +
        '- 换了对象、项目或目标，或上一件事已经收尾 → 完全新的话题（3）\n' +
        '- 在同一个人、同一件事里换个角度说，也算同话题',
      criteria: {
        reply: '在回复上文的内容',
        continue: '继续讨论上文内容',
        new: '完全新的话题',
      },
    }),
  },
  {
    id: '9',
    name: '9-三选+示例',
    note: '在规则基础上加 3 个对照示例（含最容易被误判的那种）',
    sameKeys: ['reply', 'continue'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions:
        (p.title ? `当前会话叫《${p.title}》。\n` : '') +
        '用户新这句话和上文是什么关系？\n' +
        '示例：\n' +
        '· 上文在聊"副业做小红书"，用户说"5w 收入，月支出 2.5w" → 2（补充现状，不是新话题）\n' +
        '· 上文在聊"树莓派选型"，用户说"帮我把报销单整理成表格" → 3（换了对象）\n' +
        '· 上文在聊"周报模板"，用户说"第三段数字是不是旧数据" → 1（回复上文）',
      criteria: {
        reply: '在回复上文的内容',
        continue: '继续讨论上文内容',
        new: '完全新的话题',
      },
    }),
  },
  {
    id: '10',
    name: '10-三选+先想',
    note: '要求先写一句"上文在聊什么"，再给答案',
    sameKeys: ['reply', 'continue'],
    maxTokens: 120,
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions:
        (p.title ? `当前会话叫《${p.title}》。\n` : '') +
        '先用一句话说明上文在聊什么、用户这句在说什么，再判断关系。\n' +
        '输出格式：思考：<一句话>；答案：<编号>',
      criteria: {
        reply: '在回复上文的内容',
        continue: '继续讨论上文内容',
        new: '完全新的话题',
      },
    }),
  },
  {
    id: '11',
    name: '11-三选+标题+一条',
    note: '标题 + 只加一条最关键的规则（补充数字/回答上文问题算继续）',
    sameKeys: ['reply', 'continue'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions:
        (p.title ? `当前会话叫《${p.title}》。\n` : '') +
        '用户新这句话和上文是什么关系？\n' +
        '只有换了对象、项目或目标，才算完全新的话题；补充数字、回答上文的问题、追问细节，都算同话题。',
      criteria: {
        reply: '在回复上文的内容',
        continue: '继续讨论上文内容',
        new: '完全新的话题',
      },
    }),
  },
  {
    id: '12',
    name: '12-两选+标题',
    note: '不要三选，只问"同一件事 / 另一件事"，但带标题',
    sameKeys: ['same'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions:
        (p.title ? `当前会话叫《${p.title}》。\n` : '') + '用户新这句话，和上文还是同一件事吗？',
      criteria: { same: '同一件事，接着聊', new: '另一件事' },
    }),
  },
  {
    id: '13',
    name: '13-三选+标题+摘要',
    note: '标题之外再给"这个会话在聊什么"的摘要',
    sameKeys: ['reply', 'continue'],
    build: (p) => ({
      state: dialogLines(p.recent, p.message).join('\n'),
      instructions:
        (p.title ? `当前会话叫《${p.title}》。\n` : '') +
        (p.card || p.title
          ? `这个会话在聊：${clip(p.card ?? `${p.title}相关问题`, API === 'systemone' ? 40 : 160)}\n`
          : '') +
        '用户新这句话，是在回复上文的内容，还是继续讨论上文内容，还是完全新的话题？',
      criteria: {
        reply: '在回复上文的内容',
        continue: '继续讨论上文内容',
        new: '完全新的话题',
      },
    }),
  },
];

// ---------- 真实样本 ----------
interface Evt {
  evt: string;
  id: string;
  at: string;
  wakerId?: string;
  message?: string;
  active?: { id: string };
  [k: string]: unknown;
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

function readTurns(file: string): Array<Turn & { ts: number }> {
  const out: Array<Turn & { ts: number }> = [];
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
    const ts = Date.parse(String(e.timestamp ?? ''));
    if (!text || !Number.isFinite(ts)) continue;
    out.push({ role, text, ts });
  }
  return out;
}

/** 会话卡摘要：线上 prompt 里有，这里按 wakerId+sessionId 取。 */
const cards = new Map<string, string>();
try {
  const raw = JSON.parse(readFileSync(join(DATA_DIR, 'sessions.json'), 'utf-8')) as Record<
    string,
    Array<{ id?: string; cardSummary?: string }>
  >;
  for (const [wakerId, list] of Object.entries(raw)) {
    for (const s of list) {
      if (s?.id && s.cardSummary) cards.set(`${wakerId}:${s.id}`, s.cardSummary);
    }
  }
} catch {
  /* 没有会话表就不带摘要 */
}

const real: Pair[] = [];
try {
  const groups = new Map<string, Evt[]>();
  for (const line of readFileSync(join(DATA_DIR, 'decisions.jsonl'), 'utf-8').split('\n')) {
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
  for (const g of groups.values()) {
    const route = g.find((e) => e.evt === 'route');
    const askEvt = g.find((e) => e.evt === 'ask');
    const ans = g.find((e) => e.evt === 'answer');
    if (!route || !askEvt || !ans) continue;
    const wakerId = String(route.wakerId ?? '');
    const sid = String(route.active?.id ?? '');
    const file = wakerId && sid ? findSessionFile(`waker-${wakerId}${sid === 'default' ? '' : `-${sid}`}`) : null;
    if (!file) continue;
    const cut = Date.parse(route.at);
    const turns = readTurns(file).filter((t) => t.ts <= cut);
    const recent = turns.slice(-4).map((t) => ({ role: t.role, text: t.text }));
    if (!recent.length) continue;
    real.push({
      recent,
      message: String(route.message ?? ''),
      same: String(ans.kind ?? '') !== 'candidate',
      title: String((route.active as unknown as { name?: string })?.name ?? ''),
      card: cards.get(`${wakerId}:${sid}`),
    });
  }
} catch {
  /* 没有决策账本就只跑合成样本 */
}

// ---------- 调模型 ----------
interface Answer {
  key?: string;
  top?: number;
  firstKey?: string;
  ms: number;
  error?: string;
}

/** 对话模型没有"选项 key"的概念，必须把选项编号写给它，否则它只会瞎猜 1。 */
const CRITERIA_TEXT = (criteria: Record<string, string>): string =>
  Object.values(criteria)
    .map((v, i) => `${i + 1}. ${v}`)
    .join('\n');

async function ask(v: Variant, p: Pair): Promise<Answer> {
  const { state, instructions, criteria } = v.build(p);
  const t0 = Date.now();
  if (API === 'systemone') {
    try {
      const r = await fetch(`${BASE}/systemone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: MODEL,
          temperature: 0,
          state,
          questions: { where: { type: 'choice', instructions, criteria } },
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) return { ms: Date.now() - t0, error: `HTTP ${r.status}`, firstKey: Object.keys(criteria)[0] };
      const data = (await r.json()) as {
        answers?: Record<string, { choice?: string; probabilities?: Record<string, number> }>;
      };
      const where = data.answers?.where;
      if (!where?.choice) return { ms: Date.now() - t0, error: 'no-choice' };
      const probs = where.probabilities ?? {};
      return {
        key: String(where.choice),
        top: Math.max(...Object.values(probs), 0),
        firstKey: Object.keys(criteria)[0],
        ms: Date.now() - t0,
      };
    } catch (e) {
      return { ms: Date.now() - t0, error: (e as Error)?.message ?? String(e) };
    }
  }

  // chat：把选项写成文本，让它只回编号
  const wantsReasoning = Boolean(v.maxTokens && v.maxTokens > 20);
  const system = [
    '你在判断一段连续对话有没有换话题。',
    '',
    instructions,
    '',
    CRITERIA_TEXT(criteria),
    '',
    wantsReasoning ? '严格按"思考：…；答案：N"的格式输出。' : '只输出一个编号，例如 1。',
  ].join('\n');
  const keys = Object.keys(criteria);
  const body = JSON.stringify({
    model: MODEL,
    temperature: 0,
    max_tokens: v.maxTokens ?? 8,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: state },
    ],
  });
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const r = await fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(30000),
      });
      if (!r.ok) {
        lastErr = `HTTP ${r.status} ${(await r.text()).replace(/\s+/g, ' ').slice(0, 80)}`;
        await new Promise((res) => setTimeout(res, 1500));
        continue;
      }
      const data = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const raw = String(data.choices?.[0]?.message?.content ?? '');
      // 先找"答案：N"，找不到再退到最后一个数字（模型偶尔会写"2 吧"）
      const ansMatch = /答案\s*[:：]\s*([1-9])/.exec(raw);
      const digits = [...raw.matchAll(/([1-9])/g)];
      const num = ansMatch?.[1] ?? digits.at(-1)?.[1];
      if (!num) {
        lastErr = `unparsed: ${raw.slice(0, 60)}`;
        continue;
      }
      const key = keys[Number(num) - 1];
      return { key, firstKey: keys[0], ms: Date.now() - t0 };
    } catch (e) {
      lastErr = (e as Error)?.message ?? String(e);
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
  return { ms: Date.now() - t0, error: lastErr, firstKey: keys[0] };
}

// ---------- 跑 ----------
const chosen = ONLY.length ? V.filter((v) => ONLY.includes(v.id)) : V;
console.log(`接口=${API} 模型=${MODEL} 状态上限=${STATE_CAP}字 真实样本=${real.length}（其中"用户真的点了切"的只有 ${real.filter((r) => !r.same).length} 条）`);
console.log('变体        | 明显样本 | 拦下误打扰 | 放过该切 | 选第一项 | 延迟p50 | 说明');
console.log('------------+---------+-----------+---------+---------+--------+------');

for (const v of chosen) {
  let sanityOk = 0;
  let sanityN = 0;
  let firstPick = 0;
  let picks = 0;
  const lat: number[] = [];

  for (const p of SANITY) {
    const a = await ask(v, p);
    if (typeof a.ms === 'number') lat.push(a.ms);
    if (a.error || !a.key) continue;
    sanityN += 1;
    const saidSame = v.sameKeys.includes(a.key);
    if (saidSame === p.same) sanityOk += 1;
    if (a.key === a.firstKey) firstPick += 1;
    picks += 1;
  }

  let negN = 0;
  let suppressed = 0;
  let posN = 0;
  let kept = 0;
  for (const p of real) {
    const a = await ask(v, p);
    if (a.error || !a.key) continue;
    const saidSame = v.sameKeys.includes(a.key);
    if (p.same) {
      negN += 1;
      if (saidSame) suppressed += 1;
    } else {
      posN += 1;
      if (!saidSame) kept += 1;
    }
  }

  lat.sort((a, b) => a - b);
  console.log(
    [
      v.name.padEnd(11),
      `${sanityOk}/${sanityN}`.padEnd(8),
      `${suppressed}/${negN}`.padEnd(10),
      `${kept}/${posN}`.padEnd(8),
      `${firstPick}/${picks}`.padEnd(8),
      `${lat.length ? lat[Math.floor(lat.length / 2)] : '-'}ms`.padEnd(7),
      v.note,
    ].join(' | '),
  );
}
