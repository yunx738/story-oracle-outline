// 模块：剧情大纲注入世界书
// 作用：把带模板标签的大纲原文写入 TavernHelper 世界书「<角色>-剧情指导」。
// 只使用同一个 Helper 的公开接口，不依赖 Story Oracle 主体私有函数。
import {
  detectOutlineTagName,
  extractTagContentFromEnd,
  extractTagNameFromTemplate,
  getCurrentTemplate,
} from "./tags.js";
import { showToast } from "./toast.js";
import { LOG_PREFIX } from "./constants.js";

let soApi = null;
// 按书名而非消息加锁，覆盖读取、选择、写入和关联；不同目标书互不抢占面板。
const pendingBooks = new Set();

export function setStoryOracleApi(api) {
  soApi = api;
}

function getPublicContext() {
  return (
    soApi?.context?.getContext?.() ||
    window.SillyTavern?.getContext?.() ||
    (window.parent || window).SillyTavern?.getContext?.() ||
    null
  );
}

function captureTarget() {
  const ctx = getPublicContext();
  if (!ctx || typeof ctx.name2 !== "string" || !ctx.name2.trim()) {
    throw new Error("未找到当前角色");
  }
  return {
    name: ctx.name2,
    characterId: ctx.characterId ?? null,
    avatar: ctx.avatar ?? ctx.characters?.[ctx.characterId]?.avatar ?? null,
    chatId: ctx.getCurrentChatId?.() ?? ctx.chatId ?? ctx.chat_id ?? null,
    groupId: ctx.groupId ?? null,
  };
}

function assertTarget(target) {
  const current = captureTarget();
  if (Object.keys(target).some((key) => target[key] !== current[key])) {
    throw new Error("角色或聊天已变化，已停止操作，请在当前会话重新确认");
  }
}

function getHelperCandidates() {
  const pwin = (typeof window !== "undefined" && (window.parent || window)) || {};
  const win = typeof window !== "undefined" ? window : {};
  return [
    pwin.TavernHelper_API_ACU,
    win.TavernHelper_API_ACU,
    pwin.TavernHelper,
    win.TavernHelper,
    getPublicContext(),
  ].filter((api, i, arr) => api && arr.indexOf(api) === i);
}

function getPlotAPI() {
  const apis = getHelperCandidates();
  const writable = apis.filter((api) => isWritableHelper(api));
  // 优先能由同一对象完成读写和关联的候选；仅剩读写能力时仍由后续精确报告关联未完成。
  return writable.find((api) =>
    (typeof api.getCharWorldbookNames === "function" && typeof api.rebindCharWorldbooks === "function") ||
    (typeof api.getCharLorebooks === "function" && typeof api.setCurrentCharLorebooks === "function"),
  ) || writable[0] || null;
}

function reportFailure(message, error = null, level = "error") {
  console[level === "warning" ? "warn" : level](LOG_PREFIX + message, ...(error ? [error] : []));
  showToast(message, level);
  return false;
}

function entryNumber(entry) {
  if (entry.comment === "剧情指导") return 1;
  return Number(entry.comment.slice("剧情指导".length));
}

function getPlotEntries(entries) {
  return entries
    .filter((entry) => typeof entry?.comment === "string" && /^剧情指导(?:\d+)?$/.test(entry.comment))
    .sort((a, b) => entryNumber(a) - entryNumber(b));
}

function validUid(uid) {
  return Number.isSafeInteger(uid) && uid >= 0;
}

function requireEntries(entries) {
  if (!Array.isArray(entries)) throw new Error("辅助 API 未返回有效的世界书条目集合");
  return entries;
}

async function readEntries(operation) {
  assertTarget(operation.target);
  const entries = requireEntries(await operation.api.getLorebookEntries(operation.bookName));
  assertTarget(operation.target);
  return entries;
}

function beforeWrite(operation) {
  assertTarget(operation.target);
  // Helper 可能在写入成功后的回读阶段抛错；调用过写接口便不能断言完全未写入。
  operation.writeAttempted = true;
}

function plotSnapshot(entries) {
  return getPlotEntries(entries).map(({ uid, comment, content, enabled }) => ({ uid, comment, content, enabled }));
}

function assertSamePlots(expected, entries) {
  const current = plotSnapshot(entries);
  if (current.length !== expected.length || expected.some((old) => {
    const matches = current.filter((entry) => entry.uid === old.uid);
    return matches.length !== 1 || Object.keys(old).some((key) => old[key] !== matches[0][key]);
  })) {
    throw new Error("剧情条目已变化，请检查世界书后重试并重新确认");
  }
}

function assertUniquePlotUids(entries) {
  for (const plot of getPlotEntries(entries)) {
    if (!validUid(plot.uid) || entries.filter((entry) => entry.uid === plot.uid).length !== 1) {
      throw new Error("剧情条目的 UID 缺失或不唯一，已停止写入，请检查世界书");
    }
  }
}

function assertOverwriteTarget(selected, entries) {
  const latest = getPlotEntries(entries).at(-1);
  if (!validUid(selected.uid) || !latest || latest.uid !== selected.uid ||
    latest.comment !== selected.comment || latest.content !== selected.content ||
    entries.filter((entry) => entry.uid === selected.uid).length !== 1) {
    throw new Error("待覆盖的条目或内容已变化，请重试并重新确认");
  }
}

