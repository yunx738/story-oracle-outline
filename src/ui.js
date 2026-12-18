// 模块：大纲模式设置栏 UI
// 作用：管理模板选择、编辑草稿与导入导出；生成模板和编辑目标各自独立。
import { addTemplate, deleteTemplate, getTemplates, saveSelectedTemplate, selectedTemplateId, updateTemplate } from './templates.js';
import { exportTemplateAsFile, importTemplatesFromFiles } from './template-io.js';
import { getTemplateStorageStatus } from './storage.js';
import { handleTagFix } from './message-actions.js';
import { LOG_PREFIX, OUTLINE_INCLUDE_ALL_CHAT_KEY, OUTLINE_INCLUDE_PLOT_GUIDES_KEY } from './constants.js';
import { notifyOutlineHistoryChanged } from './mode-compat.js';
import { getLoreModes, getOutlinePluginSettings, subscribeOutlineSettings, updateLoreModes, updateOutlinePluginSettings } from './settings.js';
import { getAutoTakeoverStatus, runAutoOutlineNow, subscribeAutoTakeoverStatus } from './auto-takeover.js';
import { getLoreCodexAPI } from './orchestrator.js';
import { showToast } from './toast.js';

const formStates = new WeakMap();
let templatesChangedBound = false;
let boundApi = null;
let settingsUnsub = null;
let statusUnsub = null;
let chatChangedBound = false;

function addOption(select, id, name, disabled = false) {
  const option = document.createElement('option');
  option.value = id;
  option.textContent = name;
  option.disabled = disabled;
  select.appendChild(option);
}

function storageLabel(status) {
  if (!status.ready) return '模板初始化中，最长等待15秒；暂不可编辑';
  if (status.busy) return '正在保存模板…';
  if (status.lastResult?.ok === false) return '未保存：' + (status.lastResult.error || '请保留草稿后重试');
  const location = status.tier === 'server' ? '后端' : '本浏览器（' + (status.tier === 'idb' ? 'IndexedDB' : 'localStorage') + '，尚未同步后端）';
  return (status.lastResult?.ok ? '已保存到' : '当前读取: ') + location + (status.loadErrors.length ? '；部分模板未加载，暂不可编辑' : '');
}

function populateTemplateSelector(select) {
  if (!select) return;
  // 必须在清空 select 前取得选择，不能让浏览器自动选中的首项替代用户意图。
  const selected = selectedTemplateId();
  const status = getTemplateStorageStatus();
  const templates = getTemplates();
  select.innerHTML = '';
  templates.forEach((template) => addOption(select, template.id, template.name));
  status.loadErrors.forEach((item) => addOption(select, item.id, item.name + '（未加载）', true));
  const available = templates.some((item) => item.id === selected);
  const next = available ? selected : (templates.find((item) => item.id === 'default') || templates[0])?.id;
  if (next) {
    select.value = next;
    if (status.ready && selected !== next) {
      saveSelectedTemplate(next);
      showToast('原选模板不可用，已选择可用模板，请确认后发送', 'warning');
    }
  } else {
    addOption(select, '', '没有可用模板', true);
    select.value = '';
  }
  select.disabled = !status.ready || !next;
  if (!select.dataset.listenerAdded) {
    select.addEventListener('change', () => saveSelectedTemplate(select.value));
    select.dataset.listenerAdded = 'true';
  }
}

function sameBase(template, base) {
  return !!template && !!base && template.name === base.name && template.content === base.content;
}

function updateDraft(form) {
  const state = formStates.get(form);
  if (!state) return;
  state.draftName = form.querySelector('#so-template-edit-name').value;
  state.draftContent = form.querySelector('#so-template-edit-content').value;
  state.dirty = !sameBase({ name: state.draftName, content: state.draftContent }, state.base);
}

function refreshForm(form) {
  const state = formStates.get(form);
  if (!state) return;
  const templates = getTemplates();
  const select = form.querySelector('#so-template-edit-select');
  select.innerHTML = '';
  templates.forEach((item) => addOption(select, item.id, item.name + (item.id === 'default' ? '（默认）' : '')));
  const status = getTemplateStorageStatus();
  status.loadErrors.forEach((item) => addOption(select, item.id, item.name + '（未加载）', true));
  const target = templates.find((item) => item.id === state.editingId);
  if (state.editingId && !target && !status.loadErrors.some((item) => item.id === state.editingId)) {
    addOption(select, state.editingId, state.draftName + '（目标不存在，草稿保留）', true);
  }
  select.value = state.editingId || '';
  const changed = state.base && !sameBase(target, state.base);
  const message = changed ? '目标已变化或不存在，草稿已保留；请重新选择核对，或复制内容另存。' : (state.dirty ? '有未保存的修改' : '当前编辑已保存版本');
  form.querySelector('#so-template-edit-status').textContent = state.error || message;
  const busy = state.busy || state.choosing || status.busy || !status.ready;
  for (const id of ['so-template-edit-select', 'so-template-edit-new', 'so-template-import']) form.querySelector('#' + id).disabled = busy;
  for (const id of ['so-template-edit-name', 'so-template-edit-content', 'so-template-edit-save']) form.querySelector('#' + id).disabled = busy || !state.editingId;
  form.querySelector('#so-template-edit-delete').disabled = busy || !target || state.editingId === 'default';
  form.querySelector('#so-template-export').disabled = busy || !target;
}

