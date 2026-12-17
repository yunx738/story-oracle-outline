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

function buildCombinedOutlineQuery({ userText = '', transcript = '', currentOrder = null, fateArc = null } = {}) {
  const parts = [];
  const req = String(userText || '').trim().replace(/\s+/g, ' ').slice(0, 180);
  if (req) parts.push(`本轮大纲需求：${req}`);
  if (currentOrder && Number(currentOrder) > 0) {
    parts.push(`当前故事进度：第 ${currentOrder} 序`);
  }
  if (fateArc?.title || fateArc?.beatTitle) {
    parts.push(`当前故事线：${[fateArc.title, fateArc.beatTitle].filter(Boolean).join(' / ')}`);
  }
  const tailLines = String(transcript || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-4)
    .join(' ')
    .slice(-320);
  if (tailLines) parts.push(`近期剧情与人物互动：${tailLines}`);
  parts.push('请一并检索：当前阶段原著情节、在场人物原著性格与言行、以及后续章节伏笔与人物底牌以防止前后冲突');
  return parts.join('；');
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
  const summary = `已调用 LoreCodex 检索${book}（${engineLabel} · 1 次合并检索，命中 ${trace.sceneCount} 段原文）`;
  const lines = trace.queries.map((q, i) => `${i + 1}. ${escapeHtml(q)}`).join('\n');
  return `<details class="so-lore-trace"><summary>${summary}</summary>\n${lines}\n</details>`;
}

/**
 * 单次精准原著检索协同（严格 0 次导演预调用 + 最多 1 次 LoreCodex 司书检索）：
 * 1. 先用 0-LLM 的 getPlanningMetadata() 读取书库概览、进度边界与原作者文风；
 * 2. 直接在 JS 侧拼装 1 条合并查询，最多调用 1 次 LoreCodexAPI.askLibrarian(...)（或 StoryOracleAPI.lore.gatherForTask）；
 * 3. 绝不额外调用 prepareOraclePlanning()，也绝不跑多轮导演预调用循环！
 */
export async function gatherLoreContextWithActiveTools({
  api = null,
  userText = '',
  transcript = '',
  ctx = null,
  lookaheadSteps = 2,
  signal = null,
  onStatus = null,
} = {}) {
  const loreApi = getLoreCodexAPI();
  if (!loreApi) {
    return { loreCtx: null, activeLookupText: '', corpusName: '', toolCallsExecuted: 0, trace: null };
  }

  const binding = typeof loreApi.getBindingState === 'function' ? loreApi.getBindingState() : null;
  const corpusId = binding?.activeCorpusId || '';
  const corpusName = binding?.activeCorpusName || '';
  const currentOrder = binding?.effectiveMaxOrder ?? binding?.maxOrder ?? null;
  const fateArc = readFateDirectorActiveArc(ctx);

  // 0-LLM 本地元数据（无任何 API 请求）
  const localMeta = await readZeroLlmPlanningMetadata(loreApi, { corpusId, currentOrder, lookaheadSteps });
  const resolvedCorpusId = localMeta?.corpusId || corpusId;
  let resolvedCorpusName = localMeta?.corpusName || corpusName;

  if (!resolvedCorpusId && binding?.enabled === false) {
    return { loreCtx: localMeta, activeLookupText: '', corpusName: resolvedCorpusName, toolCallsExecuted: 0, trace: null };
  }

  const combinedQuery = buildCombinedOutlineQuery({
    userText,
    transcript,
    currentOrder,
    fateArc,
  });
  const transcriptTail = String(transcript || '').trim().slice(-1800);

  // 路径 A（首选）：直接调用 1 次 LoreCodexAPI.askLibrarian（0 次额外导演模型预调用）
  if (typeof loreApi.askLibrarian === 'function') {
    onStatus?.(`正在调用 LoreCodex 检索模型查找${resolvedCorpusName ? `《${resolvedCorpusName}》` : '原著'}资料…`);
    try {
      const libRes = await loreApi.askLibrarian({
        queries: [combinedQuery],
        purpose: 'outline',
        corpusId: resolvedCorpusId || undefined,
        currentOrder: currentOrder ?? undefined,
        recentChatOverride: transcriptTail || undefined,
        onProgress: (p) => {
          const txt = typeof p === 'string' ? p : (p?.message || p?.status || '');
          if (txt) onStatus?.(`LoreCodex 检索模型：${txt}`);
        },
        signal,
      });

      if (libRes && libRes.ok !== false) {
        resolvedCorpusName = libRes.corpusName || resolvedCorpusName;
        const formatted = formatLibrarianResponse(libRes);
        const loreCtx = localMeta || (
          (resolvedCorpusName || libRes.authorStyle || currentOrder)
            ? {
              enabled: true,
              corpusId: libRes.corpusId || resolvedCorpusId,
              corpusName: resolvedCorpusName,
              authorStyle: libRes.authorStyle || null,
              temporalGate: currentOrder ? { maxOrder: currentOrder, orderLabel: '章节序' } : null,
            }
            : null
        );
        const trace = {
          corpusName: resolvedCorpusName,
          engineUsed: formatted.engineUsed || 'librarian',
          queries: [combinedQuery],
          sceneCount: formatted.sceneCount,
        };
        return {
          loreCtx,
          activeLookupText: formatted.text.slice(0, 10000),
          corpusName: resolvedCorpusName,
          toolCallsExecuted: 1,
          trace,
        };
      }
    } catch (error) {
      console.warn('[故事神谕·大纲版] LoreCodex.askLibrarian 执行失败，使用本地元数据继续:', error);
    }
    return { loreCtx: localMeta, activeLookupText: '', corpusName: resolvedCorpusName, toolCallsExecuted: 0, trace: null };
  }

  // 路径 B（备选）：若旧版环境仅暴露 StoryOracleAPI.lore.gatherForTask，最多调用 1 次（禁止多轮循环）
  if (typeof api?.lore?.gatherForTask === 'function') {
    try {
      onStatus?.(`正在调用 LoreCodex 检索${resolvedCorpusName ? `《${resolvedCorpusName}》` : '原著'}资料…`);
      const gathered = await api.lore.gatherForTask({
        modeId: 'outline',
        task: 'outline',
        userText: combinedQuery,
        transcript: transcriptTail,
        currentOrder,
        lookaheadSteps,
        useModelLoop: false,
        maxHops: 0,
        signal,
        onStatus,
      });
      const text = typeof gathered === 'string'
        ? gathered.trim()
        : String(gathered?.formattedEvidenceText || gathered?.retrievedText || gathered?.contextText || gathered?.text || '').trim();
      if (text) {
        resolvedCorpusName = gathered?.corpusName || resolvedCorpusName;
        return {
          loreCtx: localMeta,
          activeLookupText: text.slice(0, 10000),
          corpusName: resolvedCorpusName,
          toolCallsExecuted: 1,
          trace: {
            corpusName: resolvedCorpusName,
            engineUsed: String(gathered?.engineUsed || 'librarian'),
            queries: [combinedQuery],
            sceneCount: Number(gathered?.sceneCount) || 1,
          },
        };
      }
    } catch (error) {
      console.warn('[故事神谕·大纲版] StoryOracleAPI.lore.gatherForTask 失败:', error);
    }
  }

  return { loreCtx: localMeta, activeLookupText: '', corpusName: resolvedCorpusName, toolCallsExecuted: 0, trace: null };
}

