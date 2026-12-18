// 模块：自动更新大纲引擎（内嵌于故事神谕·大纲版）
// 作用：
// 1. 严格遵守开局保护：进卡、加载聊天、开场白、切开场白、点击开关瞬间、以及未达到开局延后轮数前绝不自动触发；
// 2. 与正文重写插件（AutoRewriteAPI）协同：首稿待重写期间不计数、不触发，待重写定稿后才计数与更新；
// 3. 后台调用故事神谕所选的「大纲编写模型」(outline) 与「独立复核模型」(outlineAudit)，将定稿写入「<角色>-剧情指导」并同步记录到神谕大纲房间；
// 4. 暴露 globalThis.StoryOracleOutlineAPI 供 LoreCodex 与 SillyTavern-Auto-Rewrite 只读读取当前激活大纲。
import { LOG_PREFIX } from './constants.js';
import { getLoreModes, getOutlinePluginSettings, updateLoreModes } from './settings.js';
import { buildOutlineRequestBundle, runOutlineAudit, runOutlineDraft } from './prompt.js';
import { buildLoreTraceDetailsHtml, normalizeReviewedOutput } from './orchestrator.js';
import { autoInjectOutlineToWorldInfo, readActivePlotGuides } from './outline-inject.js';
import { extractTagNameFromTemplate, getCurrentTemplate } from './tags.js';
import { showToast } from './toast.js';

const META_KEY = 'storyOracleOutlineAuto';
const API_SYMBOL = Symbol.for('st.story-oracle-outline.api.v1');

let soApi = null;
let installed = false;
let running = false;
let activeAbort = null;
let cachedGuides = [];
let cachedGuidesChatId = '';
let lastStatusText = '待机中';
let unsubscribeRewrite = null;
const statusListeners = new Set();
const eventSubscriptions = [];
const settlingFloors = new Set();

function notifyStatus(text) {
  if (typeof text === 'string' && text) lastStatusText = text;
  const payload = { running, status: lastStatusText, guidesCount: cachedGuides.length };
  for (const fn of [...statusListeners]) {
    try { fn(payload); } catch { /* ignore */ }
  }
}

export function subscribeAutoTakeoverStatus(fn) {
  if (typeof fn !== 'function') return () => {};
  statusListeners.add(fn);
  return () => { statusListeners.delete(fn); };
}

export function getAutoTakeoverStatus() {
  return { running, status: lastStatusText, guidesCount: cachedGuides.length };
}

function getCtx() {
  return soApi?.context?.getContext?.() || globalThis.SillyTavern?.getContext?.() || null;
}

function currentChatId(ctx) {
  return String(ctx?.getCurrentChatId?.() ?? ctx?.chatId ?? ctx?.chat_id ?? '');
}

function isSingleChat(ctx) {
  return Boolean(ctx && !ctx.groupId && ctx.characterId !== null && ctx.characterId !== undefined);
}

function ensureChatState(ctx) {
  if (!ctx) return null;
  ctx.chatMetadata ??= {};
  const raw = ctx.chatMetadata[META_KEY];
  if (!raw || typeof raw !== 'object') {
    ctx.chatMetadata[META_KEY] = {
      chapterTurns: 0,
      lastCountedFloor: -1,
      lastOutlineFloor: -1,
    };
  }
  return ctx.chatMetadata[META_KEY];
}

/**
 * 统计当前聊天中已完成的真实「用户发言 + AI 回复」回合数（严格排除开场白 0 楼与系统消息）。
 */
export function countCompletedExchanges(chat) {
  if (!Array.isArray(chat) || chat.length < 2) return 0;
  let count = 0;
  let sawUser = false;
  for (let i = 1; i < chat.length; i++) {
    const m = chat[i];
    if (!m || m.is_system) continue;
    if (m.extra?.auto_rewrite_temporary) continue;
    if (m.is_user) {
      sawUser = true;
    } else if (sawUser && typeof m.mes === 'string' && m.mes.trim() && m.mes.trim() !== '...') {
      count += 1;
      sawUser = false;
    }
  }
  return count;
}

export async function refreshActivePlotGuides(ctxOverride = null) {
  const ctx = ctxOverride || getCtx();
  const cid = currentChatId(ctx);
  try {
    const guides = await readActivePlotGuides(ctx);
    cachedGuides = Array.isArray(guides) ? guides : [];
    cachedGuidesChatId = cid;
    notifyStatus();
    return cachedGuides.map((g) => ({ ...g }));
  } catch {
    return [];
  }
}