function showInlineChoicePanel(anchorMsg, message, choices) {
  return new Promise((resolve) => {
    if (!anchorMsg?.isConnected || !anchorMsg.parentNode) {
      console.warn(LOG_PREFIX + "无法显示操作选择，已取消本次写入");
      resolve("cancel");
      return;
    }
    // 不删除其他操作的待决面板，否则它们的 Promise 将永远无法结束。
    const panel = document.createElement("div");
    panel.className = "so-inline-choice-panel";
    const msgEl = document.createElement("div");
    msgEl.className = "so-inline-choice-msg";
    msgEl.textContent = message;
    const actions = document.createElement("div");
    actions.className = "so-inline-choice-actions";
    const listeners = [];
    let settled = false;
    let observer = null;
    function finish(value) {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      for (const [button, listener] of listeners) button.removeEventListener("click", listener);
      panel.remove();
      resolve(value);
    }
    function cancelIfDisconnected() {
      if (settled) return true;
      if (anchorMsg.isConnected && panel.isConnected) return false;
      console.warn(LOG_PREFIX + "操作面板或消息已移除，已取消本次写入");
      finish("cancel");
      return true;
    }
    choices.forEach((choice) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "so-fix-run-btn so-inline-choice-btn " + (choice.variant || "");
      btn.textContent = choice.label;
      const onClick = () => {
        if (cancelIfDisconnected()) return;
        console.info(LOG_PREFIX + "剧情指导操作选择：" + choice.label);
        finish(choice.value);
      };
      btn.addEventListener("click", onClick);
      listeners.push([btn, onClick]);
      actions.appendChild(btn);
    });
    panel.append(msgEl, actions);
    try {
      anchorMsg.parentNode.insertBefore(panel, anchorMsg.nextSibling);
      // 只在本面板待决期间观察公开 DOM；祖先聊天容器移除也会结束选择并释放书锁。
      observer = new MutationObserver(cancelIfDisconnected);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      if (cancelIfDisconnected()) return;
    } catch (error) {
      console.error(LOG_PREFIX + "操作面板生命周期监听失败，已取消本次写入", error);
      finish("cancel");
      return;
    }
    try {
      panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch {
      // 滚动仅为提示，不影响选择。
    }
  });
}

function makePlotEntry(content, comment) {
  return {
    comment,
    content,
    keys: [],
    enabled: true,
    type: "constant",
    position: "at_depth_as_system",
    order: 9999,
    depth: 4,
    prevent_recursion: true,
  };
}

function findNewEntry(entries, previous, created, declaredUids) {
  const oldUids = new Set(previous.map((entry) => entry.uid));
  const matches = entries.filter((entry) => validUid(entry.uid) && !oldUids.has(entry.uid) &&
    entry.comment === created.comment && entry.content === created.content);
  if (matches.length !== 1 || matches[0].enabled !== true ||
    entries.filter((entry) => entry.uid === matches[0].uid).length !== 1 ||
    (Array.isArray(declaredUids) &&
      (declaredUids.length !== 1 || declaredUids[0] !== matches[0].uid))) {
    throw new Error("无法唯一确认新增条目的 UID，状态未确认；未继续禁用旧条目，请检查世界书");
  }
  return matches[0];
}

async function recoverEnabled(operation, oldEntries, created, cause) {
  let confirmed = true;
  try {
    beforeWrite(operation);
    const result = await operation.api.setLorebookEntries(operation.bookName,
      oldEntries.map(({ uid, enabled }) => ({ uid, enabled })));
    if (result === false) throw new Error("辅助 API 明确拒绝恢复旧条目");
  } catch (error) {
    confirmed = false;
    console.error(LOG_PREFIX + "恢复旧条目启用状态失败", error);
  }
  try {
    const entries = await readEntries(operation);
    const matches = entries.filter((entry) => entry.uid === created.uid &&
      entry.comment === created.comment && entry.content === created.content);
    if (matches.length !== 1) throw new Error("无法确认需要停用的新条目");
    beforeWrite(operation);
    const result = await operation.api.setLorebookEntries(operation.bookName, [{ uid: created.uid, enabled: false }]);
    if (result === false) throw new Error("辅助 API 明确拒绝停用新条目");
  } catch (error) {
    confirmed = false;
    console.error(LOG_PREFIX + "停用本次新条目失败", error);
  }
  try {
    const entries = await readEntries(operation);
    const expected = oldEntries.concat({ ...created, enabled: false });
    if (expected.some((old) => {
      const matches = entries.filter((entry) => entry.uid === old.uid);
      return matches.length !== 1 || matches[0].enabled !== old.enabled;
    })) throw new Error("补偿后的启用状态回读不一致");
  } catch (error) {
    confirmed = false;
    console.error(LOG_PREFIX + "补偿结果核验失败", error);
  }
  return reportFailure(confirmed
    ? "禁用旧条目失败；辅助 API 回读已确认旧条目启用状态已恢复、本次新条目已停用但未删除，请核对后重试"
    : "禁用旧条目失败，已尝试补偿，但状态未确认；请检查世界书中的新旧条目后重试", cause);
}

function entryTagTier(entry, fallbackTag = "plot_outline") {
  const detected = detectOutlineTagName(entry?.content || "");
  return (detected || fallbackTag || "plot_outline").toLowerCase();
}

