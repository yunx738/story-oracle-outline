// 模块：大纲编排、单次精准司书检索协同（LoreCodexAPI.askLibrarian）与两步独立复核引擎
// 作用：
// 1. 跨窗口可靠读取 LoreCodexAPI（支持 iframe/顶层窗口）；
// 2. 严格控制请求次数（绝不多轮预调用、绝不重复检索）：
//    - 元数据读取走 0-LLM 的 LoreCodexAPI.getPlanningMetadata()；
//    - 原著检索在 JS 侧直接组装一条合并查询，严格只调用 1 次 LoreCodexAPI.askLibrarian(...)；
//    - 大纲编写模型严格只调用 1 次起草（modeId: 'outline'），开启独立复核时再调用 1 次复核（modeId: 'outlineAudit'），关闭复核则为 0 次；
// 3. 兼容读取命运织机（Fate-Director）当前活跃章节进度（使用 stageIndex ?? currentBeatIdx ?? 0）。
import { SANDBOX_DIRECTOR_EXTRA_GUIDANCE, SANDBOX_DIRECTOR_TEMPLATE_ID } from './builtin-templates.js';
import { sanitizePreBlock, supplementTagsForName } from './tags.js';
import { getLoreModes, normalizeLoreModes } from './settings.js';

export function getLoreCodexAPI() {
  try {
    if (globalThis.LoreCodexAPI) return globalThis.LoreCodexAPI;
  } catch { /* ignore */ }
  try {
    if (typeof window !== 'undefined' && window.LoreCodexAPI) return window.LoreCodexAPI;
  } catch { /* ignore */ }
  try {
    if (typeof window !== 'undefined' && window.parent && window.parent !== window && window.parent.LoreCodexAPI) {
      return window.parent.LoreCodexAPI;
    }
  } catch { /* ignore */ }
  return null;
}

export function readFateDirectorActiveArc(ctx) {
  const arc = ctx?.chatMetadata?.fate_director?.activeArc;
  if (!arc || typeof arc !== 'object' || arc.paused) return null;
  const beats = Array.isArray(arc.beats) ? arc.beats : [];
  const idx = Number.isInteger(arc.stageIndex)
    ? arc.stageIndex
    : (Number.isInteger(arc.currentBeatIdx) ? arc.currentBeatIdx : 0);
  const beat = beats[idx] || null;
  const title = String(arc.title || arc.name || '').trim();
  const beatTitle = String(beat?.title || beat?.name || '').trim();
  const beatTask = String(beat?.structuralTask || beat?.goal || beat?.summary || '').trim();
  if (!title && !beatTitle && !beatTask) return null;
  return {
    title,
    stageIndex: idx,
    beatCount: beats.length,
    beatTitle,
    beatTask,
  };
}

/**
 * 0-LLM 本地元数据读取：优先使用 LoreCodexAPI.getPlanningMetadata()（零模型调用），
 * 不再重复触发会跑 Tree Agent 的 prepareOraclePlanning()。
 */
export async function readZeroLlmPlanningMetadata(loreApi, { corpusId = '', currentOrder = null, lookaheadSteps = 2 } = {}) {
  if (!loreApi) return null;
  if (typeof loreApi.getPlanningMetadata === 'function') {
    try {
      const meta = await loreApi.getPlanningMetadata({
        corpusId: corpusId || undefined,
        currentOrder: currentOrder ?? undefined,
        lookaheadSteps,
      });
      if (meta && meta.enabled !== false) return meta;
    } catch (error) {
      console.warn('[故事神谕·大纲版] 读取 LoreCodex 本地元数据失败:', error);
    }
  }
  return null;
}