export function getActivePlotGuides() {
  const ctx = getCtx();
  const cid = currentChatId(ctx);
  if (cid && cachedGuidesChatId && cid !== cachedGuidesChatId) return [];
  return cachedGuides.map((g) => ({ ...g }));
}

function appendToOutlineRoom(api, ctx, text) {
  try {
    const isOutlineOpen = Boolean(globalThis.document?.getElementById?.('so-window')?.classList?.contains?.('so-outline-on'));
    if (isOutlineOpen && typeof api?.appendReply === 'function') {
      api.appendReply(text, { render: 'markdown' });
      return;
    }
    if (ctx?.chatMetadata && typeof ctx.chatMetadata === 'object') {
      const list = Array.isArray(ctx.chatMetadata.storyOracle_convo_outline)
        ? ctx.chatMetadata.storyOracle_convo_outline
        : (ctx.chatMetadata.storyOracle_convo_outline = []);
      list.push({
        id: Date.now(),
        role: 'assistant',
        content: text,
      });
      try { ctx.saveChat?.(); } catch { /* ignore */ }
    }
  } catch (e) {
    console.warn(LOG_PREFIX + '同步大纲记录到大纲房间失败:', e);
  }
}

export async function runAutoOutlineNow({ reason = 'manual', userPrompt = '' } = {}) {
  if (running) {
    if (reason === 'manual') showToast('正在生成大纲，请稍候完成', 'warning');
    return { ok: false, reason: 'busy' };
  }
  const api = soApi || globalThis.StoryOracleAPI;
  const ctx = getCtx();
  if (!api || typeof api.run !== 'function' || !ctx) {
    if (reason === 'manual') showToast('故事神谕接口尚未就绪，暂无法生成大纲', 'warning');
    return { ok: false, reason: 'unavailable' };
  }
  if (!isSingleChat(ctx)) {
    if (reason === 'manual') showToast('仅单角色聊天支持自动写入剧情指导世界书', 'warning');
    return { ok: false, reason: 'not-single-chat' };
  }

  const chatIdAtStart = currentChatId(ctx);
  const template = getCurrentTemplate();
  const tagName = (template && extractTagNameFromTemplate(template.content)) || 'plot_outline';
  const cfg = getOutlinePluginSettings(ctx);
  const promptText = String(userPrompt || '').trim() || (
    reason === 'auto'
      ? '请承接当前故事最新进展，按所选大纲模板编写下一阶段剧情大纲。'
      : '请结合当前故事进展与角色设定，按所选大纲模板编写本阶段剧情大纲。'
  );

  running = true;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  activeAbort = controller;
  notifyStatus(cfg.independentAudit ? '第 1/2 步：正在用大纲编写模型起草…' : '正在用大纲编写模型生成大纲…');

  try {
    const bundle = await buildOutlineRequestBundle(promptText, ctx, api, {
      signal: controller?.signal || null,
      forBackground: true,
      onStatus: (msg) => notifyStatus(msg),
    });
    if (currentChatId(getCtx()) !== chatIdAtStart) {
      notifyStatus('聊天已切换，已取消本次大纲更新');
      return { ok: false, reason: 'chat-changed' };
    }

    let lastProgressAt = 0;
    const onPreview = (text) => {
      const now = Date.now();
      if (now - lastProgressAt < 250) return;
      lastProgressAt = now;
      const s = String(text || '');
      if (s.includes('📚') || s.includes('🎬')) notifyStatus(s.split('\n')[0].slice(0, 140));
      else notifyStatus(`${s.slice(0, 18).replace(/\s+/g, ' ')}…（已输出 ${s.length} 字）`);
    };

    const draft = await runOutlineDraft(bundle, api, {
      signal: controller?.signal,
      onStatus: (m) => notifyStatus(m),
      onPreview,
      stepLabel: cfg.independentAudit ? '第 1/2 步 · 正在起草大纲初稿' : '正在生成大纲',
    });
    if (currentChatId(getCtx()) !== chatIdAtStart) {
      notifyStatus('聊天已切换，已取消本次大纲更新');
      return { ok: false, reason: 'chat-changed' };
    }

    let finalRaw = draft.text;
    let trace = draft.trace;
    if (cfg.independentAudit) {
      notifyStatus('第 2/2 步：正在用独立复核模型审稿修订…');
      const audit = await runOutlineAudit(bundle, api, draft, {
        signal: controller?.signal,
        onStatus: (m) => notifyStatus(m),
        onPreview,
        userRequest: promptText,
      });
      finalRaw = audit.text;
      if (audit.trace?.hops) {
        trace = trace
          ? { ...trace, queries: [...trace.queries, ...audit.trace.queries], sceneCount: trace.sceneCount + audit.trace.sceneCount, hops: trace.hops + audit.trace.hops }
          : audit.trace;
      }
      if (currentChatId(getCtx()) !== chatIdAtStart) {
        notifyStatus('聊天已切换，已取消本次大纲更新');
        return { ok: false, reason: 'chat-changed' };
      }
    }

    const finalText = normalizeReviewedOutput(finalRaw, bundle.tagName || tagName);
    if (!finalText) throw new Error('模型未返回有效的大纲内容');

    const injected = await autoInjectOutlineToWorldInfo(finalText, { tagName: bundle.tagName || tagName });
    if (!injected.ok) {
      throw new Error(injected.error || '写入世界书失败');
    }

    const traceHtml = buildLoreTraceDetailsHtml(trace);
    const roomText = traceHtml ? `${traceHtml}\n\n${finalText}` : finalText;
    appendToOutlineRoom(api, getCtx(), roomText);
    await refreshActivePlotGuides(getCtx());

    const liveCtx = getCtx();
    const state = ensureChatState(liveCtx);
    if (state && Array.isArray(liveCtx?.chat)) {
      state.chapterTurns = 0;
      state.lastOutlineFloor = liveCtx.chat.length - 1;
      state.lastCountedFloor = Math.max(state.lastCountedFloor, liveCtx.chat.length - 1);
      try { liveCtx.saveChat?.(); } catch { /* ignore */ }
    }

    const msg = `大纲已更新并写入「${injected.comment}」${injected.notice ? `（${injected.notice}）` : ''}`;
    notifyStatus(msg);
    showToast(msg, 'success');
    return { ok: true, comment: injected.comment, bookName: injected.bookName, tagName: injected.tagName, text: finalText };
  } catch (error) {
    if (error?.name === 'AbortError') {
      notifyStatus('已取消本次大纲更新');
      return { ok: false, reason: 'aborted' };
    }
    const errMsg = error?.message || String(error);
    notifyStatus('大纲更新未完成：' + errMsg);
    showToast('大纲生成失败：' + errMsg, 'warning');
    return { ok: false, error: errMsg };
  } finally {
    if (activeAbort === controller) activeAbort = null;
    running = false;
    notifyStatus();
  }
}

