/**
 * 本地模型体检：**哪些模型是必需的、现在缺哪个**。
 *
 * 为什么单独一个模块：LM Studio 里缺模型时，平台不会报错——语义召回退回字面匹配、
 * 仲裁退回固定阈值、记忆召回变空，看板一切正常。用户唯一的感知是"它好像变笨了"。
 * 所以 `waker doctor` 必须能明确说出"缺哪一个、去装什么"。
 *
 * 边界：这里只做**纯计算**（谁需要什么、哪些缺了），探 `/v1/models` 的动作留给调用方。
 * 这样单测不需要起 HTTP 服务。
 */
import type { WakerRecord } from '../types.ts';
import { DEFAULT_ARBITER_CONFIG } from '../types.ts';

/** 模型在链路里承担的角色。同一个模型可能被不同角色共用（例如都用 bge-m3）。 */
export type ModelRole = 'embedding' | 'arbiter';

export interface ModelNeed {
  role: ModelRole;
  /** OpenAI 兼容端点，已去掉尾部斜杠。 */
  baseUrl: string;
  model: string;
  /** 第一个提出这个需求的员工，排错时告诉用户"是谁要用"。 */
  wakerId: string;
}

export interface ModelCheck {
  need: ModelNeed;
  /** ok = 已加载；missing = 端点通但没有这个模型；unknown = 端点不可达。 */
  state: 'ok' | 'missing' | 'unknown';
}

const trimUrl = (u: string): string => u.replace(/\/+$/, '');

/**
 * 收集"启用的员工 + 非 single 模式"真正需要的模型。
 *
 * 为什么跳过 single：它不存在"切不切"这个动作，向量与仲裁都不会被调用；
 * 把这些模型列成必装，只会让只想要单会话的用户莫名其妙地看到红字。
 */
export function collectModelNeeds(recs: WakerRecord[]): ModelNeed[] {
  const uniq = new Map<string, ModelNeed>();
  for (const rec of recs) {
    if (rec.def.enabled === false) continue;
    const s = rec.def.session;
    if (!s || s.mode === 'single') continue;

    const add = (role: ModelRole, baseUrl: string, model: string): void => {
      const url = trimUrl(baseUrl);
      const id = model.trim();
      if (!id) return;
      const key = `${role}|${url}|${id}`;
      if (!uniq.has(key)) uniq.set(key, { role, baseUrl: url, model: id, wakerId: rec.def.id });
    };

    add('embedding', s.semantic.baseUrl, s.semantic.model);
    const arb = s.arbiter ?? DEFAULT_ARBITER_CONFIG;
    if (arb.enabled !== false) add('arbiter', arb.baseUrl, arb.model);
  }
  return [...uniq.values()];
}

/**
 * 对照探针结果，算出每个需求的最终状态。
 *
 * `available` 的 value 为 null 表示端点不可达（没装 LM Studio / 没起服务）——
 * 这和"服务在、但模型没加载"是两种不同的修法，必须分开告诉用户。
 */
export function checkModelNeeds(
  needs: ModelNeed[],
  available: Map<string, Set<string> | null>,
): ModelCheck[] {
  return needs.map((need) => {
    const ids = available.get(need.baseUrl);
    if (ids === null || ids === undefined) return { need, state: 'unknown' as const };
    return { need, state: ids.has(need.model) ? ('ok' as const) : ('missing' as const) };
  });
}

/** 一句人能照着做的提示。 */
export function hintOf(check: ModelCheck): string {
  const { need, state } = check;
  if (state === 'ok') return '';
  if (state === 'unknown') {
    return `端点不可达：${need.baseUrl}（装好 LM Studio 后重跑，或设置 WAKER_LLM_BASE_URL）`;
  }
  const what = need.role === 'embedding' ? '语义召回' : '话题裁决';
  const env =
    need.role === 'embedding'
      ? 'WAKER_EMBED_MODEL'
      : 'WAKER_ARBITER_MODEL';
  return `${what}需要 ${need.model}：在 LM Studio 里搜同名模型加载，或设 ${env} 换成别的`;
}