function formatLibrarianResponse(res) {
  if (!res) return { text: '', sceneCount: 0, engineUsed: '' };
  const engineUsed = String(res.engineUsed || '');
  let sceneCount = 0;
  if (Array.isArray(res.results)) {
    for (const r of res.results) {
      if (Array.isArray(r?.scenes)) sceneCount += r.scenes.length;
    }
  }
  if (typeof res.formattedEvidenceText === 'string' && res.formattedEvidenceText.trim()) {
    return { text: res.formattedEvidenceText.trim(), sceneCount, engineUsed };
  }
  const blocks = [];
  for (const r of Array.isArray(res.results) ? res.results : []) {
    const parts = [];
    if (r?.query) parts.push(`【检索问题】${r.query}`);
    if (r?.guide) parts.push(`【司书检索摘要】\n${r.guide}`);
    if (Array.isArray(r?.scenes) && r.scenes.length) {
      const sText = r.scenes.map((s) => {
        const title = [s.arc_title, s.title].filter(Boolean).join(' / ') || s.node_id || '原文片段';
        const tag = s.timelineLabel || s.timelineTag || '';
        return `▸ ${tag ? `${tag} ` : ''}${title}\n${String(s.text || s.summary || '').trim()}`;
      }).join('\n\n');
      parts.push(`【命中原著原文】\n${sText}`);
    }
    if (Array.isArray(r?.characters) && r.characters.length) {
      parts.push(`【相关人物设定】\n${r.characters.map((c) => (typeof c === 'string' ? c : JSON.stringify(c))).join('\n')}`);
    }
    if (parts.length) blocks.push(parts.join('\n'));
  }
  return { text: blocks.join('\n\n'), sceneCount, engineUsed };
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildLoreTraceDetailsHtml(trace) {
  if (!trace || (!trace.queries?.length && !trace.sceneCount)) return '';
  const book = trace.corpusName ? `《${escapeHtml(trace.corpusName)}》` : '原著书库';
  const engineLabel = trace.engineUsed === 'local-direct'
    ? '本地检索'
    : (trace.engineUsed ? '司书模型检索' : 'LoreCodex 检索');
  const hops = trace.hops || 1;
  const calls = trace.callCount || hops;
  const countLabel = calls > hops ? `检索 ${hops} 轮 / ${calls} 次` : `检索 ${calls} 次`;
  const summary = `已调用 LoreCodex 检索${book}（${engineLabel} · ${countLabel}，命中 ${trace.sceneCount} 段原文）`;
  const lines = trace.queries.map((q, i) => `${i + 1}. ${escapeHtml(q)}`).join('\n');
  return `<details class="so-lore-trace"><summary>${summary}</summary>\n${lines}\n</details>`;
}

const MAX_LORE_TOOL_HOPS = 2;
const MAX_LORE_CALLS_PER_TURN = 2;

export const INSPIRATION_GUIDE = `## 灵感参考小说的用法
上方列出的「灵感参考小说」不是本故事的世界观，也不是本故事的原著。请只学习名作是怎样铺设悬念、怎样用日常小事引出心理张力、怎样安排人物立场的碰撞与转折的节奏；严禁照抄其中的人物姓名、世界设定，也不要把具体桥段换个名字直接搬进来。
所有新情节都要完全立足于当前角色卡人物的性格、经历、关系与眼下的处境，原创出真正属于这些角色的故事。`;

export const INSPIRATION_WITH_CANON_GUIDE = `同时开启了原作检索与灵感参考时：以原作的世界观、人物设定和后续剧情线为底线（不与后续剧情冲突，不提前上演后续情节），灵感小说只用来丰富中间过渡情节的构思手法。`;

/** 生成第 0 轮（尚未收到检索结果前）的高优先级查书提醒，避免被模板输出标签规则压制。 */
export function buildRound0LorePriorityNote(meta = {}, tagName = 'plot_outline') {
  const canon = Boolean(meta.canonActive);
  const inspiration = Boolean(meta.inspirationActive);
  if (!canon && !inspiration) return '';
  const safeTag = tagName || 'plot_outline';
  const examples = [];
  if (canon) {
    examples.push('<lore_call>{"role": "canon", "queries": ["紧邻当前时间点之后连续章节发生了什么，是否存在中间事件或转折"]}</lore_call>');
    if (inspiration) {
      examples.push('<lore_call>{"role": "inspiration", "corpusId": "可选", "queries": ["前后节点之间如何自然铺垫过渡与推进节奏"]}</lore_call>');
    } else {
      examples.push('<lore_call>{"role": "canon", "queries": ["下一阶段节点的前置条件、伏笔细节与需要避免冲突的事实"]}</lore_call>');
    }
  } else {
    examples.push('<lore_call>{"role": "inspiration", "corpusId": "可选", "queries": ["前后节点之间如何自然铺垫过渡与推进节奏"]}</lore_call>');
  }
  return [
    '## 第 0 轮优先查书规则（高于模板输出格式要求）',
    '上方的卷幕目录只是标题索引，不包含正文细节；绝不能仅凭标题猜测或靠记忆代替 LoreCodex 检索。',
    '未经检索确认紧邻区间没有原著事件前，禁止写“几天后 / 一周后 / 转眼到了……”盲目跳时间。',
    '只要本轮涉及剧情规划、大纲编写、人物言行与动机、时间进度边界、后续伏笔核对或借鉴灵感手法，且尚未收到「【LoreCodex 检索返回结果】」：',
    `1. 本轮必须优先单独输出 1～2 条 <lore_call>...</lore_call> 标签；此时暂不要输出 <pre> 或 <${safeTag}>（仅与剧情资料完全无关的纯寒暄或纯格式调整可跳过）。`,
    '2. 单轮最多可同时输出 2 条独立的 <lore_call> 标签（即使两条都查同一本原作也会分别执行两次检索）：第 1 条优先查清当前时间点之后紧挨着的连续区间有没有原著大事，第 2 条查下一阶段节点的前置条件/伏笔边界，或查灵感小说的过渡节奏手法。',
    '示例如下：',
    ...examples,
    `3. 收到「【LoreCodex 检索返回结果】」后，若仍需补查可再调用一次；资料足够后再严格按模板输出 <pre> 与 <${safeTag}>。`,
  ].join('\n');
}

/** 按当前开关生成“先查书再动笔”的说明（只写已开启的部分，允许单轮独立调用最多 2 次，防跳时间漏大事）。 */
export function buildLoreReactInstruction(meta = {}, { tagName = 'plot_outline', intervalTurns = 6 } = {}) {
  const canon = Boolean(meta.canonActive);
  const inspiration = Boolean(meta.inspirationActive);
  if (!canon && !inspiration) return '';
  const safeTag = tagName || 'plot_outline';
  const lines = ['## 强制优先查书原则（LoreCodex 优先）'];
  lines.push('上方给出的卷幕目录仅作章节标题索引，不包含正文细节，绝不能只凭目录或记忆脑补具体情节、台词、人物关系与伏笔。');
  lines.push(`在尚未收到「【LoreCodex 检索返回结果】」的第 0 轮，只要请求涉及剧情规划、大纲编写、人物动机与关系、时间线进度、伏笔核对或手法借鉴，必须先单独输出 1～2 条 <lore_call>...</lore_call> 完成查书；查书步骤的优先级高于最终模板格式，第 0 轮暂不要输出 <pre> 或 <${safeTag}>（仅与剧情设定完全无关的纯寒暄或纯格式调整可跳过）。`);
  lines.push(`单轮最多可同时输出 2 条独立的 <lore_call> 标签，系统会按顺序分别执行（最多 2 次独立检索；即使两条都是同一本原作也不会合并）。建议利用这 2 次检索防止跳时间漏掉中间大事（本章目标节奏约 ${intervalTurns} 轮对话）：`);
  if (canon) {
    lines.push('- 检索 1（定位当前与紧邻后续连续区间，防跳时间漏大事）：查清当前所处时间点之后紧挨着的连续章节或场景发生了什么，确认接下来的区间内有没有任何原著事件、约定或转折——未经检索确认区间内没有大事，绝禁止写“几天后 / 一周后 / 转眼到了……”盲目跳时间：');
    lines.push('<lore_call>{"role": "canon", "queries": ["紧邻当前时间点之后连续章节或场景发生了什么，是否存在中间原著事件或转折"]}</lore_call>');
    lines.push('- 检索 2（核对下一阶段大节点前置条件与伏笔边界）：确认后续大节点需要什么铺垫条件（只埋暗线伏笔，不要提前展开）：');
    lines.push('<lore_call>{"role": "canon", "queries": ["下一阶段大节点的前置条件、后续伏笔与需要避免冲突的事实"]}</lore_call>');
  }
  if (inspiration) {
    lines.push('- 查灵感参考小说（只学名作的构思与过渡节奏，不照搬人名、设定和桥段；corpusId 可选，不写则默认第一本；也可两条分别查两本不同的灵感小说）：');
    lines.push('<lore_call>{"role": "inspiration", "corpusId": "可选", "queries": ["前后节点之间如何自然铺垫过渡、推动矛盾与转折"]}</lore_call>');
  }
  lines.push(`系统会交给 LoreCodex 检索模型分别查询，并把结果返回给你；拿到结果后如发现新疑点，最多可再追查 1 轮（每轮同样支持最多 2 次独立检索），否则再按大纲模板输出 <pre> 与完整 <${safeTag}>。`);
  return lines.join('\n');
}

/**
 * 构建「低密度可玩节奏 + 防盲目跳时间 + 按原作风格自由写清楚中间可发生的情节」的编排指导。
 * 原创卡与同人卡均适用；长篇（volume_outline / arc_outline）只保留节奏衔接提醒，不套用单章轮数上限。
 */
export function buildPacingAndBridgeSection({ intervalTurns = 6, tagName = 'plot_outline' } = {}) {
  const safeTurns = Number.isFinite(Number(intervalTurns)) && Number(intervalTurns) > 0
    ? Math.trunc(Number(intervalTurns))
    : 6;
  const lowerTag = String(tagName || 'plot_outline').toLowerCase();
  if (lowerTag === 'volume_outline' || lowerTag === 'arc_outline') {
    return [
      '=== 节奏控制与中间过渡规划要求 ===',
      '1. 降低信息密度，不要把多段重大转折压缩成干瘪的梗概清单；在相邻重要节点之间留出从容推进的篇幅。',
      '2. 若前后节点之间存在时间空白，禁止笼统写“几天后 / 一段时间后”一笔跳过；请先核对紧邻连续章节有无遗漏事件。',
      '3. 由你根据前后文脉络、人物性格与原作作者风格自由发挥，写清楚中间可以发生的具体过渡情节与推进空间（不限题材与事件形态，绝不预设套路，也不要用空洞概括敷衍）。',
    ].join('\n');
  }
  return [
    `=== 低密度节奏、防跳时间与中间原创情节要求（本章目标约 ${safeTurns} 轮对话）===`,
    `1. 降低信息密度，贴合本阶段轮数体量：本章计划支撑约 ${safeTurns} 轮对话，只从容展开少量核心情节，不要把多段大转折或几天的内容塞成流水账；更靠后的节点一律留给后续大纲。`,
    '2. 严禁盲目跳时间漏掉中间大事：凡涉及时间推进（如“几天后 / 一周后 / 转眼到了……”），必须先通过检索核对紧邻连续章节区间内是否有原著事件或转折；未经核实绝不能跨时间跳段。',
    '3. 根据前后文与原作风格自由发挥，写清楚中间可以发生的事：在前后节点之间的空档里，不要用空洞概括一笔带过，请由你完全贴合当前作品的题材气质、原作作者叙事风格、前后文脉络与人物性格处境自由发挥，把中间具体可以发生的情节推进与互动空间写清楚（不限题材、不限事件形态，不预设套路，同时不破坏后续既定原作节点的成立前提）。',
  ].join('\n');
}

/**
 * 读取书库元数据（0 次模型请求）：卷幕目录、原作者文风、当前进度，以及灵感参考小说的目录与构思笔记。
 * 开关来自当前角色的「检索原作 / 参考灵感小说」设置；两者都关闭时完全不读取、不查书。
 */
export async function readLoreMetadataContext({ ctx = null, lookaheadSteps = 2, modes = null } = {}) {
  const cfg = normalizeLoreModes(modes || getLoreModes(ctx));
  const empty = {
    loreApi: null, loreCtx: null, corpusId: '', corpusName: '', currentOrder: null,
    modes: cfg, canonActive: false, inspirationActive: false, inspirations: [], toolsEnabled: false,
  };
  if (!cfg.enableCanonLookup && !(cfg.enableInspirationLookup && cfg.inspirationCorpusIds.length)) return empty;
  const loreApi = getLoreCodexAPI();
  if (!loreApi) return empty;
  let binding = null;
  try { binding = typeof loreApi.getBindingState === 'function' ? loreApi.getBindingState() : null; } catch { /* ignore */ }
  const boundId = binding?.activeCorpusId || '';
  const currentOrder = binding?.effectiveMaxOrder ?? binding?.maxOrder ?? null;
  const inspirationIds = cfg.enableInspirationLookup ? cfg.inspirationCorpusIds : [];
  let meta = null;
  if (typeof loreApi.getPlanningMetadata === 'function') {
    try {
      meta = await loreApi.getPlanningMetadata({
        corpusId: boundId || undefined,
        currentOrder: currentOrder ?? undefined,
        lookaheadSteps,
        enableCanon: cfg.enableCanonLookup,
        enableInspiration: cfg.enableInspirationLookup,
        inspirationCorpusIds: inspirationIds,
      });
      if (meta && meta.enabled === false && !(Array.isArray(meta.inspirations) && meta.inspirations.length)) meta = null;
    } catch (error) {
      console.warn('[故事神谕·大纲版] 读取 LoreCodex 本地元数据失败:', error);
    }
  }
  let loreCtx = meta;
  if (loreCtx && !cfg.enableCanonLookup) {
    // 原作检索已关闭：绝不把原作目录、文风或进度边界当成本卡的设定带进提示词
    loreCtx = { ...loreCtx, corpusId: '', corpusName: '', bookOverviewText: '', authorStyle: null, temporalGate: null, orchestrationBlockText: '' };
  }
  const corpusId = cfg.enableCanonLookup ? (meta?.corpusId || boundId) : '';
  const corpusName = cfg.enableCanonLookup ? (meta?.corpusName || binding?.activeCorpusName || '') : '';
  const inspirations = Array.isArray(meta?.inspirations) ? meta.inspirations : [];
  const canAsk = typeof loreApi.askLibrarian === 'function';
  const canonActive = Boolean(cfg.enableCanonLookup && corpusId && canAsk);
  const inspirationActive = Boolean(cfg.enableInspirationLookup && inspirationIds.length && canAsk);
  return {
    loreApi, loreCtx, corpusId, corpusName,
    currentOrder: cfg.enableCanonLookup ? currentOrder : null,
    modes: cfg, canonActive, inspirationActive, inspirations,
    toolsEnabled: canonActive || inspirationActive,
  };
}

function normalizeLoreRole(rawRole, canonActive) {
  const lower = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : '';
  if (lower === 'canon' || lower === '原作' || lower === '原著') return 'canon';
  if (lower === 'inspiration' || lower === '灵感' || lower === '灵感参考' || lower === '灵感小说') return 'inspiration';
  return canonActive ? 'canon' : 'inspiration';
}

function unwrapCodeFence(text) {
  const raw = String(text || '').trim();
  const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : raw;
}

/**
 * 解析模型输出的 <lore_call> / <lore_query>。
 * 支持 {"role":"canon|inspiration","corpusId":"","queries":[...]} 以及代码块包裹与中文角色别名。
 * 保留每条独立标签（不按 role/corpusId 强行合并），单轮最多执行 2 次独立检索；若超过 2 条，
 * 将多余标签的查询词并入第 2 条调用，避免静默丢弃。
 */
export function parseLoreCalls(text, { canonActive = true, inspirationActive = false } = {}) {
  const parsedCalls = [];
  const regex = /<(?:lore_call|lore_query)>([\s\S]*?)<\/(?:lore_call|lore_query)>/gi;
  let m;
  while ((m = regex.exec(String(text || ''))) !== null) {
    const body = unwrapCodeFence(m[1]);
    if (!body) continue;
    let role = '';
    let corpusId = '';
    let list = [];
    try {
      const parsed = JSON.parse(body);
      role = typeof parsed?.role === 'string' ? parsed.role : '';
      corpusId = typeof parsed?.corpusId === 'string' ? parsed.corpusId.trim() : '';
      list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.queries) ? parsed.queries : (parsed?.query ? [parsed.query] : []));
    } catch {
      if (body.length <= 240 && !body.startsWith('{')) list = [body];
    }
    const resolvedRole = normalizeLoreRole(role, canonActive);
    if ((resolvedRole === 'canon' && !canonActive) || (resolvedRole === 'inspiration' && !inspirationActive)) continue;
    const queries = [...new Set(list.filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim()))].slice(0, 4);
    if (!queries.length) continue;
    if (parsedCalls.length < MAX_LORE_CALLS_PER_TURN) {
      parsedCalls.push({ role: resolvedRole, corpusId, queries });
    } else {
      const last = parsedCalls[MAX_LORE_CALLS_PER_TURN - 1];
      last.queries = [...new Set([...last.queries, ...queries])].slice(0, 4);
    }
  }
  return parsedCalls;
}