async function createPlotEntry(operation, previous, created) {
  const { api, bookName } = operation;
  const expected = plotSnapshot(previous);
  const createdTier = entryTagTier(created, operation.tagName || "plot_outline");
  // 同层级轮换：新建 <plot_outline> 只停用同为 <plot_outline> 的旧条目，保留已启用的 <volume_outline> 与 <arc_outline>。
  const enabled = getPlotEntries(previous).filter((entry) =>
    entry.enabled === true && entryTagTier(entry) === createdTier
  );
  if (typeof api.updateLorebookEntriesWith === "function") {
    beforeWrite(operation);
    const result = await api.updateLorebookEntriesWith(bookName, (entries) => {
      assertTarget(operation.target);
      requireEntries(entries);
      assertSamePlots(expected, entries);
      assertUniquePlotUids(entries);
      // updater 返回完整集合：旧条目原序保留全部，只改 enabled，新条目末尾不带 UID。
      return entries.map((entry) => enabled.some((old) => old.uid === entry.uid)
        ? { ...entry, enabled: false } : entry).concat(created);
    });
    assertTarget(operation.target);
    const saved = requireEntries(result);
    findNewEntry(saved, previous, created);
    if (enabled.some((old) => !saved.some((entry) => entry.uid === old.uid && entry.enabled === false))) {
      throw new Error("辅助 API 返回的旧条目启用状态不一致，请检查世界书");
    }
    return true;
  }

  // 两步接口没有原子性：先创建，明确识别新 UID 后才能禁用原先已启用的旧条目。
  beforeWrite(operation);
  const result = await api.createLorebookEntries(bookName, [created]);
  const entries = await readEntries(operation);
  const added = findNewEntry(entries, previous, created, result?.new_uids);
  assertSamePlots(expected, entries.filter((entry) => entry.uid !== added.uid));
  if (!enabled.length) return true;
  beforeWrite(operation);
  try {
    const disabled = await api.setLorebookEntries(bookName, enabled.map(({ uid }) => ({ uid, enabled: false })));
    if (disabled === false) throw new Error("辅助 API 明确拒绝禁用旧条目");
    const saved = await readEntries(operation);
    if (enabled.some((old) => !saved.some((entry) => entry.uid === old.uid && entry.enabled === false))) {
      throw new Error("禁用旧条目的结果回读不一致");
    }
    findNewEntry(saved, previous, created, [added.uid]);
    return true;
  } catch (error) {
    return recoverEnabled(operation, enabled, added, error);
  }
}

async function overwritePlotEntry(operation, selected) {
  const { api, bookName } = operation;
  beforeWrite(operation);
  if (typeof api.updateLorebookEntriesWith === "function") {
    const result = await api.updateLorebookEntriesWith(bookName, (entries) => {
      assertTarget(operation.target);
      requireEntries(entries);
      assertOverwriteTarget(selected, entries);
      return entries.map((entry) => entry.uid === selected.uid ? { ...entry, content: operation.content } : entry);
    });
    assertOverwriteTarget({ ...selected, content: operation.content }, requireEntries(result));
  } else {
    // setter 只收 UID 和 content，不能把用户确认前的旧字段快照回写。
    const result = await api.setLorebookEntries(bookName, [{ uid: selected.uid, content: operation.content }]);
    if (result === false) throw new Error("辅助 API 明确拒绝覆盖条目");
    assertOverwriteTarget({ ...selected, content: operation.content }, await readEntries(operation));
  }
  assertTarget(operation.target);
}

async function linkWorldbookToCurrentCharacter(operation) {
  const { bookName } = operation;
  assertTarget(operation.target);
  const candidates = [operation.api, operation.originalApi, ...getHelperCandidates()]
    .filter((api, i, arr) => api && arr.indexOf(api) === i);
  let getBindings = null;
  let setBindings = null;
  for (const api of candidates) {
    if (typeof api.getCharWorldbookNames === "function" && typeof api.rebindCharWorldbooks === "function") {
      getBindings = () => api.getCharWorldbookNames("current");
      setBindings = (current, additional) => api.rebindCharWorldbooks("current", {
        primary: current.primary ?? null,
        additional: additional.concat(bookName),
      });
      break;
    }
    if (typeof api.getCharLorebooks === "function" && typeof api.setCurrentCharLorebooks === "function") {
      getBindings = () => api.getCharLorebooks();
      setBindings = (current, additional) => api.setCurrentCharLorebooks({
        ...current,
        additional: additional.concat(bookName),
      });
      break;
    }
  }
  if (!getBindings || !setBindings) {
    throw new Error("当前 Helper 缺少完整的角色世界书关联接口");
  }
  const current = await getBindings();
  assertTarget(operation.target);
  if (!current || typeof current !== "object") throw new Error("无法读取当前角色世界书关联");
  const additional = Array.isArray(current.additional) ? current.additional : [];
  if (current.primary === bookName || additional.includes(bookName)) return;
  beforeWrite(operation);
  const result = await setBindings(current, additional);
  if (result === false) throw new Error("辅助 API 明确拒绝关联世界书");
  assertTarget(operation.target);
  const confirmed = await getBindings();
  assertTarget(operation.target);
  const confirmedAdditional = Array.isArray(confirmed?.additional) ? confirmed.additional : [];
  if (confirmed?.primary !== bookName && !confirmedAdditional.includes(bookName)) {
    throw new Error("角色世界书关联回读未确认");
  }
}

// ── 世界书解析/创建：兼容含《》、空格的角色名，以及创建后短暂读不到、酒馆改名保存、world_names 缓存未刷新的情况 ──
const resolvedBookNames = new Map();
let plotBookRetryDelays = [300, 450, 600, 800, 1000, 1200];
let plotBookSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let nativeWiModPromise = null;
let nativeWiModOverride = undefined;