function selectEditingTemplate(form, id) {
  const state = formStates.get(form);
  const template = getTemplates().find((item) => item.id === id);
  if (!template) return false;
  state.editingId = template.id;
  state.base = { name: template.name, content: template.content };
  state.draftName = template.name;
  state.draftContent = template.content;
  state.dirty = false;
  state.error = '';
  form.querySelector('#so-template-edit-name').value = template.name;
  form.querySelector('#so-template-edit-content').value = template.content;
  refreshForm(form);
  return true;
}

async function saveForm(form) {
  const state = formStates.get(form);
  if (!state || state.busy || !getTemplateStorageStatus().ready) return false;
  updateDraft(form);
  const name = state.draftName.trim();
  if (!name) { state.error = '请输入模板名称'; refreshForm(form); return false; }
  const draft = { name, content: state.draftContent };
  const id = state.editingId;
  state.busy = true;
  state.error = '';
  refreshForm(form);
  try {
    const ok = await updateTemplate(id, draft, { base: { ...state.base } });
    if (!ok) {
      state.error = getTemplateStorageStatus().lastResult?.error || '保存失败，草稿已保留，请重试';
      return false;
    }
    state.base = { ...draft };
    state.draftName = draft.name;
    form.querySelector('#so-template-edit-name').value = draft.name;
    updateDraft(form);
    refreshOutlineBarTemplates();
    return true;
  } catch (e) {
    state.error = '保存失败，草稿已保留';
    console.warn(LOG_PREFIX + '模板表单保存失败:', e);
    return false;
  } finally { state.busy = false; refreshForm(form); }
}