export function stripLoreCalls(text) {
  return String(text || '')
    .replace(/<(?:lore_call|lore_query)>[\s\S]*?<\/(?:lore_call|lore_query)>/gi, '')
    .replace(/<lore_done\s*\/?>/gi, '')
    .trim();
}

function progressText(ev) {
  if (typeof ev === 'string') return ev;
  if (!ev || typeof ev !== 'object') return '';
  return String(ev.summary || ev.message || ev.status || ev.query || '');
}

/**
 * 同一段对话里的 ReAct 查书循环：模型自己决定是否发出 <lore_call>，
 * 系统执行 LoreCodexAPI.askLibrarian（LoreCodex 自己配置的检索流程，带实时进度），
 * 结果回填后让同一个模型继续，最多 maxHops 次查书（同一轮里原作 + 灵感各最多一条）。全程流式回显、可随时中止。
 * meta 为 readLoreMetadataContext 的结果（含 canonActive / inspirationActive / modes）。
 */
export async function runPlannerWithLoreTools({
  api,
  loreApi,
  messages,
  meta = {},
  modeId = 'outline',
  corpusId = '',
  corpusName = '',
  currentOrder = null,
  signal = null,
  onStatus = null,
  onPreview = null,
  stepLabel = '',
  maxHops = MAX_LORE_TOOL_HOPS,
  transcriptTail = '',
} = {}) {
  const convo = [...messages];
  const canonActive = meta.canonActive !== undefined ? meta.canonActive : true;
  const inspirationActive = Boolean(meta.inspirationActive);
  const inspirationIds = meta.modes?.inspirationCorpusIds || [];
  const trace = { corpusName, engineUsed: '', queries: [], sceneCount: 0, hops: 0, callCount: 0, roles: [] };
  const evidence = [];
  let forced = false;
  const prefix = stepLabel ? `【${stepLabel}】` : '';
  const result = (text, raw) => ({ text: stripLoreCalls(text), raw, trace, evidenceText: evidence.join('\n\n'), usedTools: trace.hops > 0, messages: convo });

  for (let guard = 0; guard < maxHops + 2; guard++) {
    if (signal?.aborted) throw new DOMException('已取消生成', 'AbortError');
    const reply = String(await api.run(convo, {
      modeId,
      stream: true,
      signal,
      onDelta: (partial) => {
        const text = String(partial || '');
        const at = text.search(/<(?:lore_call|lore_query)>/i);
        if (at >= 0) onPreview?.(`${prefix}🎬 大纲模型正在构思查书方向…\n${text.slice(at, at + 400)}`);
        else onPreview?.(`${prefix}${text}`);
      },
    }) || '');

    const calls = parseLoreCalls(reply, { canonActive, inspirationActive });
    if (!calls.length) return result(reply, reply);
    if (forced) return result(reply, reply);
    if (trace.hops >= maxHops) {
      forced = true;
      convo.push({ role: 'assistant', content: reply });
      convo.push({ role: 'user', content: '查书次数已用完，请不要再调用 lore_call，直接基于已有资料输出完整结果。' });
      continue;
    }

    trace.hops += 1;
    const blocks = [];
    const totalCalls = calls.length;
    for (let ci = 0; ci < totalCalls; ci++) {
      if (signal?.aborted) throw new DOMException('已取消生成', 'AbortError');
      const call = calls[ci];
      const stepTag = totalCalls > 1 ? `[${ci + 1}/${totalCalls}] ` : '';
      const roleLabel = call.role === 'inspiration' ? '灵感参考小说' : (corpusName ? `《${corpusName}》` : '原作');
      const shown = call.queries.join('；').slice(0, 120);
      onStatus?.(`${stepTag}正在调用 LoreCodex 检索${roleLabel}：「${shown}」…`);
      onPreview?.(`${prefix}📚 LoreCodex 司书检索中 ${stepTag}（${roleLabel}）：${shown}`);
      trace.queries.push(...call.queries);
      trace.callCount += 1;
      if (!trace.roles.includes(call.role)) trace.roles.push(call.role);

      let libRes = null;
      try {
        libRes = await loreApi.askLibrarian({
          queries: call.queries,
          role: call.role,
          purpose: 'outline',
          callIndex: ci + 1,
          callTotal: totalCalls,
          corpusId: call.role === 'inspiration' ? (call.corpusId || inspirationIds[0] || undefined) : (corpusId || undefined),
          inspirationCorpusIds: call.role === 'inspiration' ? inspirationIds : undefined,
          currentOrder: call.role === 'canon' ? (currentOrder ?? undefined) : undefined,
          recentChatOverride: transcriptTail || undefined,
          onProgress: (ev) => {
            const txt = progressText(ev);
            if (!txt) return;
            onStatus?.(`${stepTag}LoreCodex 检索：${txt}`);
            onPreview?.(`${prefix}📚 LoreCodex 司书检索中 ${stepTag}（${roleLabel}）：${txt}\n查询：${call.queries.join('；')}`);
          },
          signal,
        });
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw error;
        console.warn('[故事神谕·大纲版] LoreCodex.askLibrarian 执行失败:', error);
      }
      const formatted = formatLibrarianResponse(libRes && libRes.ok !== false ? libRes : null);
      trace.engineUsed = formatted.engineUsed || trace.engineUsed;
      trace.sceneCount += formatted.sceneCount;
      if (call.role === 'canon' && libRes?.corpusName) trace.corpusName = libRes.corpusName;
      const body = formatted.text || '（本次未检索到相关片段）';
      const labelTitle = call.role === 'inspiration'
        ? `灵感参考小说检索结果${totalCalls > 1 ? ` ${ci + 1}/${totalCalls}` : ''}`
        : `原作检索结果${totalCalls > 1 ? ` ${ci + 1}/${totalCalls}` : ''}`;
      blocks.push(`【${labelTitle}】\n${body}`);
      if (formatted.text) evidence.push(`【${call.role === 'inspiration' ? '灵感参考小说' : '原作'}${totalCalls > 1 ? ` ${ci + 1}/${totalCalls}` : ''}】\n${formatted.text}`);
    }

    convo.push({ role: 'assistant', content: reply });
    convo.push({
      role: 'user',
      content: `【LoreCodex 检索返回结果】\n${blocks.join('\n\n')}\n\n请基于以上资料继续（若还需补查可再调用 1～2 条 lore_call，否则直接输出正式结果）。`,
    });
  }
  return result('', '');
}
export function buildLoreOrchestrationSection(loreCtx, { templateId = '', fateArc = null, activeLookupText = '', inspirations = [], canonActive = false } = {}) {
  const blocks = [];

  if (loreCtx) {
    if (typeof loreCtx.orchestrationBlockText === 'string' && loreCtx.orchestrationBlockText.trim()) {
      blocks.push(loreCtx.orchestrationBlockText.trim());
    } else {
      const parts = [];
      const corpusName = loreCtx.corpusName || loreCtx.authorStyle?.workTitle || '';
      const gate = loreCtx.temporalGate || null;
      if (corpusName) parts.push(`当前关联原作：《${corpusName}》`);
      if (typeof loreCtx.bookOverviewText === 'string' && loreCtx.bookOverviewText.trim()) {
        parts.push(`原著卷幕目录（仅作章节标题索引，不含正文细节，不可凭标题猜测或靠记忆替代检索；写大纲前须先调用 LoreCodex 检索具体原文）：\n${loreCtx.bookOverviewText.trim()}`);
      }
      if (gate?.maxOrder > 0) {
        parts.push(`当前故事所处章节进度：${gate.orderLabel || '章节序'} 第 ${gate.maxOrder} 序。后续章节的完整原文仅用于核对伏笔细节与防止前后冲突，不要把超过当前进度的后续事件提前搬进本章上演，也不要让剧中人物提前知晓尚未发生的事。`);
      }
      if (gate?.unlockedStageSummary) {
        parts.push(`当前已发生的原作阶段背景：\n${gate.unlockedStageSummary}`);
      }
      if (Array.isArray(gate?.lookaheadAnchors) && gate.lookaheadAnchors.length) {
        const list = gate.lookaheadAnchors.slice(0, 5)
          .map((a) => `- [${gate.orderLabel || '进度'} ${a.order}] ${a.title}${a.preconditionHint ? `（可做的自然铺垫：${a.preconditionHint}）` : ''}`)
          .join('\n');
        parts.push(`后续章节才会发生的情节（仅供核对伏笔与铺垫，本章不要提前写出）：\n${list}`);
      }
      if (Array.isArray(gate?.futureInvariants) && gate.futureInvariants.length) {
        parts.push(`避免与后续剧情冲突（本章不要写出违背以下事实的情节）：\n${gate.futureInvariants.slice(0, 6).map((x) => `- ${x}`).join('\n')}`);
      }
      if (loreCtx.authorStyle?.outlineMandateText || loreCtx.authorStyle?.proseDigestText) {
        parts.push(`原作者写作风格与事件规模参考：\n${loreCtx.authorStyle.outlineMandateText || loreCtx.authorStyle.proseDigestText}`);
      }
      if (loreCtx.authorStyle?.stylePlotCouplingText) {
        parts.push(`本作写法与情节安排的配合特点：\n${loreCtx.authorStyle.stylePlotCouplingText}`);
      }
      if (parts.length) {
        blocks.push(`=== LoreCodex 原作进度、防冲突与写作风格参考 ===\n${parts.join('\n\n')}`);
      }
    }
  }

  if (Array.isArray(inspirations) && inspirations.length) {
    const list = inspirations.map((item) => {
      const parts = [`《${item.corpusName || item.corpusId || '未命名'}》`];
      if (item.overviewText) parts.push(`结构目录（仅作标题索引，具体铺垫与转折手法须调用 LoreCodex 检索）：\n${String(item.overviewText).trim()}`);
      if (item.craftNotes) parts.push(`构思与节奏笔记：\n${String(item.craftNotes).trim()}`);
      return parts.join('\n');
    }).join('\n\n');
    blocks.push(`=== 灵感参考小说（仅供学习名作的构思手法，不是本故事的世界观）===\n${list}\n\n${INSPIRATION_GUIDE}${canonActive ? `\n${INSPIRATION_WITH_CANON_GUIDE}` : ''}`);
  }

  if (typeof activeLookupText === 'string' && activeLookupText.trim()) {
    blocks.push(`=== LoreCodex 司书检索模型查到的原著原文、人物设定与伏笔资料 ===\n${activeLookupText.trim()}`);
  }

  if (templateId === SANDBOX_DIRECTOR_TEMPLATE_ID) {
    blocks.push(SANDBOX_DIRECTOR_EXTRA_GUIDANCE);
  }

  if (fateArc) {
    const line = [
      fateArc.title ? `当前故事线：${fateArc.title}` : '',
      fateArc.beatCount ? `当前阶段：第 ${fateArc.stageIndex + 1}/${fateArc.beatCount} 节${fateArc.beatTitle ? `（${fateArc.beatTitle}）` : ''}` : '',
      fateArc.beatTask ? `阶段方向：${fateArc.beatTask}` : '',
    ].filter(Boolean).join('；');
    if (line) {
      blocks.push(`=== 命运织机当前故事线参考 ===\n${line}（编写大纲时尽量与当前故事线方向自然呼应）。`);
    }
  }

  return blocks.filter(Boolean).join('\n\n');
}