/** 仅供离线测试：缩短重试间隔并替换等待函数。 */
export function __setPlotBookTiming({ delays, sleep } = {}) {
  if (Array.isArray(delays)) plotBookRetryDelays = delays;
  if (typeof sleep === "function") plotBookSleep = sleep;
}

/** 仅供离线测试：注入或清除原生 world-info.js 模块替身。 */
export function __setNativeWorldInfoModule(mod) {
  nativeWiModOverride = mod;
}

/** 仅供离线测试：清空已记住的世界书名缓存（模拟页面刷新）。 */
export function __clearResolvedBookNames() {
  resolvedBookNames.clear();
}

async function loadNativeWorldInfoModule() {
  if (nativeWiModOverride !== undefined) return nativeWiModOverride;
  if (typeof window === "undefined" || !/^https?:$/i.test(window.location?.protocol || "")) {
    return null;
  }
  if (!nativeWiModPromise) {
    nativeWiModPromise = import("/scripts/world-info.js").catch(() => null);
  }
  return nativeWiModPromise;
}

async function refreshWorldInfoList(ctx, wiMod, api = null) {
  const errors = [];
  let refreshed = false;
  const tryRefresh = async (label, fn) => {
    if (typeof fn !== "function") return;
    try {
      await fn();
      refreshed = true;
    } catch (error) {
      errors.push(label + "：" + (error?.message || error));
    }
  };
  await tryRefresh("world-info.updateWorldInfoList", wiMod?.updateWorldInfoList);
  if (!refreshed) {
    await tryRefresh("ctx.updateWorldInfoList", ctx?.updateWorldInfoList);
  }
  if (api && typeof api.refreshHelperWorldbooks === "function") {
    await tryRefresh("refreshHelperWorldbooks", () => api.refreshHelperWorldbooks());
  }
  return { refreshed, error: errors.join("；") };
}