// 留在表单内询问，避免切换/关闭先发生而后再发现保存失败。
async function mayLeaveForm(form) {
  const state = formStates.get(form);
  if (!state) return true;
  if (state.busy || state.choosing || getTemplateStorageStatus().busy) return false;
  updateDraft(form);
  if (!state.dirty) return true;
  state.choosing = true;
  const panel = document.createElement('div');
  panel.className = 'so-outline-leave-guard';
  const hint = document.createElement('span');
  hint.textContent = '当前模板有未保存的修改：';
  panel.appendChild(hint);
  const choice = await new Promise((resolve) => {
    for (const [value, label] of [['save', '保存后继续'], ['discard', '放弃修改'], ['cancel', '取消']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'so-outline-mini-btn';
      button.id = 'so-template-leave-' + value;
      button.textContent = label;
      button.addEventListener('click', () => { panel.remove(); resolve(value); });
      panel.appendChild(button);
    }
    form.appendChild(panel);
    refreshForm(form);
  });
  state.choosing = false;
  refreshForm(form);
  if (choice === 'save') return saveForm(form);
  return choice === 'discard';
}

async function runFormAction(form, action) {
  const state = formStates.get(form);
  if (state.busy || !getTemplateStorageStatus().ready) return;
  state.busy = true;
  state.error = '';
  refreshForm(form);
  try { await action(state); }
  catch (e) { state.error = '操作失败，编辑内容已保留'; console.warn(LOG_PREFIX + '模板管理操作失败:', e); }
  finally { state.busy = false; refreshForm(form); refreshOutlineBarTemplates(); }
}

function buildTemplateForm(form) {
  if (formStates.has(form)) return;
  form.innerHTML =
    '<label class="so-field"><span>选择模板</span><select id="so-template-edit-select"></select></label>' +
    '<label class="so-field"><span>模板名称</span><input type="text" id="so-template-edit-name" placeholder="模板名称"></label>' +
    '<label class="so-field"><span>模板内容</span><textarea id="so-template-edit-content" rows="8" placeholder="模板内容"></textarea></label>' +
    '<div id="so-template-edit-status" class="so-outline-storage-status" role="status"></div>' +
    '<div class="so-outline-template-actions">' +
    '<button type="button" class="so-outline-mini-btn" id="so-template-edit-new"><i class="fa-solid fa-plus"></i> 新建</button>' +
    '<button type="button" class="so-outline-mini-btn" id="so-template-edit-save"><i class="fa-solid fa-floppy-disk"></i> 保存</button>' +
    '<button type="button" class="so-outline-mini-btn" id="so-template-edit-delete"><i class="fa-solid fa-trash"></i> 删除</button>' +
    '<button type="button" class="so-outline-mini-btn" id="so-template-import"><i class="fa-solid fa-file-import"></i> 导入模板</button>' +
    '<button type="button" class="so-outline-mini-btn" id="so-template-export" title="导出已保存版本"><i class="fa-solid fa-file-export"></i> 导出已保存模板</button>' +
    '</div><input type="file" id="so-template-import-file" accept=".txt" multiple style="display:none">';
  formStates.set(form, { editingId: null, base: null, draftName: '', draftContent: '', dirty: false, busy: false, choosing: false, error: '' });
  for (const id of ['so-template-edit-name', 'so-template-edit-content']) {
    form.querySelector('#' + id).addEventListener('input', () => { updateDraft(form); refreshForm(form); });
  }
  const select = form.querySelector('#so-template-edit-select');
  select.addEventListener('change', async () => {
    const next = select.value;
    select.value = formStates.get(form).editingId || '';
    if (await mayLeaveForm(form)) selectEditingTemplate(form, next);
  });
  form.querySelector('#so-template-edit-save').addEventListener('click', () => saveForm(form));
  form.querySelector('#so-template-edit-new').addEventListener('click', async () => {
    if (!(await mayLeaveForm(form))) return;
    await runFormAction(form, async (state) => {
      const created = await addTemplate('新模板', '');
      if (created) selectEditingTemplate(form, created.id);
      else state.error = '新建模板未保存，原草稿已保留';
    });
  });
  form.querySelector('#so-template-edit-delete').addEventListener('click', async () => {
    if (!(await mayLeaveForm(form)) || !confirm('确定要删除这个模板吗？旧正文文件暂留，列表中将移除此项。')) return;
    await runFormAction(form, async (state) => {
      const ok = await deleteTemplate(state.editingId, { base: { ...state.base } });
      if (ok) selectEditingTemplate(form, getTemplates()[0]?.id);
      else state.error = getTemplateStorageStatus().lastResult?.error || '删除未完成，原草稿已保留';
    });
  });
  const fileInput = form.querySelector('#so-template-import-file');
  form.querySelector('#so-template-import').addEventListener('click', async () => {
    if (!(await mayLeaveForm(form))) return;
    fileInput.value = '';
    fileInput.click();
  });
  fileInput.addEventListener('change', async () => {
    const files = Array.from(fileInput.files || []);
    if (!files.length || !(await mayLeaveForm(form))) return;
    await runFormAction(form, async (state) => {
      const count = await importTemplatesFromFiles(files);
      if (count) selectEditingTemplate(form, getTemplates().at(-1)?.id);
      else state.error = '未导入任何模板，原草稿已保留';
    });
  });
  form.querySelector('#so-template-export').addEventListener('click', () => {
    updateDraft(form);
    const state = formStates.get(form);
    if (state.dirty && !confirm('当前有未保存修改。导出只包含已保存版本，是否继续？')) return;
    exportTemplateAsFile(state.editingId);
  });
  selectEditingTemplate(form, selectedTemplateId()) || selectEditingTemplate(form, getTemplates()[0]?.id);
}

function fallbackListConnectionOptions(api) {
  const s = api?.context?.getSettings?.() || {};
  const ctx = api?.context?.getContext?.() || globalThis.SillyTavern?.getContext?.() || {};
  const options = [{ value: '', label: '跟主连接一样', group: '' }];
  for (const p of Array.isArray(s.connPresets) ? s.connPresets : []) {
    if (p && typeof p.name === 'string' && p.name) {
      const model = p.model ? ` (${p.model})` : '';
      options.push({ value: 'saved:' + p.name, label: p.name + model, group: 'saved' });
    }
  }
  const profiles = ctx?.extensionSettings?.connectionManager?.profiles;
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (p && p.id) {
      const model = p.model ? ` (${p.model})` : '';
      options.push({ value: 'profile:' + p.id, label: String(p.name || p.id) + model, group: 'profile' });
    }
  }
  const mainSummary = s.model || s.directModel || '神谕主连接';
  return { mainSummary, outlineSummary: mainSummary, options };
}

function readConnectionCatalog(api) {
  try {
    if (typeof api?.connections?.listOptions === 'function') {
      const data = api.connections.listOptions();
      if (data && Array.isArray(data.options)) return data;
    }
  } catch { /* ignore */ }
  return fallbackListConnectionOptions(api);
}

function getModeConnValue(api, modeId) {
  try {
    if (typeof api?.connections?.getModeSelection === 'function') {
      return String(api.connections.getModeSelection(modeId) || '');
    }
    const s = api?.context?.getSettings?.();
    return String(s?.modeConnSel?.[modeId] || '');
  } catch {
    return '';
  }
}

