// 模块：大纲版扩展设置
// 作用：保存自动更新大纲、生成后独立复核、开局延后轮数、每章间隔轮数与后续剧情参考范围。
// 设置同步写入 SillyTavern extensionSettings.storyOracleOutline 与 localStorage，改开关绝不自动触发模型请求。

const SETTINGS_EXT_KEY = 'storyOracleOutline';
const SETTINGS_LOCAL_KEY = 'so_outline_plugin_settings_v1';

export const DEFAULT_OUTLINE_SETTINGS = Object.freeze({
  autoTakeover: false,
  independentAudit: true,
  warmupTurns: 3,
  intervalTurns: 6,
  lookaheadSteps: 2,
});

const listeners = new Set();

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function normalizeOutlineSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    autoTakeover: src.autoTakeover === true,
    independentAudit: src.independentAudit !== false,
    warmupTurns: clampInt(src.warmupTurns, 0, 20, DEFAULT_OUTLINE_SETTINGS.warmupTurns),
    intervalTurns: clampInt(src.intervalTurns, 1, 30, DEFAULT_OUTLINE_SETTINGS.intervalTurns),
    lookaheadSteps: clampInt(src.lookaheadSteps, 0, 8, DEFAULT_OUTLINE_SETTINGS.lookaheadSteps),
  };
}

function getStContext() {
  try {
    return globalThis.SillyTavern?.getContext?.() || globalThis.window?.SillyTavern?.getContext?.() || null;
  } catch {
    return null;
  }
}

function readLocalSettings() {
  try {
    const raw = globalThis.localStorage?.getItem?.(SETTINGS_LOCAL_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeLocalSettings(settings) {
  try {
    globalThis.localStorage?.setItem?.(SETTINGS_LOCAL_KEY, JSON.stringify(settings));
  } catch { /* ignore */ }
}

export function getOutlinePluginSettings(ctxOverride = null) {
  const ctx = ctxOverride || getStContext();
  const extRaw = ctx?.extensionSettings?.[SETTINGS_EXT_KEY];
  if (extRaw && typeof extRaw === 'object') {
    return normalizeOutlineSettings(extRaw);
  }
  const localRaw = readLocalSettings();
  return normalizeOutlineSettings(localRaw || DEFAULT_OUTLINE_SETTINGS);
}

export function updateOutlinePluginSettings(patch = {}, ctxOverride = null) {
  const current = getOutlinePluginSettings(ctxOverride);
  const next = normalizeOutlineSettings({ ...current, ...(patch || {}) });
  writeLocalSettings(next);
  const ctx = ctxOverride || getStContext();
  if (ctx?.extensionSettings && typeof ctx.extensionSettings === 'object') {
    ctx.extensionSettings[SETTINGS_EXT_KEY] = { ...next };
    try { ctx.saveSettingsDebounced?.(); } catch { /* ignore */ }
  }
  for (const fn of [...listeners]) {
    try { fn({ ...next }); } catch { /* ignore */ }
  }
  return next;
}

export function subscribeOutlineSettings(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