// 与酒馆保存世界书文件名时的清理规则对齐：去掉文件名非法字符与控制字符、合并空白、去掉结尾的点和空格。
export function normalizeBookName(name) {
  return String(name ?? "")
    .normalize("NFC")
    .replace(/[\/\\?<>:*|"\u0000-\u001f\u0080-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/, "")
    .trim()
    .toLowerCase();
}

async function listExistingBookNames(api, { ctx = null, wiMod = null } = {}) {
  const names = new Set();
  const add = (value) => {
    const list = Array.isArray(value) ? value : (value && typeof value === "object" ? Object.values(value) : []);
    for (const item of list) {
      const n = typeof item === "string" ? item : (item?.name || item?.file_id || item?.id);
      if (typeof n === "string" && n) names.add(n);
    }
  };
  const pwin = (typeof window !== "undefined" && (window.parent || window)) || {};
  const win = typeof window !== "undefined" ? window : {};
  const sources = [
    api,
    pwin.TavernHelper,
    win.TavernHelper,
    pwin.TavernHelper_API_ACU,
    win.TavernHelper_API_ACU,
    ctx || getPublicContext(),
    wiMod,
  ].filter((src, i, arr) => src && arr.indexOf(src) === i);
  for (const src of sources) {
    for (const fn of ["getWorldbookNames", "getLorebooks", "getWorldInfoNames"]) {
      if (typeof src[fn] === "function") {
        try { add(await src[fn]()); } catch { /* 忽略单个来源失败 */ }
      }
    }
    try { add(src.world_names); } catch { /* ignore */ }
  }
  try { add(pwin.world_names); } catch { /* ignore */ }
  try { add(win.world_names); } catch { /* ignore */ }
  return [...names];
}

async function findExistingBookName(api, wanted, opts = {}) {
  const target = normalizeBookName(wanted);
  const safeTarget = normalizeBookName(safeBookName(wanted));
  const names = await listExistingBookNames(api, opts);
  if (names.includes(wanted)) return { name: wanted, names };
  const hit = names.find((n) => normalizeBookName(n) === target);
  if (hit) return { name: hit, names };
  if (safeTarget && safeTarget !== target) {
    const safeHit = names.find((n) => normalizeBookName(n) === safeTarget);
    if (safeHit) return { name: safeHit, names };
  }
  return { name: null, names };
}

function isBookMissingError(error) {
  if (!error) return false;
  if (error.name === "AbortError") return false;
  const msg = String(error?.message ?? error ?? "");
  if (!msg || msg.includes("角色或聊天已变化")) return false;
  if (
    msg.includes("未能找到世界书") ||
    msg.includes("未找到世界书") ||
    msg.includes("找不到世界书") ||
    msg.includes("世界书不存在") ||
    msg.includes("未返回有效的世界书条目集合")
  ) {
    return true;
  }
  const lower = msg.toLowerCase();
  return (
    lower.includes("not found") ||
    lower.includes("does not exist") ||
    lower.includes("doesn't exist") ||
    lower.includes("no such world") ||
    lower.includes("cannot find world") ||
    /\b404\b/.test(lower)
  );
}

function safeBookName(name) {
  return String(name ?? "").replace(/[《》]/g, "").replace(/\s+/g, " ").trim();
}

function isWritableHelper(api) {
  return Boolean(api && typeof api.getLorebookEntries === "function" &&
    (typeof api.updateLorebookEntriesWith === "function" ||
      (typeof api.createLorebookEntries === "function" && typeof api.setLorebookEntries === "function")));
}

function toNativeWorldInfoEntry(entry, uid, existingRaw = null) {
  if (existingRaw && typeof existingRaw === "object") {
    return {
      ...existingRaw,
      uid,
      comment: entry.comment ?? existingRaw.comment ?? "",
      content: entry.content ?? existingRaw.content ?? "",
      disable: entry.enabled === false,
    };
  }
  return {
    uid,
    key: Array.isArray(entry.keys) ? entry.keys : [],
    keysecondary: [],
    comment: entry.comment || "",
    content: entry.content || "",
    constant: entry.type === "constant" || entry.constant !== false,
    vectorized: false,
    selective: false,
    selectiveLogic: 0,
    addMemo: true,
    order: Number.isFinite(entry.order) ? entry.order : 9999,
    position: 4,
    disable: entry.enabled === false,
    excludeRecursion: false,
    preventRecursion: entry.prevent_recursion !== false,
    delayUntilRecursion: false,
    probability: 100,
    useProbability: true,
    depth: Number.isFinite(entry.depth) ? entry.depth : 4,
    role: 0,
    group: "",
    groupOverride: false,
    groupWeight: 100,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    useGroupScoring: null,
    automationId: "",
    sticky: 0,
    cooldown: 0,
    delay: 0,
  };
}

function createNativeWorldInfoAdapter(ctx, wiMod) {
  const loadFn = wiMod?.loadWorldInfo || ctx?.loadWorldInfo;
  const saveFn = wiMod?.saveWorldInfo || ctx?.saveWorldInfo;
  const canHttpSave = typeof fetch === "function" && typeof ctx?.getRequestHeaders === "function";
  if (typeof loadFn !== "function" || (typeof saveFn !== "function" && !canHttpSave)) {
    return null;
  }
  const loadBook = async (name) => {
    const wi = await loadFn(name);
    if (!wi || typeof wi !== "object" || !wi.entries || typeof wi.entries !== "object") {
      throw new Error("未能找到世界书 '" + name + "'");
    }
    return wi;
  };
  const normalizeRawEntries = (wi) =>
    Object.values(wi.entries)
      .filter((e) => e && typeof e === "object")
      .map((e) => ({
        ...e,
        uid: Number.isSafeInteger(e.uid) ? e.uid : Number(e.uid),
        enabled: e.disable !== true,
      }));
  const saveBook = async (name, data) => {
    if (typeof saveFn === "function") {
      await saveFn(name, data, true);
    } else {
      const headers = {
        ...(ctx.getRequestHeaders() || {}),
        "Content-Type": "application/json",
      };
      const res = await fetch("/api/worldinfo/edit", {
        method: "POST",
        headers,
        body: JSON.stringify({ name, data }),
      });
      if (!res.ok) {
        let detail = "";
        try { detail = (await res.text()).slice(0, 160); } catch { /* ignore */ }
        throw new Error(`HTTP ${res.status}${detail ? ": " + detail : ""}`);
      }
    }
    await refreshWorldInfoList(ctx, wiMod, null);
  };
  return {
    __nativeWorldInfoAdapter: true,
    getLorebookEntries: async (name) => normalizeRawEntries(await loadBook(name)),
    updateLorebookEntriesWith: async (name, updater) => {
      const wi = await loadBook(name);
      const rawByUid = new Map();
      for (const raw of Object.values(wi.entries)) {
        if (raw && typeof raw === "object" && validUid(raw.uid)) rawByUid.set(raw.uid, raw);
      }
      const current = normalizeRawEntries(wi);
      const updated = updater(current);
      requireEntries(updated);
      let nextUid = current.reduce((max, e) => (validUid(e.uid) ? Math.max(max, e.uid) : max), -1) + 1;
      const nextEntriesMap = {};
      const returned = [];
      for (const item of updated) {
        const uid = validUid(item.uid) ? item.uid : nextUid++;
        const raw = toNativeWorldInfoEntry(item, uid, rawByUid.get(uid) || null);
        nextEntriesMap[String(uid)] = raw;
        returned.push({ ...raw, uid, enabled: raw.disable !== true });
      }
      await saveBook(name, { ...wi, entries: nextEntriesMap });
      return returned;
    },
  };
}

// 创建世界书的候选途径：现代 createWorldbook / 旧版 createLorebook → 酒馆原生新建/保存 → 后端 /api/worldinfo/edit。
function collectCreators(primaryApi, ctx = null, wiMod = null) {
  const pwin = (typeof window !== "undefined" && (window.parent || window)) || {};
  const win = typeof window !== "undefined" ? window : {};
  const out = [];
  const seenApi = new Set();
  const helperLabel = (api) => {
    if (api === pwin.TavernHelper_API_ACU || api === win.TavernHelper_API_ACU) return "数据库(ACU)辅助接口";
    if (api === pwin.TavernHelper || api === win.TavernHelper) return "酒馆助手";
    return "当前辅助接口";
  };
  const pushHelper = (api) => {
    if (!api || seenApi.has(api)) return;
    const hasModern = typeof api.createWorldbook === "function";
    const hasLegacy = typeof api.createLorebook === "function";
    if (!hasModern && !hasLegacy) return;
    seenApi.add(api);
    out.push({
      label: helperLabel(api),
      api,
      kind: hasModern ? "worldbook" : "lorebook",
    });
  };
  pushHelper(primaryApi);
  pushHelper(pwin.TavernHelper);
  pushHelper(win.TavernHelper);
  pushHelper(pwin.TavernHelper_API_ACU);
  pushHelper(win.TavernHelper_API_ACU);

  const liveCtx = ctx || getPublicContext();
  const nativeCreateFn = wiMod?.createNewWorldInfo || liveCtx?.createWorldBook;
  if (typeof nativeCreateFn === "function") {
    out.push({ label: "酒馆原生新建", api: wiMod || liveCtx, kind: "native-create", fn: nativeCreateFn });
  }
  const nativeSaveFn = wiMod?.saveWorldInfo || liveCtx?.saveWorldInfo;
  if (typeof nativeSaveFn === "function") {
    out.push({ label: "酒馆自带保存", api: wiMod || liveCtx, kind: "native-save", fn: nativeSaveFn });
  }
  if (typeof fetch === "function" && typeof liveCtx?.getRequestHeaders === "function") {
    out.push({ label: "酒馆后端接口(/api/worldinfo/edit)", api: liveCtx, kind: "http-edit" });
  }
  return out;
}

async function createByCandidate(candidate, name, { ctx = null, wiMod = null, primaryApi = null } = {}) {
  let ok = false;
  if (candidate.kind === "worldbook") {
    try {
      const res = await candidate.api.createWorldbook(name, []);
      ok = res !== false;
    } catch (error) {
      if (typeof candidate.api.createLorebook === "function") {
        ok = (await candidate.api.createLorebook(name)) === true;
      } else {
        throw error;
      }
    }
  } else if (candidate.kind === "lorebook") {
    ok = (await candidate.api.createLorebook(name)) === true;
  } else if (candidate.kind === "native-create") {
    const res = await candidate.fn(name, { interactive: false });
    ok = res !== false;
  } else if (candidate.kind === "native-save") {
    await candidate.fn(name, { entries: {} }, true);
    ok = true;
  } else if (candidate.kind === "http-edit") {
    const liveCtx = ctx || candidate.api;
    const headers = {
      ...(liveCtx.getRequestHeaders() || {}),
      "Content-Type": "application/json",
    };
    const res = await fetch("/api/worldinfo/edit", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, data: { entries: {} } }),
    });
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.text()).slice(0, 160); } catch { /* ignore */ }
      throw new Error(`HTTP ${res.status}${detail ? ": " + detail : ""}`);
    }
    ok = true;
  }
  const refresh = await refreshWorldInfoList(ctx || getPublicContext(), wiMod, primaryApi);
  return { confirmed: ok, refresh };
}

