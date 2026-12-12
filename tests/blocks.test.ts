/**
 * L4 块（turns block）的单测。
 *
 * 钉四件事：
 *  1. 块表是**只追加 + 后写覆盖**，补摘要不会丢字段，坏行不会拖垮整张表；
 *  2. **wakerId 是硬边界**：L3/L4 不共享，少一个过滤就会串记忆；
 *  3. `rotateBlock`（判 new → 起新 session）只关旧块、开新块，且幂等；
 *  4. `decideBlockBoundary` 是 fail-open 的：没有足够时间证据就不切块。
 *
 * 用临时 WAKER_DATA，完全不碰真实数据目录。
 * 运行：node --experimental-strip-types tests/blocks.test.ts
 */
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 必须在 import 业务模块之前设好：paths.ts 在模块初始化时就读 env
process.env.WAKER_DATA = mkdtempSync(join(tmpdir(), 'revolver-blocks-'));

const {
  blockRange,
  closeBlock,
  findOpenBlock,
  getBlock,
  listBlocks,
  openBlock,
  patchBlock,
  readBlocks,
  rotateBlock,
} = await import('../src/core/blocks.ts');
const { decideBlockBoundary } = await import('../src/core/topicRouter.ts');
const {
  applyConfidenceGate,
  buildChunkPrompt,
  clipHeadTail,
  MIN_CHUNK_CONFIDENCE,
  parseChunkVerdict,
} = await import('../src/core/blockChunker.ts');
const { BLOCKS_FILE } = await import('../src/core/paths.ts');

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

const W = 'alpha';
const OTHER = 'beta';

console.log('块的生命周期');

let firstId = '';
{
  const b = openBlock({ wakerId: W, sessionId: 's1', piSessionId: 'waker-alpha-s1' });
  firstId = b.id;
  check('新块是 open', b.status === 'open');
  check('可见性恒为 private', b.visibility === 'private', b.visibility);
  check('区间从 0 起', b.from === 0 && b.covered === 0, blockRange(b));
  check('findOpenBlock 找得到', findOpenBlock(W)?.id === firstId);
}

{
  const again = openBlock({ wakerId: W, sessionId: 's1', piSessionId: 'waker-alpha-s1' });
  check('同 session 再开复用同一块（幂等）', again.id === firstId, `${again.id} != ${firstId}`);
  check('没有多写一行记录', readBlocks().filter((b) => b.wakerId === W).length === 1);
}

console.log('\n关块与补摘要');

{
  const closed = closeBlock(firstId, { covered: 12, summary: '在聊树莓派盒子的摄像头方案', vec: [0.1, 0.2] });
  check('状态变 closed', closed?.status === 'closed');
  check('区间被推进', closed?.covered === 12, String(closed?.covered));
  check('closedAt 已写', Boolean(closed?.closedAt));
  const stamp = closed?.closedAt;

  const again = closeBlock(firstId, { summary: '重摘后的摘要' });
  check('重复关块不重置 closedAt', again?.closedAt === stamp, `${again?.closedAt} != ${stamp}`);
  check('但摘要被更新', again?.summary === '重摘后的摘要', again?.summary);
  check('区间不被回退', again?.covered === 12, String(again?.covered));
}

console.log('\npatch 与读取（后写覆盖）');

{
  const patched = patchBlock(firstId, { goalId: 'goal-ai-qa', deliverables: ['d1', 'd2'] });
  check('goalId 写入', patched?.goalId === 'goal-ai-qa');
  const reread = getBlock(firstId);
  check('重读拿到最新值（后写覆盖）', reread?.goalId === 'goal-ai-qa' && reread.summary === '重摘后的摘要');
  check('交付物保留', reread?.deliverables?.length === 2);
  check('原记录没被删（只追加）', readBlocks().filter((b) => b.id === firstId).length === 1);
}

console.log('\nwakerId 是硬边界');

