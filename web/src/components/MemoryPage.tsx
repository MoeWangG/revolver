import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Brain, ChevronDown, ChevronRight, FileText, Layers, Shield, User } from 'lucide-react';
import { fetchSessionMessages, type ChatMessage } from '../api';
import Md from './Md';

/**
 * 记忆视图（7 区）。
 *
 * 当前是**只读投影**：L4 块还没开始产（阶段 1），所以 L3 列表先展示"未切块的历史会话"，
 * 并明确标注「未切块」。**不拿 session 假装成块**——否则用户会以为切块已经生效了。
 *
 * 布局：block1 顶部 L1 入口 / block2 bots / block3 一列两段（L2 折叠卡 + L3 列表）
 *      / block4 L4 对话 / block5|block6 交付物清单与详情（并排、可拖）。
 */
interface WakerBrief {
  id: string;
  name: string;
  role: string;
}

interface SessionBrief {
  wakerId: string;
  wakerName: string;
  sessionId: string;
  name: string;
  /** 话题标题（模型起的名字优先，回落到派生标题）。 */
  title?: string;
  /** 会话卡：L3 目标的摘要雏形（阶段 1 之前先用它，不伪造目标）。 */
  cardSummary?: string;
  messageCount: number;
  lastActiveAt: string;
  lastPrompt?: string;
  running?: boolean;
}

/** L2：本 bot 的私有记忆条目（直接来自记忆库，与召回同一份数据）。 */
interface L2Row {
  id: string;
  content: string;
  category: string;
  source: string;
  createdAt: number;
}

interface MemoryData {
  wakers: WakerBrief[];
  sessions: SessionBrief[];
  blocks: BlockBrief[];
  l2: L2Row[];
  l2Error?: string;
}

/** L4 块：一个块通常对应一个会话（阶段 1 的粒度），带目标名、摘要与交付物。 */
interface BlockBrief {
  id: string;
  wakerId: string;
  goalId?: string;
  goalName?: string;
  sessionId: string;
  status: 'open' | 'closed';
  summary?: string;
  deliverables?: string[];
  createdAt: string;
}

function relTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diff = Date.now() - t;
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  return new Date(t).toLocaleDateString('zh-CN');
}

function initial(name: string): string {
  return name.trim().slice(0, 1).toUpperCase() || '?';
}