async function tryReadWith(operation, readerApi, name) {
  const prevApi = operation.api;
  const prevName = operation.bookName;
  operation.api = readerApi;
  operation.bookName = name;
  try {
    return await readEntries(operation);
  } catch (error) {
    operation.api = prevApi;
    operation.bookName = prevName;
    if (!isBookMissingError(error)) throw error;
    return null;
  }
}

/**
 * 解析或创建「<角色>-剧情指导」世界书（手动与自动注入共用）：
 * 1. 先按原名读取；读不到时先按「清理后的名字 / 安全名称」找已存在的同名书，避免重复创建；
 * 2. 确实没有才创建。创建后显式刷新酒馆世界书列表（updateWorldInfoList），再核对列表并读取；
 *    核对不到就换下一个创建途径（现代 createWorldbook → 旧版 createLorebook → 酒馆原生新建/保存 → /api/worldinfo/edit）；
 * 3. 若酒馆原生已确认书存在而 Helper 缓存仍读不到，回退到酒馆原生读写适配器完成写入，避免因旧缓存死循环；
 * 4. 原名反复失败时，改用去掉《》、合并空格的安全名称，并在 operation.notice 里写明实际使用的名字；
 * 5. 成功后 operation.bookName / operation.api 为实际可读写的书名与接口，后续读写和角色关联都用它们。
 */