function setModeConnValue(api, modeId, value) {
  try {
    if (typeof api?.connections?.setModeSelection === 'function') {
      api.connections.setModeSelection(modeId, value || '');
      return;
    }
    const s = api?.context?.getSettings?.();
    if (s && typeof s === 'object') {
      s.modeConnSel ??= {};
      s.modeConnSel[modeId] = value || '';
    }
  } catch (e) {
    console.warn(LOG_PREFIX + '保存大纲模型选择失败:', e);
  }
}

function populateConnectionSelect(select, catalog, { followLabel, currentValue }) {
  if (!select) return;
  select.innerHTML = '';
  addOption(select, '', followLabel);
  const groups = [
    ['saved', '神谕连接存档'],
    ['profile', '酒馆的连接配置文件'],
  ];
  for (const [groupKey, groupLabel] of groups) {
    const items = (catalog.options || []).filter((item) => item && item.group === groupKey);
    if (!items.length) continue;
    const og = document.createElement('optgroup');
    og.label = groupLabel;
    for (const item of items) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      og.appendChild(opt);
    }
    select.appendChild(og);
  }
  if (currentValue && !(catalog.options || []).some((item) => item.value === currentValue)) {
    addOption(select, currentValue, currentValue + '（已失效）');
  }
  select.value = currentValue || '';
}

export function refreshOutlineBarConnections(api = boundApi, root = globalThis.document) {
  if (!root || typeof root.querySelector !== 'function') return;
  const activeApi = api || boundApi || globalThis.StoryOracleAPI;
  const outlineSel = root.querySelector('#so-outline-conn-select');
  const auditSel = root.querySelector('#so-outline-audit-conn-select');
  if (!outlineSel && !auditSel) return;
  const catalog = readConnectionCatalog(activeApi);
  const mainSummary = catalog.mainSummary || '神谕主连接';
  populateConnectionSelect(outlineSel, catalog, {
    followLabel: `跟神谕主连接（当前：${mainSummary}）`,
    currentValue: getModeConnValue(activeApi, 'outline'),
  });
  populateConnectionSelect(auditSel, catalog, {
    followLabel: '跟大纲编写模型一样',
    currentValue: getModeConnValue(activeApi, 'outlineAudit'),
  });
}