{
  openBlock({ wakerId: OTHER, sessionId: 's9', piSessionId: 'waker-beta-s9' });
  const alpha = listBlocks(W);
  const beta = listBlocks(OTHER);
  check('alpha 看不到 beta 的块', alpha.every((b) => b.wakerId === W), `${alpha.length} 条`);
  check('beta 只有自己那一块', beta.length === 1 && beta[0]?.wakerId === OTHER);
  check('按 goalId 过滤', listBlocks(W, { goalId: 'goal-ai-qa' }).length === 1);
  check('按 status 过滤', listBlocks(W, { status: 'open' }).length === 0);
}

console.log('\nrotateBlock：判 new → 关旧开新');

// 用独立员工：上面 alpha 的块已经手动关掉了，拿它测 rotate 会测不到"关旧"这条。
const GW = 'gamma';
const oldBlock = openBlock({ wakerId: GW, sessionId: 'g1', piSessionId: 'waker-gamma-g1' });

let secondId = '';
{
  const r = rotateBlock({ wakerId: GW, sessionId: 'g2', piSessionId: 'waker-gamma-g2', prevCovered: 14, from: 14 });
  secondId = r.opened.id;
  check('旧块被关掉', r.closed?.id === oldBlock.id && r.closed?.status === 'closed', String(r.closed?.id));
  check('旧块区间截到 prevCovered', r.closed?.covered === 14, String(r.closed?.covered));
  check('新块是另一块', secondId !== oldBlock.id);
  check('新块从旧块末尾接上（不重叠）', r.opened.from === 14 && r.opened.covered === 14, blockRange(r.opened));
  check('新块指向新 session', r.opened.sessionId === 'g2');
  check('当前 open 块只有一个', listBlocks(GW, { status: 'open' }).length === 1);
}

{
  const before = getBlock(oldBlock.id)?.closedAt;
  const r = rotateBlock({ wakerId: GW, sessionId: 'g3', piSessionId: 'waker-gamma-g3', prevCovered: 20, from: 20 });
  check('再次切块只关最新的 open 块', r.closed?.id === secondId, `${r.closed?.id} != ${secondId}`);
  check('更早的块不被重关（closedAt 不变）', getBlock(oldBlock.id)?.closedAt === before);
}

{
  const cur = findOpenBlock(GW);
  // 同会话 + 同区间 → 复用；不同区间 → 新块。turn 级切块就是靠后者，
  // 一个会话里的多段必须各自成块（2026-11-27 改）。
  const 复 = rotateBlock({
    wakerId: GW,
    sessionId: cur!.sessionId,
    piSessionId: cur!.piSessionId,
    from: cur!.from,
    prevCovered: cur!.covered,
  });
  check('同 session 不关块（留给事后逻辑切块）', 复.closed === null);
  check('同 session 同区间复用同一块', 复.opened.id === cur!.id);

  const 新 = rotateBlock({
    wakerId: GW,
    sessionId: cur!.sessionId,
    piSessionId: cur!.piSessionId,
    from: 999,
  });
  check('同 session 不同区间 = 新块', 新.opened.id !== cur!.id);
}

{
  // 没有 open 块时 rotate：只开不关，不能抛。
  const fresh = rotateBlock({ wakerId: 'delta', sessionId: 'd1', piSessionId: 'waker-delta-d1' });
  check('首次开块 closed 为 null', fresh.closed === null);
  check('首次开块正常 open', fresh.opened.status === 'open');
}

console.log('\ndecideBlockBoundary');

const active = {
  sessionId: 's3',
  title: '树莓派 AI 问答机',
  lastActiveAt: new Date(Date.UTC(2026, 10, 26, 0, 0, 0)).toISOString(),
  sample: ['树莓派的摄像头换成 ToF 了，你看看还差什么', 'ESP32 保留但摄像头换成 ToF'],
};
const nowAt = (h: number): number => Date.parse(active.lastActiveAt) + h * 3_600_000;

{
  const d = decideBlockBoundary({ message: '随便问一句', now: nowAt(0), active, forceNew: true });
  check('显式 /new 直接 new', d.action === 'new' && d.confidence === 1);
}