export async function resolveOrCreatePlotBook(operation, { signal = null } = {}) {
  const wanted = operation.bookName;
  const originalApi = operation.api;
  operation.originalApi = originalApi;
  const ctx = getPublicContext();
  const wiMod = await loadNativeWorldInfoModule();
  const nativeAdapter = createNativeWorldInfoAdapter(ctx, wiMod);
  const remembered = resolvedBookNames.get(wanted);

  if (originalApi) {
    const initial = await tryReadWith(operation, originalApi, remembered || wanted);
    if (initial) return initial;
  }

  const nameOrder = [wanted];
  const safe = safeBookName(wanted);
  if (safe && safe !== wanted) nameOrder.push(safe);

  const log = [];
  let lastNames = [];
  for (const name of nameOrder) {
    // 已存在（含酒馆清理后的名字或去掉《》的安全名）则直接使用，不重复创建
    const ex = await findExistingBookName(originalApi, name, { ctx, wiMod });
    lastNames = ex.names;
    if (ex.name) {
      const existingReaders = [originalApi, nativeAdapter].filter((a) => isWritableHelper(a));
      for (const reader of existingReaders) {
        const entries = await tryReadWith(operation, reader, ex.name);
        if (entries) {
          resolvedBookNames.set(wanted, ex.name);
          if (ex.name !== wanted) operation.notice = "实际使用的世界书名称为「" + ex.name + "」";
          return entries;
        }
      }
    }

    const creators = collectCreators(originalApi, ctx, wiMod);
    if (!creators.length) {
      log.push("没有可用的创建世界书接口");
      continue;
    }
    for (let ci = 0; ci < creators.length; ci++) {
      const creator = creators[ci];
      assertTarget(operation.target);
      let confirmed = false;
      let refreshNote = "";
      try {
        const created = await createByCandidate(creator, name, { ctx, wiMod, primaryApi: originalApi });
        confirmed = created.confirmed;
        if (created.refresh?.error) refreshNote = "（刷新列表异常：" + created.refresh.error + "）";
      } catch (error) {
        log.push(creator.label + " 创建「" + name + "」报错：" + (error?.message || error));
        continue;
      }
      const delays = ci === 0 ? plotBookRetryDelays : plotBookRetryDelays.slice(0, 3);
      const midAttempt = Math.max(1, Math.ceil(delays.length / 2));
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        if (signal?.aborted) throw new DOMException("已取消", "AbortError");
        if (attempt === midAttempt) {
          await refreshWorldInfoList(ctx, wiMod, originalApi);
        }
        const found = await findExistingBookName(originalApi, name, { ctx, wiMod });
        lastNames = found.names;
        const real = found.name || name;
        const readers = [originalApi, creator.api].filter((api, i, arr) => isWritableHelper(api) && arr.indexOf(api) === i);
        for (const reader of readers) {
          const entries = await tryReadWith(operation, reader, real);
          if (entries) {
            resolvedBookNames.set(wanted, real);
            if (real !== wanted) operation.notice = "实际使用的世界书名称为「" + real + "」";
            operation.createdWith = creator.label;
            return entries;
          }
        }
        // 在本途径最后一次核对时，若 Helper 缓存仍未同步但酒馆原生已确认书存在，则改用酒馆原生读写适配器完成写入。
        if (attempt === delays.length && nativeAdapter) {
          const nativeEntries = await tryReadWith(operation, nativeAdapter, real);
          if (nativeEntries) {
            resolvedBookNames.set(wanted, real);
            if (real !== wanted) operation.notice = "实际使用的世界书名称为「" + real + "」";
            operation.createdWith = creator.label + "（酒馆原生读写）";
            return nativeEntries;
          }
        }
        if (attempt < delays.length) await plotBookSleep(delays[attempt]);
      }
      log.push(
        creator.label +
        (confirmed
          ? " 返回成功，但世界书列表里始终没有「" + name + "」"
          : " 没有确认创建成功，且列表里没有「" + name + "」") +
        refreshNote,
      );
    }
  }

  operation.api = originalApi;
  operation.bookName = wanted;
  const shown = lastNames.length
    ? "当前能看到的世界书有：" + lastNames.slice(0, 12).map((n) => "「" + n + "」").join("") + (lastNames.length > 12 ? "等 " + lastNames.length + " 本" : "")
    : "当前读不到任何世界书列表";
  throw new Error(
    "没能创建世界书「" + wanted + "」" + (nameOrder.length > 1 ? "（也试过安全名称「" + nameOrder[1] + "」）" : "") + "。" +
    "已核对：" + log.join("；") + "。" + shown +
    "。世界书确认不存在，没有覆盖任何已有内容；请手动新建一本名为「" + (nameOrder[1] || wanted) + "」的世界书后重试。",
  );
}
export async function injectOutlineToWorldInfo(content, anchorMsg) {
  let operation = null;
  let lockedBook = null;
  try {
    if (typeof content !== "string" || !content.trim()) return reportFailure("内容为空", null, "warning");
    const template = getCurrentTemplate();
    if (!template) return reportFailure("未找到大纲模板", null, "warning");
    const tagName = extractTagNameFromTemplate(template.content);
    if (!tagName) return reportFailure("模板格式错误：未找到闭合标签", null, "warning");
    const extractedContent = extractTagContentFromEnd(content, tagName);
    if (!extractedContent) return reportFailure("未找到 <" + tagName + "> 标签内容", null, "warning");

    const target = captureTarget();
    const bookName = target.name.trim() + "-剧情指导";
    if (pendingBooks.has(bookName)) return reportFailure("此世界书已有待处理操作，请先完成或取消，勿重复点击", null, "warning");
    pendingBooks.add(bookName);
    lockedBook = bookName;
    const api = getPlotAPI() || createNativeWorldInfoAdapter(getPublicContext(), await loadNativeWorldInfoModule());
    if (!api) throw new Error("辅助 API 不可用：同一 Helper 必须具备完整的世界书读写能力");
    operation = { api, bookName, target, tagName, content: extractedContent, writeAttempted: false };

    let entries = await resolveOrCreatePlotBook(operation);
    if (operation.notice) showToast(operation.notice, "info");
    const selectedPlots = plotSnapshot(entries);
    let choice = "create";
    if (selectedPlots.length) {
      choice = await showInlineChoicePanel(anchorMsg,
        "世界书「" + operation.bookName + "」已有 " + selectedPlots.length + " 个剧情条目，请选择操作方式",
        [
          { label: "新建条目", value: "create", variant: "primary" },
          { label: "覆盖最新", value: "overwrite", variant: "secondary" },
          { label: "取消", value: "cancel", variant: "" },
        ]);
      if (choice === "cancel") return false;
    }
    assertTarget(target);
    entries = await readEntries(operation);
    assertUniquePlotUids(entries);
    let comment;
    if (choice === "overwrite") {
      const selected = selectedPlots.at(-1);
      assertOverwriteTarget(selected, entries);
      await overwritePlotEntry(operation, selected);
      comment = selected.comment;
    } else {
      assertSamePlots(selectedPlots, entries);
      const plots = getPlotEntries(entries);
      const nextNumber = plots.reduce((max, entry) => Math.max(max, entryNumber(entry)), 0) + 1;
      if (!Number.isSafeInteger(nextNumber)) throw new Error("剧情指导编号超出有效范围，请检查世界书");
      comment = plots.length ? "剧情指导" + nextNumber : "剧情指导";
      if (!await createPlotEntry(operation, entries, makePlotEntry(extractedContent, comment))) return false;
    }
    try {
      await linkWorldbookToCurrentCharacter(operation);
    } catch (error) {
      return reportFailure("已写入剧情指导，但关联未完成：" + (error.message || error) + "；请核对世界书与角色关联", error);
    }
    showToast("已写入「" + comment + "」并确认当前角色关联（辅助 API 回读）", "success");
    return true;
  } catch (error) {
    const uncertain = operation?.writeAttempted ? "；辅助 API 可能已写入，状态未确认，请检查世界书后重试" : "";
    return reportFailure("注入剧情大纲失败：" + (error.message || error) + uncertain, error);
  } finally {
    if (lockedBook !== null) pendingBooks.delete(lockedBook);
  }
}

