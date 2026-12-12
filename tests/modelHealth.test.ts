/**
 * 本地模型体检的单测。
 *
 * 它要保证两件事：
 *  1. 只对"真的会用到"的员工报需求（single 模式既不算向量也不仲裁，不该催人装模型）；
 *  2. 端点不可达和"端点通但没这个模型"必须分开——前者是没装 LM Studio，后者是没加载模型，
 *     修法完全不同。
 *
 * 运行：node --experimental-strip-types tests/modelHealth.test.ts
 */
import { checkModelNeeds, collectModelNeeds, hintOf } from '../src/core/modelHealth.ts';
import { DEFAULT_ARBITER_CONFIG, DEFAULT_SESSION_CONFIG, type WakerRecord } from '../src/types.ts';

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, detail?: string): void {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.error(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

function rec(
  id: string,
  opts: { mode?: 'single' | 'topic' | 'timeWindow'; arbiter?: boolean; enabled?: boolean; baseUrl?: string } = {},
): WakerRecord {
  const baseUrl = opts.baseUrl ?? 'http://127.0.0.1:1234/v1';
  const session = {
    ...DEFAULT_SESSION_CONFIG,
    mode: opts.mode ?? 'topic',
    semantic: { ...DEFAULT_SESSION_CONFIG.semantic, baseUrl },
    arbiter: { ...DEFAULT_ARBITER_CONFIG, enabled: opts.arbiter !== false, baseUrl },
  };
  return {
    def: { id, name: id, role: '', cwd: '.', enabled: opts.enabled !== false, session },
    dir: `/tmp/${id}`,
    files: { soul: null, identity: null, persona: null, bible: null, memory: null },
    issues: [],
  } as unknown as WakerRecord;
}

console.log('collectModelNeeds');

// 1) single 模式：没有"切不切"这个动作，不该要求任何本地模型
{
  const needs = collectModelNeeds([rec('a', { mode: 'single' })]);
  check('single 模式不产生需求', needs.length === 0, JSON.stringify(needs));
}

// 2) topic 模式：嵌入 + 仲裁各一个
{
  const needs = collectModelNeeds([rec('a')]);
  const roles = needs.map((n) => n.role).sort();
  check('topic 模式 = 嵌入 + 仲裁', roles.join(',') === 'arbiter,embedding', roles.join(','));
  check('仲裁模型取默认值', needs.find((n) => n.role === 'arbiter')?.model === DEFAULT_ARBITER_CONFIG.model);
}

// 3) 关掉仲裁：只留嵌入
{
  const needs = collectModelNeeds([rec('a', { arbiter: false })]);
  check('仲裁关闭后只剩嵌入', needs.length === 1 && needs[0]!.role === 'embedding', JSON.stringify(needs));
}

// 4) 两个员工用同一模型：只报一次
{
  const needs = collectModelNeeds([rec('a'), rec('b')]);
  check('同模型去重', needs.length === 2, JSON.stringify(needs.map((n) => n.role)));
}

// 5) 未启用的员工跳过
{
  const needs = collectModelNeeds([rec('a', { enabled: false })]);
  check('停用的员工不计入', needs.length === 0, JSON.stringify(needs));
}

// 6) 尾部斜杠归一化（否则会对着两个端点各探一次）
{
  const needs = collectModelNeeds([rec('a', { baseUrl: 'http://127.0.0.1:1234/v1/' }), rec('b')]);
  check('端点尾部斜杠归一', needs.length === 2, JSON.stringify(needs.map((n) => n.baseUrl)));
}

console.log('checkModelNeeds');

const needs = collectModelNeeds([rec('a')]);
const url = needs[0]!.baseUrl;

// 7) 加载了就 ok
{
  const res = checkModelNeeds(needs, new Map([[url, new Set(needs.map((n) => n.model))]]));
  check('模型都在 → 全部 ok', res.every((r) => r.state === 'ok'), JSON.stringify(res.map((r) => r.state)));
}

// 8) 端点通但缺模型 → missing（要让用户去加载，而不是"装 LM Studio"）
{
  const res = checkModelNeeds(needs, new Map([[url, new Set<string>()]]));
  check('缺模型 → missing', res.every((r) => r.state === 'missing'), JSON.stringify(res.map((r) => r.state)));
  check('提示里点名模型', hintOf(res[0]!).includes(needs[0]!.model));
}

// 9) 端点不可达 → unknown（提示指向 LM Studio / 环境变量）
{
  const res = checkModelNeeds(needs, new Map([[url, null]]));
  check('端点不可达 → unknown', res.every((r) => r.state === 'unknown'), JSON.stringify(res.map((r) => r.state)));
  check('提示指向端点', hintOf(res[0]!).includes(url));
}

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail) process.exitCode = 1;