function renderLoreModeControls(root, corpora, loreAvailable) {
  const modes = getLoreModes();
  const canonBtn = root.querySelector('#so-outline-canon-toggle');
  if (canonBtn) {
    canonBtn.textContent = modes.enableCanonLookup ? '检索原作：已开启' : '检索原作：已关闭';
    canonBtn.classList.toggle('is-on', modes.enableCanonLookup);
    canonBtn.setAttribute('aria-pressed', String(modes.enableCanonLookup));
  }
  const inspireBtn = root.querySelector('#so-outline-inspire-toggle');
  if (inspireBtn) {
    inspireBtn.textContent = modes.enableInspirationLookup ? '参考灵感小说：已开启' : '参考灵感小说：已关闭';
    inspireBtn.classList.toggle('is-on', modes.enableInspirationLookup);
    inspireBtn.setAttribute('aria-pressed', String(modes.enableInspirationLookup));
  }
  const addSel = root.querySelector('#so-outline-inspire-add');
  if (addSel) {
    addSel.innerHTML = '';
    addOption(addSel, '', loreAvailable ? '选择一本已导入的小说…' : '未检测到 LoreCodex 扩展', true);
    for (const item of corpora) {
      if (!item?.id || modes.inspirationCorpusIds.includes(String(item.id))) continue;
      addOption(addSel, String(item.id), `《${item.name || item.id}》`);
    }
    addSel.value = '';
    addSel.disabled = !loreAvailable;
  }
  const list = root.querySelector('#so-outline-inspire-list');
  if (list) {
    list.innerHTML = '';
    for (const id of modes.inspirationCorpusIds) {
      const hit = corpora.find((c) => String(c.id) === id);
      const chip = document.createElement('span');
      chip.className = 'so-outline-chip';
      chip.dataset.id = id;
      const label = document.createElement('span');
      label.textContent = `《${hit?.name || id}》`;
      chip.appendChild(label);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'so-outline-chip-remove';
      remove.title = '移除这本灵感小说';
      remove.textContent = '×';
      remove.dataset.id = id;
      remove.addEventListener('click', () => {
        const cur = getLoreModes();
        updateLoreModes({ inspirationCorpusIds: cur.inspirationCorpusIds.filter((x) => x !== id) });
        void refreshOutlineBarLore(root);
      });
      chip.appendChild(remove);
      list.appendChild(chip);
    }
  }
  return modes;
}
export async function refreshOutlineBarLore(root = globalThis.document) {
  if (!root || typeof root.querySelector !== 'function') return;
  const corpusSel = root.querySelector('#so-outline-lore-corpus');
  const maxOrderInput = root.querySelector('#so-outline-lore-maxorder');
  const statusEl = root.querySelector('#so-outline-lore-status');
  const refreshBtn = root.querySelector('#so-outline-lore-refresh');
  if (!corpusSel && !statusEl) return;

  const loreApi = getLoreCodexAPI();
  if (!loreApi) {
    if (corpusSel) {
      corpusSel.innerHTML = '';
      addOption(corpusSel, '', '未检测到 LoreCodex 扩展', true);
      corpusSel.disabled = true;
    }
    if (maxOrderInput) {
      maxOrderInput.value = '';
      maxOrderInput.disabled = true;
    }
    if (refreshBtn) refreshBtn.disabled = false;
    renderLoreModeControls(root, [], false);
    if (statusEl) statusEl.textContent = '未检测到 LoreCodex 扩展（仅按当前角色卡与世界书编写大纲）';
    return;
  }

  let corpora = [];
  let binding = null;
  try {
    if (typeof loreApi.listCorpora === 'function') {
      const list = await loreApi.listCorpora();
      if (Array.isArray(list)) corpora = list;
    }
  } catch (e) {
    console.warn(LOG_PREFIX + '读取 LoreCodex 书库列表失败:', e);
  }
  try {
    if (typeof loreApi.getBindingState === 'function') {
      binding = loreApi.getBindingState();
    }
  } catch { /* ignore */ }

  const activeId = String(binding?.activeCorpusId || '');
  if (corpusSel) {
    corpusSel.innerHTML = '';
    addOption(corpusSel, '', '未启用原著书库');
    for (const item of corpora) {
      if (!item || !item.id) continue;
      const countText = (item.arcCount || item.sceneCount)
        ? `（${item.arcCount || 0}幕/${item.sceneCount || 0}场）`
        : '';
      addOption(corpusSel, String(item.id), `《${item.name || item.id}》${countText}`);
    }
    if (activeId && !corpora.some((c) => String(c.id) === activeId)) {
      addOption(corpusSel, activeId, `《${binding?.activeCorpusName || activeId}》`);
    }
    corpusSel.value = activeId;
    corpusSel.disabled = false;
  }

  const modes = renderLoreModeControls(root, corpora, true);

  if (maxOrderInput) {
    const rawMax = binding?.maxOrder ?? binding?.effectiveMaxOrder;
    if (globalThis.document?.activeElement !== maxOrderInput) {
      maxOrderInput.value = (rawMax !== null && rawMax !== undefined && rawMax !== '' && Number(rawMax) > 0)
        ? String(rawMax)
        : '';
    }
    maxOrderInput.disabled = !activeId;
  }

  if (statusEl) {
    if (!activeId) {
      statusEl.textContent = corpora.length
        ? `已连接 LoreCodex（共 ${corpora.length} 本书库，请从上方选择绑定）`
        : '已连接 LoreCodex（当前尚未导入原著书库）';
    } else {
      const matched = corpora.find((c) => String(c.id) === activeId);
      const bookName = matched?.name || binding?.activeCorpusName || activeId;
      const arcText = matched?.arcCount ? `共 ${matched.arcCount} 幕` : '已就绪';
      const maxVal = binding?.effectiveMaxOrder ?? binding?.maxOrder;
      const ceilText = (maxVal !== null && maxVal !== undefined && Number(maxVal) > 0)
        ? `当前故事进度：第 ${maxVal} 序（全书原文开放查阅）`
        : '当前故事进度：自动（全书原文开放查阅）';
      statusEl.textContent = `已连接 LoreCodex：《${bookName}》（${arcText} · ${ceilText}）`;
    }
    if (!modes.enableCanonLookup) statusEl.textContent = '原作检索已关闭（已选的原作书库保留，但本卡写大纲时不会去查原作）';
    if (modes.enableInspirationLookup && !modes.inspirationCorpusIds.length) statusEl.textContent += '；已开启参考灵感小说，请先添加一本';
  }
}