/**
 * 只读读取当前角色「<角色>-剧情指导」世界书中全部已启用的剧情指导条目（支持多层级并存）。
 */
export async function readActivePlotGuides(ctxOverride = null) {
  const ctx = ctxOverride || getPublicContext();
  const name = typeof ctx?.name2 === "string" ? ctx.name2.trim() : "";
  if (!name) return [];
  const wantedName = name + "-剧情指导";
  let bookName = resolvedBookNames.get(wantedName) || wantedName;
  let entries = null;
  const api = getPlotAPI();
  const wiMod = await loadNativeWorldInfoModule();
  const loadFn = wiMod?.loadWorldInfo || ctx?.loadWorldInfo;
  const readBook = async (book) => {
    let found = null;
    if (api && typeof api.getLorebookEntries === "function") {
      try { found = await api.getLorebookEntries(book); } catch { found = null; }
    }
    if (!Array.isArray(found) && typeof loadFn === "function") {
      try {
        const wi = await loadFn(book);
        found = Array.isArray(wi) ? wi : (wi?.entries && typeof wi.entries === "object" ? Object.values(wi.entries) : null);
      } catch { found = null; }
    }
    return Array.isArray(found) ? found : null;
  };
  entries = await readBook(bookName);
  if (!entries) {
    // 酒馆可能把名字清理或去掉《》后保存：按清理/安全名称找到真实书名再读（只读，不创建）
    try {
      const hit = await findExistingBookName(api, wantedName, { ctx, wiMod });
      if (hit.name && hit.name !== bookName) {
        entries = await readBook(hit.name);
        if (entries) { bookName = hit.name; resolvedBookNames.set(wantedName, hit.name); }
      }
    } catch { /* ignore */ }
  }
  if (!Array.isArray(entries)) return [];
  return getPlotEntries(entries)
    .filter((entry) => entry && entry.enabled !== false && entry.disable !== true && typeof entry.content === "string" && entry.content.trim())
    .map((entry) => ({
      uid: entry.uid,
      bookName,
      comment: entry.comment,
      tagName: detectOutlineTagName(entry.content) || "plot_outline",
      content: entry.content,
    }));
}

/**
 * 供「自动更新大纲 / 立即生成大纲」调用的静默写入接口：
 * 同层级自动轮换（不弹窗、不覆盖不同层级大纲），并确保世界书关联到当前角色。
 */
export async function autoInjectOutlineToWorldInfo(content, { tagName: preferredTag = null } = {}) {
  let operation = null;
  let lockedBook = null;
  try {
    if (typeof content !== "string" || !content.trim()) return { ok: false, error: "内容为空" };
    const template = getCurrentTemplate();
    const tagName = preferredTag
      || (template && extractTagNameFromTemplate(template.content))
      || detectOutlineTagName(content)
      || "plot_outline";
    const extractedContent = extractTagContentFromEnd(content, tagName);
    if (!extractedContent) return { ok: false, error: "未找到 <" + tagName + "> 标签内容" };

    const target = captureTarget();
    const bookName = target.name.trim() + "-剧情指导";
    if (pendingBooks.has(bookName)) return { ok: false, error: "此世界书已有待处理写入" };
    pendingBooks.add(bookName);
    lockedBook = bookName;
    const api = getPlotAPI() || createNativeWorldInfoAdapter(getPublicContext(), await loadNativeWorldInfoModule());
    if (!api) return { ok: false, error: "世界书读写接口不可用" };
    operation = { api, bookName, target, tagName, content: extractedContent, writeAttempted: false };

    let entries = await resolveOrCreatePlotBook(operation);
    assertTarget(target);
    assertUniquePlotUids(entries);
    const plots = getPlotEntries(entries);
    const nextNumber = plots.reduce((max, entry) => Math.max(max, entryNumber(entry)), 0) + 1;
    const comment = plots.length ? "剧情指导" + nextNumber : "剧情指导";
    const createdOk = await createPlotEntry(operation, entries, makePlotEntry(extractedContent, comment));
    if (!createdOk) return { ok: false, error: "写入世界书条目失败" };
    await linkWorldbookToCurrentCharacter(operation);
    return { ok: true, bookName: operation.bookName, comment, tagName, content: extractedContent, notice: operation.notice || "" };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  } finally {
    if (lockedBook !== null) pendingBooks.delete(lockedBook);
  }
}