export async function handleFloorSettled(floorIndex, { type = 'normal', fromAutoRewrite = false } = {}) {
  const ctx = getCtx();
  if (!ctx || !isSingleChat(ctx)) return { triggered: false, reason: 'not-single-chat' };
  const idx = Number(floorIndex);
  // 严格开局保护：绝不响应开场白（0 楼）或 first_message
  if (!Number.isInteger(idx) || idx <= 0 || type === 'first_message') {
    return { triggered: false, reason: 'opening-floor' };
  }
  const msg = ctx.chat?.[idx];
  if (!msg || msg.is_user || msg.is_system || !msg.mes?.trim() || msg.mes.trim() === '...') {
    return { triggered: false, reason: 'not-ai-reply' };
  }

  // 与正文重写插件协同：如果首稿正在等待自动重写，暂不计数也不触发大纲生成
  if (!fromAutoRewrite && globalThis.AutoRewriteAPI?.shouldDeferPostReply?.(idx)) {
    return { triggered: false, reason: 'deferred-for-auto-rewrite' };
  }

  const cfg = getOutlinePluginSettings(ctx);
  if (!cfg.autoTakeover) {
    return { triggered: false, reason: 'auto-off' };
  }

  const state = ensureChatState(ctx);
  // 幂等去重 + 并发锁：同一楼层在同一次事件波内（如 MESSAGE_RECEIVED 与 AutoRewriteAPI 同时到达）绝不重复计数或并发触发
  const floorKey = `${currentChatId(ctx)}:${idx}`;
  if (idx <= state.lastCountedFloor || settlingFloors.has(floorKey)) {
    return { triggered: false, reason: 'already-counted' };
  }
  settlingFloors.add(floorKey);
  state.lastCountedFloor = idx;

  try {
    const guides = await refreshActivePlotGuides(ctx);
    const hasActiveChapterOutline = guides.some((g) => (g.tagName || 'plot_outline').toLowerCase() === 'plot_outline');

    if (!hasActiveChapterOutline) {
      // 尚无首章大纲：严格遵守开局延后轮数（warmupTurns）保护
      if (cfg.warmupTurns === 0) {
        notifyStatus('自动更新已开启（等待手动创建首章大纲后再自动续写）');
        return { triggered: false, reason: 'warmup-manual-first' };
      }
      const completed = countCompletedExchanges(ctx.chat);
      if (completed < cfg.warmupTurns) {
        notifyStatus(`开局延后保护中（已完成 ${completed}/${cfg.warmupTurns} 轮对话）`);
        return { triggered: false, reason: 'warmup-guard' };
      }
      if (idx < (Number(state.retryAfterFloor) || 0)) return { triggered: false, reason: 'retry-backoff' };
      const result = await runAutoOutlineNow({ reason: 'auto' });
      if (!result?.ok && result?.reason !== 'busy') state.retryAfterFloor = idx + 4;
      return { triggered: true, result };
    }

    state.chapterTurns = (Number(state.chapterTurns) || 0) + 1;
    if (state.chapterTurns < cfg.intervalTurns) {
      notifyStatus(`当前章节已推进 ${state.chapterTurns}/${cfg.intervalTurns} 轮`);
      return { triggered: false, reason: 'interval-not-reached' };
    }

    const result = await runAutoOutlineNow({ reason: 'auto' });
    // 失败后不要每一轮都重试（会反复消耗额度）：退回到 2 轮之后再试
    if (!result?.ok && result?.reason !== 'busy') state.chapterTurns = Math.max(0, cfg.intervalTurns - 2);
    return { triggered: true, result };
  } finally {
    settlingFloors.delete(floorKey);
  }
}