function refreshAutoControls(root = globalThis.document) {
  if (!root || typeof root.querySelector !== 'function') return;
  const cfg = getOutlinePluginSettings();
  const st = getAutoTakeoverStatus();
  const autoBtn = root.querySelector('#so-outline-auto-toggle');
  if (autoBtn) {
    autoBtn.textContent = cfg.autoTakeover ? '自动更新大纲：已开启' : '自动更新大纲：已关闭';
    autoBtn.classList.toggle('is-on', cfg.autoTakeover);
    autoBtn.setAttribute('aria-pressed', String(cfg.autoTakeover));
  }
  const auditBtn = root.querySelector('#so-outline-audit-toggle');
  if (auditBtn) {
    auditBtn.textContent = cfg.independentAudit ? '生成后独立复核：已开启' : '生成后独立复核：已关闭';
    auditBtn.classList.toggle('is-on', cfg.independentAudit);
    auditBtn.setAttribute('aria-pressed', String(cfg.independentAudit));
  }
  const runBtn = root.querySelector('#so-outline-run-now');
  if (runBtn) runBtn.disabled = st.running;
  const warmupInput = root.querySelector('#so-outline-warmup-turns');
  if (warmupInput && document.activeElement !== warmupInput) warmupInput.value = String(cfg.warmupTurns);
  const intervalInput = root.querySelector('#so-outline-interval-turns');
  if (intervalInput && document.activeElement !== intervalInput) intervalInput.value = String(cfg.intervalTurns);
  const lookaheadInput = root.querySelector('#so-outline-lookahead-steps');
  if (lookaheadInput && document.activeElement !== lookaheadInput) lookaheadInput.value = String(cfg.lookaheadSteps);
  const statusEl = root.querySelector('#so-outline-auto-status');
  if (statusEl) {
    statusEl.textContent = st.status || (cfg.autoTakeover ? '自动更新已开启（等待达到设定轮数）' : '自动更新已关闭');
  }
}

function refreshBar(root = document) {
  populateTemplateSelector(root.querySelector('#so-outline-template-select'));
  const status = getTemplateStorageStatus();
  const label = root.querySelector('#so-outline-storage-status');
  if (label) label.textContent = storageLabel(status);
  const manage = root.querySelector('#so-outline-template-manage');
  if (manage) manage.disabled = !status.ready || status.busy;
  const form = root.querySelector('#so-outline-template-form');
  if (form) refreshForm(form);
  refreshOutlineBarConnections(boundApi, root);
  void refreshOutlineBarLore(root);
  refreshAutoControls(root);
}

export function refreshOutlineBarTemplates() { refreshBar(); }