{
  const d = decideBlockBoundary({ message: '帮我订明天去上海的机票', now: nowAt(20), active });
  check('停 20h 且完全不像 → new', d.action === 'new', d.reason);
  check('理由带间隔与重合度', d.reason.includes('20.0h'), d.reason);
}

{
  const d = decideBlockBoundary({ message: '摄像头换成 ToF 之后散热够吗', now: nowAt(20), active });
  check('停很久但同话题 → continue（宁可块大）', d.action === 'continue', d.reason);
}

{
  const d = decideBlockBoundary({ message: '帮我订明天去上海的机票', now: nowAt(1), active });
  check('只隔 1h → continue（没时间证据不切）', d.action === 'continue', d.reason);
  check('置信度压在 0.45 以下', d.confidence <= 0.45, String(d.confidence));
}

console.log('\n切块判决（纯函数层）');

{
  check('超长文本保留头尾并标注省略', /\[\[省略 \d+ 字\]\]/.test(clipHeadTail('a'.repeat(3000))));
  check('短文本原样', clipHeadTail(' 你好  世界 ') === '你好 世界');
}

{
  const p = buildChunkPrompt({
    message: '摄像头换成 ToF 之后散热够吗',
    blockSample: [
      { role: 'user', text: '树莓派盒子摄像头换成 ToF', at: '' },
      { role: 'assistant', text: '接线要改', at: '' },
    ],
  });
  check('提示词带当前块内容', p.user.includes('树莓派盒子摄像头'));
  check('提示词带新这句话', p.user.includes('散热够吗'));
  check('提示词要求只输出 JSON', p.system.includes('只输出一个 JSON'));
  check('没有上下文也成立', buildChunkPrompt({ message: '第一句' }).user.includes('还没有上下文'));
}

{
  const v = parseChunkVerdict('{"decision":"cut","confidence":0.82,"reason":"换了话题","goal_hint":"机票"}');
  check('标准 JSON 解析', v?.decision === 'cut' && v?.confidence === 0.82);
  check('goal_hint 透出', v?.goalHint === '机票');
  check('正常判决不标 degraded', !v?.degraded);

  const fenced = parseChunkVerdict('```json\n{"decision":"continue","confidence":0.7}\n```');
  check('代码围栏能剥掉', fenced?.decision === 'continue' && !fenced?.degraded);

  const noisy = parseChunkVerdict('我觉得这里应该 cut，因为换了对象');
  check('非 JSON 用正则兜底', noisy?.decision === 'cut');
  check('兜底判决标 degraded', noisy?.degraded === true);
  check('兜底置信度低于阈值', (noisy?.confidence ?? 1) < MIN_CHUNK_CONFIDENCE);

  check('完全无法解析返回 null', parseChunkVerdict('嗯，我再想想') === null);
  check('空输出返回 null', parseChunkVerdict('') === null);
}

{
  const low = applyConfidenceGate({ decision: 'cut', confidence: 0.55, reason: '拿不准' });
  check('低置信 cut 降为 continue', low.decision === 'continue');
  check('降级理由写明阈值', low.reason.includes('按 continue'));

  const high = applyConfidenceGate({ decision: 'cut', confidence: 0.85, reason: '换话题' });
  check('高置信 cut 保留', high.decision === 'cut');
  check('continue 不受阈值影响', applyConfidenceGate({ decision: 'continue', confidence: 0.1, reason: '' }).decision === 'continue');
}

console.log('\n坏行容错');

{
  const before = readBlocks().length;
  appendFileSync(BLOCKS_FILE, '{这不是 JSON\n', 'utf-8');
  appendFileSync(BLOCKS_FILE, '{"id":"half","wakerId":""}\n', 'utf-8');
  check('坏行被跳过，其余照常读', readBlocks().length === before, `${readBlocks().length} != ${before}`);
  check('缺 wakerId 的行不产生块', getBlock('half') === null);
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