export function patchDirectiveForPreAndTag(directiveText, tagName = 'plot_outline') {
  const safeTag = tagName || 'plot_outline';
  const twoStageRule = `## 最高原则一：先用 pre 写五点审纲说明，再原样输出大纲模板
1. 在输出正式大纲模板前，请先使用 <pre>...</pre> 标签写一段 800～1000 字左右的审纲说明，逐项核对：
   - 在场每位重要人物此刻的真实处境与想法（贴合原有性格与当前已知范围，不要写成单一标签或失去自身立场配合推进情节）；
   - 对话与冲突是否自然（避免排练般的辩论交锋与借人物之口生硬交代设定）；
   - 心理描写是否具体且没有无依据讨好 {{user}} 或贬低配角，也没有把玩家自身能力设计成失控反噬的祸源；
   - 是否核对了紧邻后续的连续区间（严禁未经核对就写“几天后 / 一周后”盲目跳时间漏掉中间大事），守住了当前原作进度边界且伏笔与后续原著原文完全一致（不提前搬演后期情节，在 {{user}} 未改变前提条件时如实呈现原作多视角脉络）；
   - 信息密度是否舒缓（贴合本阶段对话轮数体量，只从容展开少量核心情节，贴合原作者写作风格），并且根据前后文脉络、人物性格与原作风格自由发挥写清楚了中间可以发生的情节与推进空间（不要用空洞概括敷衍，也不要硬套固定套路）。
2. 标签解析注意事项：在 <pre> 与 </pre> 内部，绝对不要出现任何尖括号 < 或 >！提到任何标签或区块名称时一律只写纯字母或中文名（例如直接写 ${safeTag}、MUST、GM专用）。
3. 闭合 </pre> 后空一行，紧接着输出填充后的大纲模板——从 <${safeTag}> 开始，到 </${safeTag}> 结束；结尾标签之后不要再写任何额外文字。
4. 语言自然要求：大纲与审稿说明使用贴合故事背景的自然语言，避免出现网络黑话、圈层术语或评论腔套话（除非角色自身设定原本就使用这类词汇）。`;

  const replaced = String(directiveText || '').replace(
    /##\s*最高原则一[：:][\s\S]*?(?=##\s*最高原则二)/,
    twoStageRule + '\n\n',
  );
  if (replaced !== String(directiveText || '')) return replaced;
  return twoStageRule + '\n\n' + String(directiveText || '');
}