export function buildOutlineBar(barEl, api) {
  boundApi = api || boundApi;
  if (!templatesChangedBound) {
    templatesChangedBound = true;
    document.addEventListener('so-outline-templates-changed', () => refreshBar());
  }
  if (!chatChangedBound) {
    chatChangedBound = true;
    document.addEventListener('so-outline-chat-changed', () => { void refreshOutlineBarLore(); });
  }
  settingsUnsub?.();
  settingsUnsub = subscribeOutlineSettings(() => refreshAutoControls());
  statusUnsub?.();
  statusUnsub = subscribeAutoTakeoverStatus(() => refreshAutoControls());

  barEl.innerHTML =
    '<div class="so-outline-template-selector">' +
    '<div class="so-outline-model-box">' +
    '<div class="so-outline-model-head"><span>模型与连接（大纲专用）</span>' +
    '<button type="button" class="so-outline-mini-btn" id="so-outline-open-conn" title="打开故事神谕连接设置以配置或拉取模型"><i class="fa-solid fa-gear"></i> 配置/拉取模型</button></div>' +
    '<div class="so-outline-model-grid">' +
    '<label class="so-field"><span>大纲编写模型</span><select id="so-outline-conn-select"></select></label>' +
    '<label class="so-field"><span>独立复核模型</span><select id="so-outline-audit-conn-select"></select></label>' +
    '</div>' +
    '<div class="so-outline-model-hint">大纲编写与独立复核使用此处所选的故事神谕模型；找原著剧情、人物设定与后续伏笔时会自动调用 LoreCodex 检索模型全书查找。</div>' +
    '</div>' +
    '<div class="so-outline-lore-box">' +
    '<div class="so-outline-model-head"><span>原著书库（LoreCodex 联动）</span>' +
    '<button type="button" class="so-outline-mini-btn" id="so-outline-lore-refresh" title="刷新 LoreCodex 原著书库列表"><i class="fa-solid fa-rotate"></i> 刷新书库</button></div>' +
    '<div class="so-outline-row so-outline-lore-toggles">' +
    '<button type="button" class="so-outline-mini-btn so-outline-toggle-btn is-on" id="so-outline-canon-toggle" aria-pressed="true" title="开启后，写大纲时可去查原作（同人角色卡用）">检索原作：已开启</button>' +
    '<button type="button" class="so-outline-mini-btn so-outline-toggle-btn" id="so-outline-inspire-toggle" aria-pressed="false" title="开启后，写大纲时可学习名作的构思手法（原创角色卡用，也可和原作一起用）">参考灵感小说：已关闭</button>' +
    '</div>' +
    '<div class="so-outline-lore-grid">' +
    '<label class="so-field"><span>绑定原著书库</span><select id="so-outline-lore-corpus"></select></label>' +
    '<label class="so-field" title="标明当前故事推进到了原著哪一章（仅用于区分「已发生」与「后续原著」，全书原文对大纲模型完全开放以核对伏笔，留空表示自动）"><span>当前故事所处章节序</span><input type="number" id="so-outline-lore-maxorder" min="0" step="1" placeholder="自动"></label>' +
    '</div>' +
    '<div id="so-outline-lore-status" class="so-outline-storage-status" role="status"></div>' +
    '<div class="so-outline-inspire-box">' +
    '<label class="so-field"><span>添加灵感参考小说</span><select id="so-outline-inspire-add"></select></label>' +
    '<div id="so-outline-inspire-list" class="so-outline-chip-list"></div>' +
    '<div class="so-outline-model-hint">灵感参考小说只用来学习名作怎样铺垫、推进矛盾与转折，不会照搬其中的人名、设定和桥段；可同时挂载多本。每个角色卡各自记住自己的设置。</div>' +
    '</div>' +
    '</div>' +
    '<div class="so-outline-auto-box">' +
    '<div class="so-outline-row so-outline-auto-btns">' +
    '<button type="button" class="so-outline-mini-btn so-outline-toggle-btn" id="so-outline-auto-toggle" aria-pressed="false">自动更新大纲：已关闭</button>' +
    '<button type="button" class="so-outline-mini-btn so-outline-toggle-btn" id="so-outline-audit-toggle" aria-pressed="true">生成后独立复核：已开启</button>' +
    '<button type="button" class="so-outline-mini-btn so-outline-run-btn" id="so-outline-run-now"><i class="fa-solid fa-bolt"></i> 立即生成大纲</button>' +
    '</div>' +
    '<div class="so-outline-num-grid">' +
    '<label class="so-field" title="尚无首章大纲时至少完成几轮对话后才自动生成，填 0 表示仅手动建首章后再自动续写"><span>开局延后轮数</span><input type="number" id="so-outline-warmup-turns" min="0" max="20" step="1"></label>' +
    '<label class="so-field" title="已有大纲后每推进几轮真实对话自动更新下一章大纲"><span>每章间隔轮数</span><input type="number" id="so-outline-interval-turns" min="1" max="30" step="1"></label>' +
    '<label class="so-field" title="从 LoreCodex 额外参考几步后续章节目录用于铺垫与避免冲突"><span>后续参考范围</span><input type="number" id="so-outline-lookahead-steps" min="0" max="8" step="1"></label>' +
    '</div>' +
    '<div id="so-outline-auto-status" class="so-outline-storage-status" role="status"></div>' +
    '</div>' +
    '<label class="so-field"><span>大纲模板预设</span><select id="so-outline-template-select"></select></label>' +
    '<div id="so-outline-storage-status" class="so-outline-storage-status" role="status"></div>' +
    '<div class="so-outline-row so-outline-template-row">' +
    '<button type="button" class="so-outline-mini-btn" id="so-outline-template-manage"><i class="fa-solid fa-pen-to-square"></i> 管理模板</button>' +
    '</div><div id="so-outline-template-form" style="display:none"></div>' +
    '<div class="so-outline-row so-outline-action-row">' +
    '<div class="so-outline-context-options">' +
    '<div class="so-outline-context-option"><label class="so-checkbox-field"><input type="checkbox" id="so-outline-include-all-chat"><span>附带大纲对话历史</span></label></div>' +
    '<div class="so-outline-context-option"><label class="so-checkbox-field"><input type="checkbox" id="so-outline-include-plot-guides"><span>附带已启用的世界书大纲</span></label></div>' +
    '<div class="so-outline-context-option"><label class="so-checkbox-field"><input type="checkbox" id="so-outline-use-preset"><span>套用普通聊天保存的预设</span></label></div></div>' +
    '<button type="button" class="so-outline-mini-btn" id="so-outline-fix-tags" title="为AI回复补充或修正标签"><i class="fa-solid fa-tags"></i> 标签补充(仅限最新一楼)</button>' +
    '</div></div>';

  barEl.querySelector('#so-outline-conn-select').addEventListener('change', (e) => {
    setModeConnValue(api, 'outline', e.target.value);
    refreshOutlineBarConnections(api, barEl);
  });
  barEl.querySelector('#so-outline-audit-conn-select').addEventListener('change', (e) => {
    setModeConnValue(api, 'outlineAudit', e.target.value);
    refreshOutlineBarConnections(api, barEl);
  });
  barEl.querySelector('#so-outline-open-conn').addEventListener('click', () => {
    if (typeof api?.connections?.openConnectionSettings === 'function') {
      api.connections.openConnectionSettings('outline');
      return;
    }
    const settingsBtn = document.getElementById('so-settings-btn');
    if (settingsBtn) settingsBtn.click();
    else showToast('请在故事神谕右上角齿轮中配置连接与模型', 'info');
  });

  barEl.querySelector('#so-outline-canon-toggle').addEventListener('click', () => {
    updateLoreModes({ enableCanonLookup: !getLoreModes().enableCanonLookup });
    void refreshOutlineBarLore(barEl);
  });
  barEl.querySelector('#so-outline-inspire-toggle').addEventListener('click', () => {
    updateLoreModes({ enableInspirationLookup: !getLoreModes().enableInspirationLookup });
    void refreshOutlineBarLore(barEl);
  });
  barEl.querySelector('#so-outline-inspire-add').addEventListener('change', (e) => {
    const id = String(e.target.value || '');
    if (!id) return;
    const cur = getLoreModes();
    if (!cur.inspirationCorpusIds.includes(id)) updateLoreModes({ inspirationCorpusIds: [...cur.inspirationCorpusIds, id] });
    void refreshOutlineBarLore(barEl);
  });
  barEl.querySelector('#so-outline-lore-refresh').addEventListener('click', () => {
    void refreshOutlineBarLore(barEl);
  });
  barEl.querySelector('#so-outline-lore-corpus').addEventListener('change', async (e) => {
    const loreApi = getLoreCodexAPI();
    if (loreApi && typeof loreApi.setBindingState === 'function') {
      await loreApi.setBindingState({
        corpusId: e.target.value || '',
        bindToCurrentChar: Boolean(e.target.value),
      });
    }
    await refreshOutlineBarLore(barEl);
  });
  barEl.querySelector('#so-outline-lore-maxorder').addEventListener('change', async (e) => {
    const loreApi = getLoreCodexAPI();
    const raw = String(e.target.value || '').trim();
    const parsed = raw === '' ? null : Math.max(0, Math.floor(Number(raw) || 0));
    if (loreApi && typeof loreApi.setBindingState === 'function') {
      await loreApi.setBindingState({ maxOrder: parsed });
    }
    await refreshOutlineBarLore(barEl);
  });

  // 切换开关只保存设置与刷新按钮状态，绝不立即自动触发模型请求！
  barEl.querySelector('#so-outline-auto-toggle').addEventListener('click', () => {
    const cur = getOutlinePluginSettings();
    updateOutlinePluginSettings({ autoTakeover: !cur.autoTakeover });
  });
  barEl.querySelector('#so-outline-audit-toggle').addEventListener('click', () => {
    const cur = getOutlinePluginSettings();
    updateOutlinePluginSettings({ independentAudit: !cur.independentAudit });
  });
  barEl.querySelector('#so-outline-run-now').addEventListener('click', () => {
    void runAutoOutlineNow({ reason: 'manual' });
  });
  for (const [id, key] of [
    ['so-outline-warmup-turns', 'warmupTurns'],
    ['so-outline-interval-turns', 'intervalTurns'],
    ['so-outline-lookahead-steps', 'lookaheadSteps'],
  ]) {
    barEl.querySelector('#' + id).addEventListener('change', async (e) => {
      const val = Number(e.target.value);
      updateOutlinePluginSettings({ [key]: val });
      if (key === 'lookaheadSteps') {
        const loreApi = getLoreCodexAPI();
        if (loreApi && typeof loreApi.setBindingState === 'function') {
          await loreApi.setBindingState({ lookaheadSteps: val });
          await refreshOutlineBarLore(barEl);
        }
      }
    });
  }

  const form = barEl.querySelector('#so-outline-template-form');
  barEl.querySelector('#so-outline-template-manage').addEventListener('click', async () => {
    if (form.style.display === 'flex') {
      if (await mayLeaveForm(form)) {
        form.style.display = 'none';
        // 明确放弃或已保存后，下次打开读取新的已保存版本。
        formStates.delete(form);
      }
    } else { buildTemplateForm(form); form.style.display = 'flex'; }
  });
  for (const [id, key] of [
    ['so-outline-include-all-chat', OUTLINE_INCLUDE_ALL_CHAT_KEY],
    ['so-outline-include-plot-guides', OUTLINE_INCLUDE_PLOT_GUIDES_KEY],
  ]) {
    const checkbox = barEl.querySelector('#' + id);
    checkbox.checked = false;
    try { checkbox.checked = localStorage.getItem(key) === 'true'; } catch (e) { /* 本页默认关闭 */ }
    checkbox.addEventListener('change', () => {
      try { localStorage.setItem(key, String(checkbox.checked)); } catch (e) {
        console.warn(LOG_PREFIX + '上下文选项未能保存到本浏览器。');
        showToast('选项在本页仍有效，但未能保存；刷新后可能不保留。', 'warning');
      }
      if (key === OUTLINE_INCLUDE_ALL_CHAT_KEY) notifyOutlineHistoryChanged();
    });
  }
  barEl.querySelector('#so-outline-fix-tags').addEventListener('click', () => handleTagFix(api));
  refreshBar(barEl);
}