export function buildLoreOrchestrationSection(loreCtx, { templateId = '', fateArc = null, activeLookupText = '' } = {}) {
  const blocks = [];

  if (loreCtx) {
    if (typeof loreCtx.orchestrationBlockText === 'string' && loreCtx.orchestrationBlockText.trim()) {
      blocks.push(loreCtx.orchestrationBlockText.trim());
    } else {
      const parts = [];
      const corpusName = loreCtx.corpusName || loreCtx.authorStyle?.workTitle || '';
      const gate = loreCtx.temporalGate || null;
      if (corpusName) parts.push(`当前关联原作：《${corpusName}》`);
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
   - 是否守住了当前原作进度边界且伏笔与后续原著原文完全一致（不要把后续章节才会出现的重要情节提前搬进本章；在 {{user}} 未改变前提条件时如实呈现原作多视角脉络）；
   - 事件规模与气氛是否贴合原作者写作风格（例如重视第一人称内心活动、察言观色与言外之意的作品，保留日常小事张力与看破不说破的留白，不要硬塞夸张冲突或提前挑明未说破的心思），并自然承接前文生活细节、不乱开无关新支线。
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
}) {
  const safeTag = tagName || 'plot_outline';
  const systemParts = [
    `你是「故事神谕」的独立大纲复核助手。你的任务是对上一位大纲编写助手起草的大纲初稿做一次严格的独立审稿与修订，确保最终大纲贴合人物原有性格、当前剧情进度、后续伏笔一致性与原作者写作风格。

## 独立复核五项核查标准
1. **核查每位人物的性格与当前已知范围**：逐一对照角色卡与原作设定，检查大纲中每位重要人物的动机、情绪变化、说话分寸与行事底线是否真实可信；是否只基于此刻已知信息行动（绝不提前知晓后续内情）；有没有把配角写成失去自身立场、专门配合推进情节的陪衬？
2. **排查生硬冲突与设定传声筒**：检查是否安排了像排练好的辩论交锋、一句话说清楚就能解决的假矛盾，或者借人物之口生硬交代设定；尊重人物在现实处境中沉默、敷衍、岔开话题或留有防备的真实反应。
3. **排查空泛情绪、无依据讨好 {{user}} 与玩家能力受损桥段**：删除靠虚构角色过往缺乏关爱、贬低配角或原有伴侣来突出 {{user}} 的桥段；避免无缘无故示好或过早顺从；确保没有凭空把玩家自身能力设计成失控、泄漏或反噬的内部危机。
4. **核查剧情进度边界、伏笔一致性与原作多视角脉络**：对照当前故事所处章节序与 LoreCodex 查到的全书原著原文（包含后续章节的完整原文），一方面核对本阶段埋下的伏笔、道具、人物秘密是否与后续原著原文完全一致、绝不冲突；另一方面严查初稿有没有偷懒把后续章节才会出现的重要情节、关键揭秘或终局高潮提前搬进本章！若是过渡阶段，必须改为合乎情理的过渡铺垫；遇到 {{user}} 不在场的原作多视角情节，若 {{user}} 并未实质改变起因前提，须如实还原原作脉络与人物各自选择。
5. **核查写作风格、事件规模与前文自然衔接**：检查事件规模是否与原作者写作风格一致——若原作偏向第一人称细腻内心活动、察言观色、顾及现场气氛与言外之意（例如《春物》这类作品），严查初稿有没有把原本含蓄的日常拉扯写成生硬夸张的冲突或过早挑明未说破的心思，若有则改回贴合日常氛围与潜台词试探的安排；核对开场是否自然承接前文刚结束时的场景余温，删去节外生枝的无关新支线。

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
  const sanitized = sanitizePreBlock(String(rawText || '').trim());
  if (!sanitized) return '';
  const repaired = supplementTagsForName(sanitized, tagName);
  return repaired || sanitized;
}