export function buildIndependentReviewMessages({
  draftOutline,
  tagName = 'plot_outline',
  templateContent = '',
  loreSection = '',
  cardSection = '',
  worldInfo = '',
  mvuStat = '',
  transcript = '',
  userRequest = '',
  inspirationReview = false,
  intervalTurns = 6,
}) {
  const safeTag = tagName || 'plot_outline';
  const safeTurns = Number.isFinite(Number(intervalTurns)) && Number(intervalTurns) > 0
    ? Math.trunc(Number(intervalTurns))
    : 6;
  const systemParts = [
    `你是「故事神谕」的独立大纲复核助手。你的任务是对上一位大纲编写助手起草的大纲初稿做一次严格的独立审稿与修订，确保最终大纲贴合人物原有性格、当前剧情进度、紧邻区间无漏事、节奏舒缓且写实了中间可发生的原创过渡小事。

## 独立复核核查标准
1. **核查每位人物的性格与当前已知范围**：逐一对照角色卡与原作设定，检查大纲中每位重要人物的动机、情绪变化、说话分寸与行事底线是否真实可信；是否只基于此刻已知信息行动（绝不提前知晓后续内情）；有没有把配角写成失去自身立场、专门配合推进情节的陪衬？
2. **排查生硬冲突与设定传声筒**：检查是否安排了像排练好的辩论交锋、一句话说清楚就能解决的假矛盾，或者借人物之口生硬交代设定；尊重人物在现实处境中沉默、敷衍、岔开话题或留有防备的真实反应。
3. **排查空泛情绪、无依据讨好 {{user}} 与玩家能力受损桥段**：删除靠虚构角色过往缺乏关爱、贬低配角或原有伴侣来突出 {{user}} 的桥段；避免无缘无故示好或过早顺从；确保没有凭空把玩家自身能力设计成失控、泄漏或反噬的内部危机。
4. **严查盲目跳时间漏大事、进度边界与原作多视角脉络**：对照当前故事所处章节序与 LoreCodex 查到的连续原著原文，严查初稿有没有擅自写“几天后 / 一周后 / 一段时间后”跳过中间可能存在的原著事件、约定或时间空档（如有存疑，可先发 lore_call 核对紧邻连续章节）！一方面确保伏笔、道具与后续原著原文完全一致，另一方面严查初稿有没有偷懒把后续章节才会出现的重要情节提前搬进本章；遇到 {{user}} 不在场的原作多视角情节，若 {{user}} 并未实质改变起因前提，须如实呈现原作脉络。
5. **大幅降密度 + 按原作风格自由写清楚中间可以发生的事（贴合目标约 ${safeTurns} 轮对话）**：严查初稿有没有把过多大转折或多天梗概塞成赶场流水账——若有，必须把过密的后半段挪出当前章（留作后续展望），只从容展开少量核心情节；同时严查初稿是否在前后节点空档里用空洞概括一笔带过——请由你完全贴合当前作品题材气质、原作作者叙事风格、前后文脉络与人物性格处境自由发挥，把中间具体可以发生的情节推进与互动空间写清楚（不限题材与事件形态，不预设套路）。

${inspirationReview ? '6. **检查是否生搬硬套灵感小说**：本次大纲参考了灵感小说。若初稿只是把灵感小说的桥段换了人名硬塞进来，或者为了模仿名作的转折而扭曲了当前角色卡人物原本的性格与处境，请立即推翻并改写成完全符合当前角色设定、从当前处境里自然长出来的原创情节；其中出现的灵感小说人名、世界设定一律删除。\n' : ''}
## 输出格式要求（务必严格遵守）
1. 先输出一段 800～1000 字左右的 <pre>...</pre> 独立复核说明，逐项写清初稿发现的问题与修改方式。
2. **极其重要**：在 <pre> 与 </pre> 内部，绝对不要出现任何尖括号 < 或 >！提到任何标签或区块名称时只写纯字母或中文名（例如写 ${safeTag}、MUST、GM专用）。
3. 闭合 </pre> 后空一行，紧接着输出修订后的完整大纲，从 <${safeTag}> 开始，到 </${safeTag}> 结束，严格保留模板原有结构，结尾标签后不要再写任何多余说明。
4. 大纲与复核说明使用贴合故事背景的自然语言，避免出现网络黑话、圈层术语或评论腔套话（除非角色自身设定原本就使用这类词汇）。`,
  ];

  if (templateContent) {
    systemParts.push(`=== 目标大纲模板格式（最终输出必须严格遵循此模板结构与首尾标签）===\n${templateContent}`);
  }
  if (loreSection) systemParts.push(loreSection);
  if (cardSection) systemParts.push(cardSection);
  if (mvuStat) systemParts.push(`=== 当前变量状态 ===\n${mvuStat}`);
  if (worldInfo) systemParts.push(`=== 世界书与背景设定 ===\n${worldInfo}`);
  if (transcript) systemParts.push(`=== 最近的故事对话记录 ===\n${transcript}`);

  const userContent = [
    userRequest ? `【本轮用户的原始大纲要求】\n${userRequest}` : '',
    `【待独立复核的大纲初稿（由大纲编写模型生成）】\n${draftOutline}`,
    `请先用 <pre>...</pre>（内部绝对不要出现 < 或 >）逐项完成五点独立复核，然后空一行输出修订定稿后的完整 <${safeTag}>...</${safeTag}>。`,
  ].filter(Boolean).join('\n\n');

  return [
    { role: 'system', content: systemParts.filter(Boolean).join('\n\n') },
    { role: 'user', content: userContent },
  ];
}

export function normalizeReviewedOutput(rawText, tagName = 'plot_outline') {
  const sanitized = sanitizePreBlock(stripLoreCalls(rawText));
  if (!sanitized) return '';
  const repaired = supplementTagsForName(sanitized, tagName);
  return repaired || sanitized;
}