export function installAutoTakeover(api) {
  if (installed) return;
  installed = true;
  soApi = api;

  const publicApi = {
    version: 1,
    getActivePlotGuides,
    refreshActivePlotGuides,
    runAutoOutlineNow,
    getSettings: () => getOutlinePluginSettings(),
    getLoreModes: () => getLoreModes(getCtx()),
    setLoreModes: (patch) => updateLoreModes(patch, getCtx()),
  };
  globalThis.StoryOracleOutlineAPI = publicApi;
  globalThis[API_SYMBOL] = publicApi;

  const ctx = getCtx();
  const es = ctx?.eventSource;
  const et = ctx?.eventTypes || ctx?.event_types || {};
  const on = (event, fn) => {
    if (!es || !event || typeof es.on !== 'function') return;
    es.on(event, fn);
    eventSubscriptions.push([event, fn]);
  };

  // CHAT_CHANGED 只刷新缓存与界面，绝不自动生成大纲！
  on(et.CHAT_CHANGED || 'chat_id_changed', () => {
    try { activeAbort?.abort?.(); } catch { /* ignore */ }
    void refreshActivePlotGuides();
    try { globalThis.document?.dispatchEvent?.(new Event('so-outline-chat-changed')); } catch { /* ignore */ }
  });

  on(et.MESSAGE_RECEIVED || 'message_received', (id, type) => {
    if (type === 'first_message' || type === 'quiet') return;
    void handleFloorSettled(id, { type, fromAutoRewrite: false });
  });

  // 若用户安装了 SillyTavern-Auto-Rewrite，监听其定稿通知以在重写完成后精准计数
  const bindAutoRewrite = () => {
    if (unsubscribeRewrite || typeof globalThis.AutoRewriteAPI?.subscribe !== 'function') return;
    unsubscribeRewrite = globalThis.AutoRewriteAPI.subscribe((state) => {
      if (state?.settled && Number.isInteger(state.settled.index)) {
        void handleFloorSettled(state.settled.index, { type: 'swipe', fromAutoRewrite: true });
      }
    });
  };
  bindAutoRewrite();
  on(et.APP_READY || 'app_ready', () => {
    bindAutoRewrite();
    void refreshActivePlotGuides();
  });

  void refreshActivePlotGuides();
}

export function uninstallAutoTakeover() {
  installed = false;
  try { activeAbort?.abort?.(); } catch { /* ignore */ }
  activeAbort = null;
  running = false;
  settlingFloors.clear();
  unsubscribeRewrite?.();
  unsubscribeRewrite = null;
  const ctx = getCtx();
  const es = ctx?.eventSource;
  for (const [event, fn] of eventSubscriptions.splice(0)) {
    try { es?.removeListener?.(event, fn); } catch { /* ignore */ }
  }
  if (globalThis.StoryOracleOutlineAPI?.version === 1) delete globalThis.StoryOracleOutlineAPI;
  if (globalThis[API_SYMBOL]) delete globalThis[API_SYMBOL];
}