export default function MemoryPage(): React.ReactElement {
  const [data, setData] = useState<MemoryData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wakerId, setWakerId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [msgLoading, setMsgLoading] = useState(false);
  // 默认折叠：L3 目标是第一眼要看的东西，L2 一展开就把列表挤没了
  const [l2Open, setL2Open] = useState(false);
  const [l1Open, setL1Open] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** 发送成功后自增，强制重拉消息（sessionId 没变时 effect 不会自己触发）。 */
  const [tick, setTick] = useState(0);
  /** 右侧交付物区宽度；拖动分隔条改它。 */
  const [rightW, setRightW] = useState(300);
  const dragging = useRef(false);

  const load = useCallback(async (wid?: string | null) => {
    try {
      const q = wid ? `?wakerId=${encodeURIComponent(wid)}` : '';
      const r = await fetch(`/api/memory${q}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const body = (await r.json()) as MemoryData;
      setData(body);
      setError(null);
      setWakerId((cur) => cur ?? body.wakers[0]?.id ?? null);
    } catch (e) {
      setError((e as Error)?.message ?? String(e));
    }
  }, []);

  // 首屏先拿 bot 列表；L2 是**按 bot 查的**，必须等选中 bot 之后再请求一次——
  // 不带 wakerId 时后端不查记忆库，页面会永远显示"还没有私有记忆"（踩过一次）。
  useEffect(() => {
    void load(null);
  }, [load]);
  useEffect(() => {
    if (wakerId) void load(wakerId);
  }, [wakerId, load]);

  const wakers = data?.wakers ?? [];
  const sessionsOfWaker = useMemo(
    () => (data?.sessions ?? []).filter((s) => s.wakerId === wakerId),
    [data, wakerId],
  );
  const blocksOfWaker = useMemo(
    () => (data?.blocks ?? []).filter((b) => b.wakerId === wakerId),
    [data, wakerId],
  );
  /** 按目标分组：`goalId` 是归并后的稳定标识，没有就回落到名字。 */
  const goalGroups = useMemo(() => {
    const m = new Map<string, { name: string; list: BlockBrief[] }>();
    for (const b of blocksOfWaker) {
      const key = b.goalId || b.goalName || '未归类';
      const g = m.get(key) ?? { name: b.goalName || '未命名目标', list: [] };
      g.list.push(b);
      m.set(key, g);
    }
    return [...m.values()].sort((a, b) => b.list.length - a.list.length);
  }, [blocksOfWaker]);

  /** 还没被抽成块的会话：L3 列表里单独一组，标清"未切块"。 */
  const blockSessionIds = useMemo(() => new Set(blocksOfWaker.map((b) => b.sessionId)), [blocksOfWaker]);
  const unblocked = useMemo(
    () => sessionsOfWaker.filter((s) => !blockSessionIds.has(s.sessionId)),
    [sessionsOfWaker, blockSessionIds],
  );
  /** 交付物清单直接来自各块的 deliverables —— 这是块 5 的唯一数据源。 */
  const deliverables = useMemo(() => {
    const out: Array<{
      key: string;
      text: string;
      blockId: string;
      goal: string;
      sessionId: string;
    }> = [];
    for (const b of blocksOfWaker) {
      for (const [i, d] of (b.deliverables ?? []).entries()) {
        out.push({
          key: `${b.id}-${i}`,
          text: d,
          blockId: b.id,
          goal: b.goalName || b.summary?.slice(0, 16) || b.id,
          sessionId: b.sessionId,
        });
      }
    }
    return out;
  }, [blocksOfWaker]);
  const [pickDeliverable, setPickDeliverable] = useState<string | null>(null);
  const currentDeliverable = deliverables.find((d) => d.key === pickDeliverable) ?? null;
  const wakerName = wakers.find((w) => w.id === wakerId)?.name ?? wakerId ?? '';

  // 切 bot 时落到它最新的会话，避免出现"选了 bot 但对话区是空的"
  useEffect(() => {
    if (!wakerId) return;
    setSessionId((cur) => {
      if (cur && sessionsOfWaker.some((s) => s.sessionId === cur)) return cur;
      return sessionsOfWaker[0]?.sessionId ?? null;
    });
  }, [wakerId, sessionsOfWaker]);

  useEffect(() => {
    if (!wakerId || !sessionId) {
      setMessages([]);
      return;
    }
    let alive = true;
    setMsgLoading(true);
    void fetchSessionMessages(wakerId, sessionId)
      .then((msgs) => {
        if (alive) setMessages(msgs);
      })
      .catch(() => {
        if (alive) setMessages([]);
      })
      .finally(() => {
        if (alive) setMsgLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [wakerId, sessionId, tick]);

  /**
   * 在记忆视图里直接对话。
   *
   * 走的是看板已有的 `/api/talk`（与网页聊天窗同一条链路），不是新开一套发送逻辑——
   * 否则两侧的会话归属、附件清理、失败标记会各写一遍。
   *
   * 注意它是**同步等模型**的：本地 26B 一轮十几秒，期间按钮禁用并写清"回答中"，
   * 不给用户一个看起来卡住的界面。
   */
  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || !wakerId || sending) return;
    setSending(true);
    setSendErr(null);
    try {
      const r = await fetch('/api/talk', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wakerId, message: text, sessionId: sessionId ?? undefined }),
      });
      const body = (await r.json()) as { error?: string; sessionId?: string; blockRotated?: boolean };
      if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
      setDraft('');
      setNotice(body.blockRotated ? '判定为新的一件事，已开新块' : null);
      if (body.sessionId) setSessionId(body.sessionId);
      setTick((t) => t + 1);
      void load(wakerId);
    } catch (e) {
      setSendErr((e as Error)?.message ?? String(e));
    } finally {
      setSending(false);
    }
  }, [draft, wakerId, sessionId, sending, load]);

  const onDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    const move = (ev: MouseEvent): void => {
      if (!dragging.current) return;
      const next = window.innerWidth - ev.clientX;
      setRightW(Math.min(Math.max(next, 220), window.innerWidth * 0.55));
    };
    const up = (): void => {
      dragging.current = false;
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }, []);

  const current = sessionsOfWaker.find((s) => s.sessionId === sessionId);

  return (
    <div className="fixed inset-x-0 bottom-0 top-14 flex flex-col bg-surface-900">
      {/* block1：L1 入口（全局共享，只有人能写） */}
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-line px-4">
        <button
          onClick={() => setL1Open((v) => !v)}
          className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] transition ${
            l1Open
              ? 'border-primary/40 bg-primary/10 text-primary'
              : 'border-line bg-black/[0.03] text-ink-muted hover:text-ink'
          }`}
        >
          <Shield size={13} />
          L1 · 用户画像与红线
          <ChevronDown size={12} className={l1Open ? 'rotate-180 transition' : 'transition'} />
        </button>
        <span className="text-[11px] text-ink-muted">所有 bot 共享 · bot 只能提案，人审才写入</span>
        <div className="ml-auto flex items-center gap-1.5 text-[11px] text-ink-muted">
          <span className="inline-flex h-1.5 w-1.5 rounded-full bg-state-ok" />
          当前 bot 已切 {blocksOfWaker.length} 块 · 交付物 {deliverables.length}
          {unblocked.length > 0 && ` · ${unblocked.length} 个会话待切`}
        </div>
      </div>

      {l1Open && (
        <div className="border-b border-line bg-black/[0.02] px-4 py-3 text-[12px] leading-relaxed text-ink-muted">
          L1 放三样东西：用户画像（语气偏好 / 雷区 / 长期目标）、组织红线、跨 bot 通用事实。
          它每一轮都无条件进 prompt，所以只能由人确认后写入；bot 的提案先进候选区，不直接生效。
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* block2：bots */}
        <aside className="flex w-[76px] shrink-0 flex-col border-r border-line">
          <div className="flex h-7 items-center justify-center text-[10px] text-ink-muted">bots</div>
          <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
            {wakers.map((w) => {
              const on = w.id === wakerId;
              const n = (data?.sessions ?? []).filter((s) => s.wakerId === w.id).length;
              return (
                <button
                  key={w.id}
                  onClick={() => setWakerId(w.id)}
                  title={`${w.name}：${w.role}`}
                  className={`mb-1.5 flex w-full flex-col items-center gap-1 rounded-lg px-1 py-2 transition ${
                    on ? 'bg-primary/10 text-primary' : 'text-ink-muted hover:bg-black/[0.04] hover:text-ink'
                  }`}
                >
                  <span
                    className={`flex h-7 w-7 items-center justify-center rounded-lg text-[12px] font-semibold ${
                      on
                        ? 'bg-gradient-to-br from-primary to-primary-deep text-white'
                        : 'bg-black/[0.05] text-ink-muted'
                    }`}
                  >
                    {initial(w.name)}
                  </span>
                  <span className="w-full truncate px-0.5 text-center text-[10px] leading-tight" title={w.name}>
                    {w.name.length > 10 ? `${w.name.slice(0, 9)}…` : w.name}
                  </span>
                  <span className="text-[9px] tabular-nums opacity-70">{n}</span>
                </button>
              );
            })}
            {!wakers.length && <div className="px-1 py-3 text-center text-[10px] text-ink-muted">暂无</div>}
          </div>
        </aside>

        {/* block3：一列两段（L2 折叠卡 + L3 列表） */}
        <aside className="flex w-[248px] shrink-0 flex-col border-r border-line">
          {/* L2 */}
          <div className="shrink-0 border-b border-line">
            <button
              onClick={() => setL2Open((v) => !v)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-ink"
            >
              <Layers size={13} className="text-primary" />
              L2 · 本 bot 的经验与状态
              <ChevronRight size={12} className={`ml-auto text-ink-muted ${l2Open ? 'rotate-90' : ''} transition`} />
            </button>
            {l2Open ? (
              <div className="max-h-60 overflow-auto px-2 pb-2">
                {(data?.l2 ?? []).map((m) => (
                  <div key={m.id} className="mb-1 rounded-lg border border-line px-2 py-1.5">
                    <div className="max-h-[2.7em] overflow-hidden text-[11px] leading-snug text-ink">
                      {m.content}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[9px] text-ink-muted">
                      <span className="rounded border border-line px-1">{m.category || '记忆'}</span>
                      {/* 记忆库的 created_at 是 **Unix 秒**；当毫秒用会显示成 1970 年 */}
                      <span>{m.createdAt ? relTime(new Date(m.createdAt * 1000).toISOString()) : ''}</span>
                    </div>
                  </div>
                ))}
                {!data?.l2?.length && (
                  <div className="px-1 py-2 text-[11px] leading-relaxed text-ink-muted">
                    {data?.l2Error
                      ? `记忆服务未响应：${data.l2Error}`
                      : '这个 bot 还没有私有记忆。对话几轮后由记忆抽取自动入库；L2 只属于当前 bot，不共享。'}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-3 px-3 pb-2 text-[11px] text-ink-muted">
                <span>{data?.l2?.length ?? 0} 条私有记忆</span>
                {data?.l2Error && <span className="text-state-warn">服务未响应</span>}
              </div>
            )}
          </div>

          {/* L3 */}
          <div className="flex h-7 shrink-0 items-center gap-1.5 px-3 text-[10px] text-ink-muted">
            L3 · 目标
            <span className="rounded border border-line px-1 text-[9px]">
              {goalGroups.length} 目标 · {blocksOfWaker.length} 块
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-2 pb-3">
            {goalGroups.map((g) => (
              <div key={g.name} className="mb-2">
                <div className="flex items-center gap-1.5 px-1 py-1">
                  <span className="truncate text-[11px] font-medium text-ink">{g.name}</span>
                  <span className="ml-auto shrink-0 text-[9px] text-ink-muted">{g.list.length}</span>
                </div>
                {g.list.map((b) => {
                  const on = b.sessionId === sessionId;
                  return (
                    <button
                      key={b.id}
                      onClick={() => setSessionId(b.sessionId)}
                      className={`mb-1 w-full rounded-lg border px-2 py-1.5 text-left transition ${
                        on ? 'border-primary/40 bg-primary/[0.06]' : 'border-line hover:border-primary/40'
                      }`}
                    >
                      <div className="max-h-[2.7em] overflow-hidden text-[10px] leading-snug text-ink-muted">
                        {b.summary || '(无摘要)'}
                      </div>
                      <div className="mt-0.5 text-[9px] text-ink-muted">
                        {b.status === 'open' ? '进行中' : '已归档'} · {relTime(b.createdAt)}
                        {(b.deliverables?.length ?? 0) > 0 && ` · 交付物 ${b.deliverables!.length}`}
                      </div>
                    </button>
                  );
                })}
              </div>
            ))}
            {unblocked.length > 0 && (
              <div className="px-1 pb-1 pt-2 text-[9px] text-ink-muted">未切块的历史会话</div>
            )}
            {unblocked.map((s) => {
              const on = s.sessionId === sessionId;
              return (
                <button
                  key={s.sessionId}
                  onClick={() => setSessionId(s.sessionId)}
                  className={`mb-1 w-full rounded-lg border px-2.5 py-2 text-left transition ${
                    on ? 'border-primary/40 bg-primary/[0.06]' : 'border-transparent hover:bg-black/[0.04]'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[12px] text-ink">{s.title || s.name}</span>
                    {s.running && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />}
                  </div>
                  {s.cardSummary && (
                    <div className="mt-0.5 max-h-[2.7em] overflow-hidden text-[10px] leading-snug text-ink-muted">
                      {s.cardSummary}
                    </div>
                  )}
                  <div className="mt-0.5 truncate text-[10px] text-ink-muted">
                    {s.messageCount} 条 · {relTime(s.lastActiveAt)}
                  </div>
                </button>
              );
            })}
            {!sessionsOfWaker.length && !blocksOfWaker.length && (
              <div className="px-2 py-6 text-center text-[11px] text-ink-muted">这个 bot 还没有对话</div>
            )}
          </div>
        </aside>

        {/* block4：L4 对话 */}
        <section className="flex min-w-0 flex-1 flex-col border-r border-line">
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-4">
            <FileText size={13} className="text-ink-muted" />
            <span className="truncate text-[12px] font-medium text-ink">
              {current?.name ?? '未选择对话'}
            </span>
            {current && (
              <span className="ml-auto text-[10px] text-ink-muted">
                {current.messageCount} 条 · {relTime(current.lastActiveAt)}
              </span>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
            {msgLoading && <div className="py-6 text-center text-[11px] text-ink-muted">加载中…</div>}
            {!msgLoading && !messages.length && (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-ink-muted">
                <User size={20} className="opacity-40" />
                <div className="text-[12px]">还没有可显示的消息</div>
                <div className="text-[11px] opacity-70">块稳定后这里会按 L4 区间加载原文</div>
              </div>
            )}
            {messages.map((m, i) => {
              if (m.compaction) {
                return (
                  <div key={i} className="my-3 text-center text-[10px] text-ink-muted">
                    — 上下文在此处压缩过（记录完整保留）—
                  </div>
                );
              }
              const mine = m.role === 'user';
              return (
                <div key={i} className={`mb-3 flex ${mine ? 'justify-end' : 'justify-start'}`}>
                  <div
                    className={`max-w-[78%] break-words rounded-xl px-3 py-2 text-[12.5px] leading-relaxed ${
                      mine
                        ? 'whitespace-pre-wrap bg-primary/10 text-ink'
                        : 'border border-line bg-black/[0.025] text-ink'
                    }`}
                  >
                    {/* 助手回复走统一 Markdown 渲染：模型大量用 **加粗** / 列表，
                        按纯文本显示就是一堆源码符号（与 AgentChatDialog 同一套口径） */}
                    {mine ? m.text || '（空）' : <Md text={m.text || '（空）'} />}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="shrink-0 border-t border-line px-3 py-2">
            {sendErr && <div className="mb-1 text-[11px] text-state-bad">{sendErr}</div>}
            {notice && !sendErr && <div className="mb-1 text-[11px] text-state-ok">{notice}</div>}
            <div className="flex items-end gap-2">
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
                rows={2}
                disabled={sending || !wakerId}
                placeholder={
                  sending ? '正在回答…（本地模型可能要十几秒）' : '对当前块说点什么（Enter 发送，Shift+Enter 换行）'
                }
                className="min-h-[52px] flex-1 resize-none rounded-lg border border-line bg-black/[0.03] px-3 py-2 text-[12.5px] leading-relaxed text-ink outline-none transition placeholder:text-ink-muted/60 focus:border-primary/50 disabled:opacity-60"
              />
              <button
                onClick={() => void send()}
                disabled={sending || !draft.trim() || !wakerId}
                className="rounded-lg bg-primary px-3 py-2 text-[12px] font-medium text-white transition hover:bg-primary-deep disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sending ? '回答中…' : '发送'}
              </button>
            </div>
            <div className="mt-1 text-[10px] text-ink-muted">
              新 turn 暂落在当前会话的尾块；判定「这是另一件事」时自动开新块（阶段 2 接入判定与召回）
            </div>
          </div>
        </section>

        {/* 拖动分隔条 */}
        <div
          onMouseDown={onDragStart}
          className="w-1 shrink-0 cursor-col-resize bg-line/40 transition hover:bg-primary/40"
          title="拖动调整交付物区域宽度"
        />

        {/* block5 | block6：交付物清单 与 详情（并排、可拖） */}
        <aside className="flex shrink-0" style={{ width: rightW }}>
          <div className="flex w-[190px] shrink-0 flex-col border-l border-line">
            <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line px-3 text-[12px] text-ink">
              <FileText size={13} className="text-primary" />
              交付物
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-2 py-2">
              {deliverables.map((d) => {
                const on = d.key === pickDeliverable;
                return (
                  <button
                    key={d.key}
                    onClick={() => setPickDeliverable(d.key)}
                    className={`mb-1 w-full rounded-lg border px-2 py-1.5 text-left transition ${
                      on ? 'border-primary/40 bg-primary/[0.06]' : 'border-line hover:border-primary/40'
                    }`}
                  >
                    <div className="max-h-[3.2em] overflow-hidden text-[11px] leading-snug text-ink">{d.text}</div>
                    <div className="mt-0.5 truncate text-[9px] text-ink-muted">{d.goal}</div>
                  </button>
                );
              })}
              {!deliverables.length && (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-2 text-center text-ink-muted">
                  <div className="text-[11px]">还没有交付物</div>
                  <div className="text-[10px] leading-relaxed opacity-70">
                    点「waker blocks build」跑一次块抽取，产物会落这里
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="flex min-w-0 flex-1 flex-col border-l border-line">
            <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line px-3 text-[12px] text-ink">
              <Brain size={13} className="text-ink-muted" />
              详情
            </div>
            {currentDeliverable ? (
              <div className="min-h-0 flex-1 overflow-auto px-3 py-3">
                <div className="text-[12.5px] leading-relaxed text-ink">{currentDeliverable.text}</div>
                <dl className="mt-3 space-y-1.5 border-t border-line pt-2 text-[10px] text-ink-muted">
                  <div>
                    <dt className="inline opacity-70">所属目标：</dt>
                    <dd className="inline">{currentDeliverable.goal}</dd>
                  </div>
                  <div>
                    <dt className="inline opacity-70">产出 bot：</dt>
                    <dd className="inline">{wakerName}</dd>
                  </div>
                  <div>
                    <dt className="inline opacity-70">块：</dt>
                    <dd className="inline font-mono">{currentDeliverable.blockId}</dd>
                  </div>
                </dl>
                <button
                  onClick={() => setSessionId(currentDeliverable.sessionId)}
                  className="mt-3 rounded-lg border border-line px-2.5 py-1 text-[11px] text-primary transition hover:border-primary/40"
                >
                  跳到这个块
                </button>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-[11px] leading-relaxed text-ink-muted">
                选一条交付物看它的原文、产出块和产出 bot
              </div>
            )}
          </div>
        </aside>
      </div>

      {error && (
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-lg border border-state-bad/40 bg-state-bad/10 px-3 py-1.5 text-[11px] text-state-bad">
          读取记忆视图失败：{error}
        </div>
      )}
    </div>
  );
}
