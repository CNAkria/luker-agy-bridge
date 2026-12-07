// ============================================================================
// Luker × AGY Bridge Extension v1.0.0
// - Dual-endpoint auto-failover (LAN Wi-Fi primary + Remote Tailscale/Mesh backup)
// - Real-time Console / Unhandled Rejection / API Failure telemetry -> PC AGY
// - Safe SillyTavern / Luker RPC handlers (runtime inspect, eval, chats pull/save,
//   character & worldbook push, ST API passthrough)
// - Reserved Phase-2 Cloud Library channel health check (/api/cloud/health)
// - Mobile-first bottom/center <dialog> drawer with 1-paste pairing code setup
// ============================================================================

import {
  LUKER_MAX_SAFE_CHAT_BYTES,
  utf8ByteLength,
  normalizeBaseUrl,
  toWebSocketUrl,
  parsePairingCode,
  probeSingleEndpoint,
  selectBestEndpoint,
  safeSerialize,
} from './bridge-core.js';

const MODULE_NAME = 'luker_agy_bridge';
const EXT_VERSION = '1.0.0';
const LS_CFG_KEY = 'luker_agy_bridge_cfg_v1';
const LS_CLIENT_ID_KEY = 'luker_agy_bridge_client_id_v1';
const MAX_LOCAL_LOGS = 250;
const MAX_ACTIVITY_ITEMS = 40;

const defaultSettings = Object.freeze({
  enabled: true,
  lanUrl: '',
  remoteUrl: '',
  routeMode: 'auto', // 'auto' | 'lan' | 'remote'
  token: '',
  deviceName: 'Luker Android',
  allowEval: true,
  allowWrite: true,
  autoCaptureLogs: true,
});

let runtimeActive = false;
let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let pongWatchTimer = null;
let reconnectAttempts = 0;
let manualDisconnected = false;
let connectingFlag = false;

let connState = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'error'
let activeRouteKind = ''; // 'lan' | 'remote'
let activeHttpUrl = '';
let activeLatencyMs = 0;
let lastConnError = '';
let charlibStatus = { online: false, totalCards: null };

const logRing = [];
const activityRing = [];
const boundHostEvents = [];
const domCleanups = [];
let telemetryHooksInstalled = false;
let origConsoleError = null;
let origConsoleWarn = null;
let origWindowFetch = null;

function getCtx() {
  return globalThis.SillyTavern?.getContext?.() ?? null;
}

function getOrCreateClientId() {
  try {
    let id = localStorage.getItem(LS_CLIENT_ID_KEY);
    if (!id) {
      const rand = Math.random().toString(36).slice(2, 10);
      id = `luker_${Date.now().toString(36)}_${rand}`;
      localStorage.setItem(LS_CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    return `luker_${Date.now().toString(36)}`;
  }
}

function readLocalBackupSettings() {
  try {
    const raw = localStorage.getItem(LS_CFG_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalBackupSettings(cfg) {
  try {
    localStorage.setItem(LS_CFG_KEY, JSON.stringify(cfg));
  } catch {}
}

function getSettings() {
  const ctx = getCtx();
  const localBak = readLocalBackupSettings();
  if (!ctx?.extensionSettings) {
    return { ...defaultSettings, ...localBak };
  }
  const store = ctx.extensionSettings;
  if (!store[MODULE_NAME] || typeof store[MODULE_NAME] !== 'object') {
    store[MODULE_NAME] = { ...defaultSettings, ...localBak };
  }
  const s = store[MODULE_NAME];
  for (const [k, v] of Object.entries(defaultSettings)) {
    if (!Object.hasOwn(s, k)) {
      s[k] = Object.hasOwn(localBak, k) ? localBak[k] : v;
    }
  }
  // Hydrate empty critical fields from localStorage mirror if extensionSettings reset
  if (!s.lanUrl && localBak.lanUrl) s.lanUrl = localBak.lanUrl;
  if (!s.remoteUrl && localBak.remoteUrl) s.remoteUrl = localBak.remoteUrl;
  if (!s.token && localBak.token) s.token = localBak.token;
  return s;
}

function saveSettings() {
  const s = getSettings();
  writeLocalBackupSettings({
    enabled: Boolean(s.enabled),
    lanUrl: String(s.lanUrl || ''),
    remoteUrl: String(s.remoteUrl || ''),
    routeMode: String(s.routeMode || 'auto'),
    token: String(s.token || ''),
    deviceName: String(s.deviceName || 'Luker Android'),
    allowEval: Boolean(s.allowEval),
    allowWrite: Boolean(s.allowWrite),
    autoCaptureLogs: Boolean(s.autoCaptureLogs),
  });
  try {
    getCtx()?.saveSettingsDebounced?.();
  } catch {}
}

function pushActivity(action, detail = '', ok = true) {
  activityRing.push({
    ts: new Date().toLocaleTimeString(),
    action,
    detail: String(detail || '').slice(0, 140),
    ok,
  });
  if (activityRing.length > MAX_ACTIVITY_ITEMS) {
    activityRing.splice(0, activityRing.length - MAX_ACTIVITY_ITEMS);
  }
  refreshUiState();
}

function pushTelemetryLog(entry) {
  const item = {
    ts: new Date().toISOString(),
    level: entry.level || 'error',
    source: entry.source || 'console',
    message: String(entry.message || '').slice(0, 4000),
    stack: entry.stack ? String(entry.stack).slice(0, 4000) : '',
    meta: entry.meta,
  };
  logRing.push(item);
  if (logRing.length > MAX_LOCAL_LOGS) {
    logRing.splice(0, logRing.length - MAX_LOCAL_LOGS);
  }
  if (ws && ws.readyState === WebSocket.OPEN && getSettings().autoCaptureLogs) {
    try {
      ws.send(JSON.stringify({ type: 'log', entry: item }));
    } catch {}
  }
}

function formatArgsToMessage(args) {
  return [...args]
    .map((a) => {
      if (a instanceof Error) return `${a.name}: ${a.message}`;
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(safeSerialize(a, 3, 40, 40));
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

function installTelemetryHooks() {
  if (telemetryHooksInstalled) return;
  telemetryHooksInstalled = true;

  origConsoleError = console.error;
  origConsoleWarn = console.warn;

  console.error = function (...args) {
    try {
      if (getSettings().autoCaptureLogs) {
        const errObj = args.find((a) => a instanceof Error);
        pushTelemetryLog({
          level: 'error',
          source: 'console.error',
          message: formatArgsToMessage(args),
          stack: errObj?.stack || '',
        });
      }
    } catch {}
    return origConsoleError.apply(this, args);
  };

  console.warn = function (...args) {
    try {
      if (getSettings().autoCaptureLogs) {
        pushTelemetryLog({
          level: 'warn',
          source: 'console.warn',
          message: formatArgsToMessage(args),
        });
      }
    } catch {}
    return origConsoleWarn.apply(this, args);
  };

  const onWindowError = (ev) => {
    if (!getSettings().autoCaptureLogs) return;
    pushTelemetryLog({
      level: 'error',
      source: 'window.onerror',
      message: `${ev.message || 'Script error'} (${ev.filename || ''}:${ev.lineno || 0}:${ev.colno || 0})`,
      stack: ev.error?.stack || '',
    });
  };
  window.addEventListener('error', onWindowError);
  domCleanups.push(() => window.removeEventListener('error', onWindowError));

  const onRejection = (ev) => {
    if (!getSettings().autoCaptureLogs) return;
    const reason = ev.reason;
    pushTelemetryLog({
      level: 'error',
      source: 'unhandledrejection',
      message: reason instanceof Error ? `${reason.name}: ${reason.message}` : formatArgsToMessage([reason]),
      stack: reason?.stack || '',
    });
  };
  window.addEventListener('unhandledrejection', onRejection);
  domCleanups.push(() => window.removeEventListener('unhandledrejection', onRejection));

  // Non-intrusive fetch failure observer for local SillyTavern /api/* calls
  if (typeof window.fetch === 'function') {
    origWindowFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
      const urlStr = typeof input === 'string' ? input : (input?.url || '');
      const isLocalStApi = urlStr.startsWith('/api/') || urlStr.includes(`${location.origin}/api/`);
      try {
        const resp = await origWindowFetch(input, init);
        if (isLocalStApi && !resp.ok && getSettings().autoCaptureLogs) {
          pushTelemetryLog({
            level: 'network',
            source: 'fetch',
            message: `${(init?.method || 'GET').toUpperCase()} ${urlStr} -> HTTP ${resp.status} ${resp.statusText || ''}`,
            meta: { status: resp.status, url: urlStr },
          });
        }
        return resp;
      } catch (err) {
        if (isLocalStApi && getSettings().autoCaptureLogs) {
          pushTelemetryLog({
            level: 'network',
            source: 'fetch',
            message: `${(init?.method || 'GET').toUpperCase()} ${urlStr} -> Network error: ${err?.message || err}`,
          });
        }
        throw err;
      }
    };
  }
}

function uninstallTelemetryHooks() {
  if (!telemetryHooksInstalled) return;
  telemetryHooksInstalled = false;
  if (origConsoleError) console.error = origConsoleError;
  if (origConsoleWarn) console.warn = origConsoleWarn;
  if (origWindowFetch) window.fetch = origWindowFetch;
  origConsoleError = null;
  origConsoleWarn = null;
  origWindowFetch = null;
}

// ============================================================================
// SillyTavern / Luker Runtime Helpers & Authenticated API Calls
// ============================================================================
function getStHeaders(includeJson = true) {
  const ctx = getCtx();
  const base = typeof ctx?.getRequestHeaders === 'function' ? { ...ctx.getRequestHeaders() } : {};
  if (includeJson && !base['Content-Type'] && !base['content-type']) {
    base['Content-Type'] = 'application/json';
  }
  if (!includeJson) {
    delete base['Content-Type'];
    delete base['content-type'];
  }
  return base;
}

async function stApiCall(endpoint, method = 'POST', body = undefined) {
  const fetcher = origWindowFetch || window.fetch.bind(window);
  const upperMethod = String(method || 'POST').toUpperCase();
  const headers = getStHeaders(upperMethod !== 'GET');
  const opts = { method: upperMethod, headers };
  if (upperMethod !== 'GET' && body !== undefined) {
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const resp = await fetcher(endpoint, opts);
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`ST API ${upperMethod} ${endpoint} failed (HTTP ${resp.status}): ${text.slice(0, 300)}`);
  }
  if (!text) return { ok: true };
  try {
    return JSON.parse(text);
  } catch {
    return { ok: true, rawText: text };
  }
}

function collectLiveStateSnapshot() {
  const ctx = getCtx();
  const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
  const chid = ctx?.characterId;
  const activeChar = chid !== undefined && chid !== null && chars[chid] ? chars[chid] : null;
  const settings = getSettings();

  return {
    origin: location.origin,
    userAgent: navigator.userAgent,
    hasLukerAndroid: typeof globalThis.LukerAndroid === 'object' && globalThis.LukerAndroid !== null,
    visibilityState: document.visibilityState,
    activeCharacterId: chid ?? null,
    activeCharacterName: activeChar?.name || null,
    activeCharacterAvatar: activeChar?.avatar || null,
    activeChatId: ctx?.getCurrentChatId?.() || null,
    activeChatMessageCount: Array.isArray(ctx?.chat) ? ctx.chat.length : 0,
    totalCharacters: chars.length,
    permissions: {
      allowEval: Boolean(settings.allowEval),
      allowWrite: Boolean(settings.allowWrite),
    },
    viewport: {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
    },
  };
}

function sendStateUpdate() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: 'state', state: collectLiveStateSnapshot() }));
    } catch {}
  }
}

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// ============================================================================
// RPC Dispatch Handlers (invoked by PC Antigravity via Bridge Daemon)
// ============================================================================
async function handleRpc(method, params = {}) {
  const ctx = getCtx();
  const settings = getSettings();

  if (method === 'ping') {
    return { pong: true, ts: Date.now(), state: collectLiveStateSnapshot() };
  }

  if (method === 'get_state') {
    return collectLiveStateSnapshot();
  }

  if (method === 'get_logs') {
    const level = String(params.level || 'all').toLowerCase();
    const limit = Math.min(Math.max(Number(params.limit || 100), 1), MAX_LOCAL_LOGS);
    let list = logRing;
    if (level !== 'all') {
      list = list.filter((l) => l.level === level);
    }
    const out = list.slice(-limit);
    if (params.clear) logRing.length = 0;
    return { total: logRing.length, logs: out };
  }

  if (method === 'clear_logs') {
    logRing.length = 0;
    return { cleared: true };
  }

  if (method === 'inspect_runtime') {
    pushActivity('诊断检查', `selectors=${(params.selectors || []).length}`);
    const state = collectLiveStateSnapshot();
    const extSettings = ctx?.extensionSettings || {};
    const loadedExtensionKeys = Object.keys(extSettings).sort();
    const disabledExtensions = Array.isArray(extSettings.disabledExtensions) ? extSettings.disabledExtensions : [];
    const worldInfoSelected = Array.isArray(ctx?.worldInfo?.selected_world_info)
      ? ctx.worldInfo.selected_world_info
      : (Array.isArray(extSettings?.world_info?.selected_world_info) ? extSettings.world_info.selected_world_info : []);

    let activePreset = null;
    try {
      const pm = ctx?.getPresetManager?.('openai');
      activePreset = pm?.getSelectedPresetName?.() || null;
    } catch {}

    let customCss = '';
    try {
      const styleEl = document.getElementById('custom-style') || document.querySelector('style#custom_css');
      customCss = styleEl?.textContent || ctx?.powerUserSettings?.custom_css || '';
    } catch {}

    const selectorResults = [];
    const selectors = Array.isArray(params.selectors) ? params.selectors.slice(0, 30) : [];
    for (const sel of selectors) {
      try {
        const nodes = [...document.querySelectorAll(String(sel))];
        const samples = nodes.slice(0, 5).map((el) => {
          const rect = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            tag: el.tagName.toLowerCase(),
            id: el.id || '',
            className: typeof el.className === 'string' ? el.className.slice(0, 140) : '',
            rect: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              w: Math.round(rect.width),
              h: Math.round(rect.height),
            },
            styles: {
              display: cs.display,
              visibility: cs.visibility,
              opacity: cs.opacity,
              position: cs.position,
              zIndex: cs.zIndex,
              overflow: cs.overflow,
              color: cs.color,
              backgroundColor: cs.backgroundColor,
              fontSize: cs.fontSize,
            },
            textSnippet: (el.textContent || '').trim().slice(0, 160),
          };
        });
        selectorResults.push({ selector: sel, count: nodes.length, samples });
      } catch (err) {
        selectorResults.push({ selector: sel, error: err.message });
      }
    }

    return {
      ...state,
      activePreset,
      worldInfoSelected,
      loadedExtensionKeys,
      disabledExtensions,
      lukerAndroidMethods:
        typeof globalThis.LukerAndroid === 'object' && globalThis.LukerAndroid
          ? Object.keys(globalThis.LukerAndroid)
          : [],
      customCssLength: customCss.length,
      customCss: params.includeCustomCss ? customCss : customCss.slice(0, 400),
      recentErrorCount: logRing.filter((l) => l.level === 'error' || l.level === 'network').length,
      selectors: selectorResults,
    };
  }

  if (method === 'eval_js') {
    if (!settings.allowEval) {
      throw new Error('手机端已关闭「允许 AGY 执行诊断脚本」开关');
    }
    const code = String(params.code || '').trim();
    if (!code) throw new Error('eval code is empty');
    pushActivity('执行诊断脚本', code.slice(0, 70));

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    let fn;
    const hasReturnOrBlock = /\breturn\b|;|\n/.test(code);
    try {
      fn = hasReturnOrBlock
        ? new AsyncFunction('ctx', 'SillyTavern', code)
        : new AsyncFunction('ctx', 'SillyTavern', `return (${code});`);
    } catch {
      fn = new AsyncFunction('ctx', 'SillyTavern', code);
    }
    const rawResult = await fn(ctx, globalThis.SillyTavern);
    return { value: safeSerialize(rawResult) };
  }

  if (method === 'st_api') {
    const endpoint = String(params.endpoint || '');
    if (!endpoint.startsWith('/api/')) throw new Error('endpoint must start with /api/');
    const httpMethod = String(params.method || 'POST').toUpperCase();
    const isReadOnlyEndpoint = /\/(get|all|chats|list|status|info|search|export)$/i.test(endpoint) || httpMethod === 'GET';
    if (!isReadOnlyEndpoint && !settings.allowWrite) {
      throw new Error('手机端已关闭「允许 AGY 写入手机数据」开关');
    }
    pushActivity('调用 ST API', `${httpMethod} ${endpoint}`);
    return await stApiCall(endpoint, httpMethod, params.body);
  }

  if (method === 'list_characters') {
    let chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
    if (chars.length === 0) {
      try {
        const fetched = await stApiCall('/api/characters/all', 'POST', {});
        if (Array.isArray(fetched)) chars = fetched;
      } catch {}
    }
    const q = String(params.search || '').trim().toLowerCase();
    const mapped = chars
      .filter((c) => c && c.avatar)
      .map((c, idx) => ({
        index: idx,
        avatar: c.avatar,
        name: c.name || c.avatar.replace(/\.(png|charx)$/i, ''),
        chat: c.chat || '',
        dateAdded: c.date_added || null,
        dateLastChat: c.date_last_chat || null,
        tags: Array.isArray(c.tags) ? c.tags : (Array.isArray(c.data?.tags) ? c.data.tags : []),
        creator: c.data?.creator || c.creator || '',
        characterVersion: c.data?.character_version || '',
      }))
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.avatar.toLowerCase().includes(q));

    pushActivity('读取角色列表', `共 ${mapped.length} 张`);
    return { total: mapped.length, characters: mapped };
  }

  if (method === 'get_character') {
    const avatar = String(params.avatar || '').trim();
    if (!avatar) throw new Error('avatar is required');
    const localChar = (ctx?.characters || []).find((c) => c?.avatar === avatar) || null;
    try {
      const full = await stApiCall('/api/characters/get', 'POST', { avatar_url: avatar });
      if (full && typeof full === 'object') {
        return {
          avatar,
          name: full.name || localChar?.name || avatar.replace(/\.(png|charx)$/i, ''),
          first_mes: full.first_mes || full.data?.first_mes || '',
          data: {
            name: full.data?.name || full.name || '',
            first_mes: full.data?.first_mes || full.first_mes || '',
            alternate_greetings: Array.isArray(full.data?.alternate_greetings) ? full.data.alternate_greetings : [],
            character_version: full.data?.character_version || '',
            extensions: full.data?.extensions || {},
          },
        };
      }
    } catch {}
    if (localChar) {
      return {
        avatar,
        name: localChar.name || avatar.replace(/\.(png|charx)$/i, ''),
        first_mes: localChar.first_mes || localChar.data?.first_mes || '',
        data: {
          name: localChar.data?.name || localChar.name || '',
          first_mes: localChar.data?.first_mes || localChar.first_mes || '',
          alternate_greetings: Array.isArray(localChar.data?.alternate_greetings) ? localChar.data.alternate_greetings : [],
          character_version: localChar.data?.character_version || '',
          extensions: localChar.data?.extensions || {},
        },
      };
    }
    throw new Error(`Character not found on phone Luker: ${avatar}`);
  }

  if (method === 'list_chats') {
    const avatar = String(params.avatar || '').trim();
    if (!avatar) throw new Error('avatar is required');
    let rawArr = [];
    try {
      const r = await stApiCall('/api/characters/chats', 'POST', { avatar_url: avatar });
      rawArr = Array.isArray(r) ? r : Object.values(r || {});
    } catch {
      rawArr = [];
    }
    if (rawArr.length === 0) {
      try {
        const rSimple = await stApiCall('/api/characters/chats', 'POST', { avatar_url: avatar, simple: true });
        rawArr = Array.isArray(rSimple) ? rSimple : Object.values(rSimple || {});
      } catch {}
    }
    const chats = rawArr
      .map((c) => {
        const fileName = String(c?.file_name || c?.file_id || '');
        const fileId = fileName.replace(/\.jsonl$/i, '');
        return {
          fileId,
          fileName: fileName || `${fileId}.jsonl`,
          messageCount: c?.chat_items ?? c?.mes_count ?? null,
          fileSize: c?.file_size ?? null,
          lastMes: c?.last_mes ?? null,
          preview: typeof c?.mes === 'string' ? c.mes.slice(0, 140) : '',
        };
      })
      .filter((c) => c.fileId);

    pushActivity('列出聊天清单', `${avatar} (${chats.length})`);
    return { avatar, total: chats.length, chats };
  }

  if (method === 'get_chat') {
    const avatar = String(params.avatar || '').trim();
    const fileId = String(params.file_name || '').replace(/\.jsonl$/i, '').trim();
    if (!avatar || !fileId) throw new Error('avatar and file_name are required');
    const localChar = (ctx?.characters || []).find((c) => c?.avatar === avatar);
    const chName = params.ch_name || localChar?.name || avatar.replace(/\.(png|charx)$/i, '');

    pushActivity('拉取聊天记录', `${chName} / ${fileId}`);
    const msgs = await stApiCall('/api/chats/get', 'POST', {
      ch_name: chName,
      file_name: fileId,
      avatar_url: avatar,
    });
    if (!Array.isArray(msgs)) {
      throw new Error(`Unexpected /api/chats/get response for ${fileId}`);
    }
    return { avatar, ch_name: chName, file_id: fileId, messages: msgs };
  }

  if (method === 'save_chat') {
    if (!settings.allowWrite) {
      throw new Error('手机端已关闭「允许 AGY 写入手机数据」开关');
    }
    const avatar = String(params.avatar || '').trim();
    const fileId = String(params.file_name || '').replace(/\.jsonl$/i, '').trim();
    const chat = params.chat;
    if (!avatar || !fileId || !Array.isArray(chat)) {
      throw new Error('avatar, file_name, and chat array are required');
    }
    if (utf8ByteLength(fileId) > LUKER_MAX_SAFE_CHAT_BYTES) {
      throw new Error(`Chat filename exceeds Luker safe UTF-8 byte budget (${utf8ByteLength(fileId)} > ${LUKER_MAX_SAFE_CHAT_BYTES})`);
    }
    const localChar = (ctx?.characters || []).find((c) => c?.avatar === avatar);
    const chName = params.ch_name || localChar?.name || avatar.replace(/\.(png|charx)$/i, '');

    pushActivity('写入聊天记录', `${chName} / ${fileId} (${Math.max(0, chat.length - 1)}楼)`);
    await stApiCall('/api/chats/save', 'POST', {
      ch_name: chName,
      file_name: fileId,
      chat,
      avatar_url: avatar,
      force: params.force !== false,
    });
    return { ok: true, avatar, ch_name: chName, file_id: fileId, totalRows: chat.length };
  }

  if (method === 'import_character') {
    if (!settings.allowWrite) {
      throw new Error('手机端已关闭「允许 AGY 写入手机数据」开关');
    }
    const fileName = String(params.fileName || 'card.png');
    const dataBase64 = String(params.dataBase64 || '');
    if (!dataBase64) throw new Error('dataBase64 is required');

    const bytes = base64ToUint8Array(dataBase64);
    const ext = fileName.toLowerCase().endsWith('.charx') ? 'charx' : 'png';
    const mime = ext === 'charx' ? 'application/zip' : 'image/png';
    const fd = new FormData();
    fd.append('avatar', new Blob([bytes], { type: mime }), fileName);
    fd.append('file_type', ext);

    pushActivity('导入角色卡', fileName);
    const fetcher = origWindowFetch || window.fetch.bind(window);
    const resp = await fetcher('/api/characters/import', {
      method: 'POST',
      headers: getStHeaders(false),
      body: fd,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`/api/characters/import failed (HTTP ${resp.status}): ${text.slice(0, 300)}`);
    }
    try {
      await ctx?.getCharacters?.();
    } catch {}
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return { ok: true, fileName, response: parsed ?? text };
  }

  if (method === 'save_worldbook') {
    if (!settings.allowWrite) {
      throw new Error('手机端已关闭「允许 AGY 写入手机数据」开关');
    }
    const name = String(params.name || '').trim();
    if (!name || !params.data) throw new Error('worldbook name and data are required');
    pushActivity('写入世界书', name);
    await stApiCall('/api/worldinfo/edit', 'POST', { name, data: params.data });
    return { ok: true, name };
  }

  if (method === 'cloud_health') {
    if (!activeHttpUrl || !settings.token) {
      return { ok: false, error: 'Bridge not connected' };
    }
    const fetcher = origWindowFetch || window.fetch.bind(window);
    const resp = await fetcher(`${activeHttpUrl}/api/cloud/health`, {
      headers: { 'X-Bridge-Token': settings.token },
    });
    const data = await resp.json().catch(() => ({ ok: false }));
    return { ok: resp.ok, status: resp.status, data };
  }

  throw new Error(`Unsupported RPC method: ${method}`);
}

// ============================================================================
// WebSocket Transport with Dual-Endpoint Auto-Failover & Mobile Recovery
// ============================================================================
function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (pongWatchTimer) {
    clearTimeout(pongWatchTimer);
    pongWatchTimer = null;
  }
}

function disconnectSocket(isManual = false) {
  manualDisconnected = isManual;
  clearTimers();
  connectingFlag = false;
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close(1000, isManual ? 'User disabled' : 'Reconnect');
    } catch {}
    ws = null;
  }
  connState = 'disconnected';
  activeRouteKind = '';
  activeHttpUrl = '';
  refreshUiState();
}

function scheduleReconnect(immediate = false) {
  if (!runtimeActive || manualDisconnected || !getSettings().enabled) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const delay = immediate
    ? 400
    : Math.min(15000, Math.round(1500 * Math.pow(1.6, Math.min(reconnectAttempts, 6))));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, delay);
}

function startHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      if (pongWatchTimer) clearTimeout(pongWatchTimer);
      pongWatchTimer = setTimeout(() => {
        // Half-open mobile socket detected after background/network switch
        if (ws) {
          try { ws.close(); } catch {}
        }
      }, 12000);
    } catch {}
  }, 20000);
}

async function connectBridge() {
  if (!runtimeActive || connectingFlag) return;
  const settings = getSettings();
  if (!settings.enabled) {
    disconnectSocket(true);
    return;
  }
  if (!settings.token || (!settings.lanUrl && !settings.remoteUrl)) {
    connState = 'disconnected';
    lastConnError = '请先粘贴配对码或填写电脑地址与 Token';
    refreshUiState();
    return;
  }

  manualDisconnected = false;
  connectingFlag = true;
  connState = 'connecting';
  lastConnError = '';
  refreshUiState();

  const fetcher = origWindowFetch || window.fetch.bind(window);
  const picked = await selectBestEndpoint(settings, fetcher);
  if (!runtimeActive || manualDisconnected) {
    connectingFlag = false;
    return;
  }

  if (!picked.ok) {
    connectingFlag = false;
    reconnectAttempts++;
    connState = 'error';
    lastConnError = picked.error || '无法连接电脑桥接服务';
    refreshUiState();
    scheduleReconnect(false);
    return;
  }

  const clientId = getOrCreateClientId();
  const wsUrl = toWebSocketUrl(picked.url, {
    token: settings.token,
    clientId,
    device: settings.deviceName || 'Luker Android',
    route: picked.routeKind,
  });

  try {
    if (ws) {
      try { ws.close(); } catch {}
    }
    const sock = new WebSocket(wsUrl);
    ws = sock;

    sock.onopen = () => {
      connectingFlag = false;
      reconnectAttempts = 0;
      connState = 'connected';
      activeRouteKind = picked.routeKind;
      activeHttpUrl = picked.url;
      activeLatencyMs = picked.latencyMs || 0;
      lastConnError = '';

      sock.send(
        JSON.stringify({
          type: 'hello',
          clientId,
          deviceName: settings.deviceName || 'Luker Android',
          routeKind: picked.routeKind,
          extensionVersion: EXT_VERSION,
          state: collectLiveStateSnapshot(),
        })
      );

      // Flush recent error logs captured before socket came online
      if (settings.autoCaptureLogs && logRing.length > 0) {
        try {
          sock.send(JSON.stringify({ type: 'logs', entries: logRing.slice(-50) }));
        } catch {}
      }

      startHeartbeat();
      pushActivity('连接电脑 AGY', `${picked.routeKind.toUpperCase()} · ${picked.url}`);
      refreshUiState();
    };

    sock.onmessage = async (ev) => {
      if (pongWatchTimer) {
        clearTimeout(pongWatchTimer);
        pongWatchTimer = null;
      }
      let msg;
      try {
        msg = JSON.parse(String(ev.data || ''));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'pong') return;

      if (msg.type === 'welcome') {
        charlibStatus = msg.charlib || { online: false };
        refreshUiState();
        return;
      }

      if (msg.type === 'rpc_req' && msg.id && msg.method) {
        try {
          const result = await handleRpc(msg.method, msg.params || {});
          if (sock.readyState === WebSocket.OPEN) {
            sock.send(JSON.stringify({ type: 'rpc_res', id: msg.id, ok: true, result }));
          }
        } catch (err) {
          pushActivity(`RPC 拒绝/失败: ${msg.method}`, err?.message || String(err), false);
          if (sock.readyState === WebSocket.OPEN) {
            sock.send(
              JSON.stringify({
                type: 'rpc_res',
                id: msg.id,
                ok: false,
                error: err?.message || String(err),
              })
            );
          }
        }
      }
    };

    sock.onerror = () => {
      lastConnError = 'WebSocket 通道中断或 Token 校验未通过';
    };

    sock.onclose = (ev) => {
      if (ws === sock) ws = null;
      connectingFlag = false;
      clearTimers();
      if (ev.code === 4001) {
        connState = 'error';
        lastConnError = 'Token 已轮换，请重新粘贴电脑端最新配对码';
        pushActivity('Token 已失效', lastConnError, false);
        refreshUiState();
        return;
      }
      if (!manualDisconnected) {
        reconnectAttempts++;
        connState = 'error';
        if (!lastConnError) lastConnError = `连接已断开 (code ${ev.code})`;
        refreshUiState();
        scheduleReconnect(false);
      }
    };
  } catch (err) {
    connectingFlag = false;
    reconnectAttempts++;
    connState = 'error';
    lastConnError = err?.message || String(err);
    refreshUiState();
    scheduleReconnect(false);
  }
}

// ============================================================================
// Mobile-First UI (Settings Drawer Entry + Top-Layer <dialog> Control Sheet)
// ============================================================================
function getStatusBadgeInfo() {
  if (connState === 'connected') {
    const label = activeRouteKind === 'remote' ? '已连接 · 远程组网' : '已连接 · 局域网';
    return { cls: 'lab-pill-ok', text: `${label}${activeLatencyMs ? ` (${activeLatencyMs}ms)` : ''}` };
  }
  if (connState === 'connecting') {
    return { cls: 'lab-pill-warn', text: '正在探测并连接…' };
  }
  if (connState === 'error') {
    return { cls: 'lab-pill-err', text: '断线重连中' };
  }
  return { cls: 'lab-pill-idle', text: '未连接' };
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function refreshUiState() {
  const badge = getStatusBadgeInfo();

  const inlinePill = document.getElementById('lab-inline-pill');
  if (inlinePill) {
    inlinePill.className = `lab-pill ${badge.cls}`;
    inlinePill.textContent = badge.text;
  }
  const inlineHint = document.getElementById('lab-inline-hint');
  if (inlineHint) {
    inlineHint.textContent =
      connState === 'connected'
        ? `当前通道：${activeHttpUrl}`
        : (lastConnError || '打开设置抽屉粘贴电脑端配对码即可自动连接');
  }

  const dlgPill = document.getElementById('lab-dlg-pill');
  if (dlgPill) {
    dlgPill.className = `lab-pill ${badge.cls}`;
    dlgPill.textContent = badge.text;
  }

  const errBox = document.getElementById('lab-dlg-err');
  if (errBox) {
    errBox.textContent = lastConnError || '';
    errBox.style.display = lastConnError ? 'block' : 'none';
  }

  const cloudInfo = document.getElementById('lab-cloud-status');
  if (cloudInfo) {
    cloudInfo.textContent =
      connState === 'connected'
        ? (charlibStatus?.online
            ? `已就绪 · 电脑端 st-character-library 总库在线（二期手机端浏览抽屉将复用此通道）`
            : `桥接在线 · 电脑端 st-character-library 暂未启动`)
        : '连接电脑桥接后自动检测二期云端总库状态';
  }

  const actList = document.getElementById('lab-activity-list');
  if (actList) {
    if (activityRing.length === 0) {
      actList.innerHTML = '<div class="lab-empty">暂无远控操作记录</div>';
    } else {
      actList.innerHTML = [...activityRing]
        .reverse()
        .slice(0, 20)
        .map(
          (a) => `
            <div class="lab-act-row ${a.ok ? '' : 'lab-act-fail'}">
              <span class="lab-act-ts">${escapeHtml(a.ts)}</span>
              <span class="lab-act-name">${escapeHtml(a.action)}</span>
              <span class="lab-act-detail">${escapeHtml(a.detail)}</span>
            </div>`
        )
        .join('');
    }
  }
}

function openBridgeDrawer() {
  document.getElementById('lab-bridge-dialog')?.remove();
  const s = getSettings();

  const dlg = document.createElement('dialog');
  dlg.id = 'lab-bridge-dialog';
  dlg.className = 'lab-dialog';
  dlg.innerHTML = `
    <div class="lab-sheet">
      <div class="lab-header">
        <div class="lab-title-row">
          <span class="lab-title">Luker × AGY 桥接中心</span>
          <span id="lab-dlg-pill" class="lab-pill lab-pill-idle">未连接</span>
        </div>
        <button id="lab-close-btn" type="button" class="lab-icon-btn" aria-label="关闭">✕</button>
      </div>

      <div class="lab-body">
        <div id="lab-dlg-err" class="lab-alert" style="display:none;"></div>

        <section class="lab-card">
          <div class="lab-card-title">一键配对（推荐）</div>
          <div class="lab-desc">复制电脑 AGY 输出的 <code>luker-bridge://...</code> 配对码粘贴到下方，自动填入局域网地址与 Token 并连接。</div>
          <div class="lab-row">
            <input id="lab-pair-input" type="text" class="lab-input" placeholder="粘贴 luker-bridge://... 配对码" autocomplete="off" />
            <button id="lab-pair-apply" type="button" class="lab-btn lab-btn-primary">解析并连接</button>
          </div>
        </section>

        <section class="lab-card">
          <div class="lab-card-title">双地址路由配置（局域网优先 · 预留远程组网）</div>
          <label class="lab-field">
            <span>局域网主地址（家里 Wi-Fi）</span>
            <input id="lab-lan-url" type="url" class="lab-input" placeholder="例如 http://192.168.10.20:17910" value="${escapeHtml(s.lanUrl)}" />
          </label>
          <label class="lab-field">
            <span>远程组网备地址（可选，后续填 Tailscale / ZeroTier 地址）</span>
            <input id="lab-remote-url" type="url" class="lab-input" placeholder="例如 http://100.x.x.x:17910（留空则仅用局域网）" value="${escapeHtml(s.remoteUrl)}" />
          </label>
          <div class="lab-grid-2">
            <label class="lab-field">
              <span>路由切换模式</span>
              <select id="lab-route-mode" class="lab-input">
                <option value="auto" ${s.routeMode === 'auto' ? 'selected' : ''}>自动切换（局域网优先）</option>
                <option value="lan" ${s.routeMode === 'lan' ? 'selected' : ''}>仅局域网</option>
                <option value="remote" ${s.routeMode === 'remote' ? 'selected' : ''}>仅远程组网</option>
              </select>
            </label>
            <label class="lab-field">
              <span>本机设备名</span>
              <input id="lab-device-name" type="text" class="lab-input" value="${escapeHtml(s.deviceName)}" />
            </label>
          </div>
          <label class="lab-field">
            <span>鉴权 Token</span>
            <input id="lab-token" type="password" class="lab-input" placeholder="电脑端桥接密钥" value="${escapeHtml(s.token)}" />
          </label>
          <div class="lab-btn-bar">
            <button id="lab-save-connect" type="button" class="lab-btn lab-btn-primary">保存并重连</button>
            <button id="lab-test-routes" type="button" class="lab-btn">测通双线路</button>
            <button id="lab-disconnect-btn" type="button" class="lab-btn lab-btn-danger">断开</button>
          </div>
          <div id="lab-probe-out" class="lab-probe-out" style="display:none;"></div>
        </section>

        <section class="lab-card">
          <div class="lab-card-title">本机权限总闸</div>
          <label class="lab-switch">
            <input id="lab-sw-enabled" type="checkbox" ${s.enabled ? 'checked' : ''} />
            <span>启用自动桥接（打开 Luker 自动连向电脑 AGY）</span>
          </label>
          <label class="lab-switch">
            <input id="lab-sw-eval" type="checkbox" ${s.allowEval ? 'checked' : ''} />
            <span>允许 AGY 执行实时诊断脚本（查 DOM / CSS / 报错根因）</span>
          </label>
          <label class="lab-switch">
            <input id="lab-sw-write" type="checkbox" ${s.allowWrite ? 'checked' : ''} />
            <span>允许 AGY 写入手机数据（迁移后的聊天记录 / 角色卡 / 世界书）</span>
          </label>
          <label class="lab-switch">
            <input id="lab-sw-logs" type="checkbox" ${s.autoCaptureLogs ? 'checked' : ''} />
            <span>自动捕获并上报控制台报错与接口失败日志</span>
          </label>
        </section>

        <section class="lab-card lab-cloud-card">
          <div class="lab-card-title">私有云端总库通道（二期预留）</div>
          <div id="lab-cloud-status" class="lab-desc">检测中…</div>
        </section>

        <section class="lab-card">
          <div class="lab-card-title">最近操作审计（手机端可见）</div>
          <div id="lab-activity-list" class="lab-activity-list"></div>
        </section>
      </div>
    </div>
  `;

  document.body.appendChild(dlg);
  if (typeof dlg.showModal === 'function') {
    dlg.showModal();
  } else {
    dlg.setAttribute('open', 'open');
  }

  const close = () => {
    try { dlg.close(); } catch {}
    dlg.remove();
  };

  dlg.querySelector('#lab-close-btn')?.addEventListener('click', close);
  dlg.addEventListener('click', (ev) => {
    if (ev.target === dlg) close();
  });

  dlg.querySelector('#lab-pair-apply')?.addEventListener('click', () => {
    const raw = dlg.querySelector('#lab-pair-input')?.value || '';
    try {
      const parsed = parsePairingCode(raw);
      const cur = getSettings();
      cur.lanUrl = parsed.lanUrl;
      if (parsed.remoteUrl) cur.remoteUrl = parsed.remoteUrl;
      cur.token = parsed.token;
      cur.enabled = true;
      saveSettings();

      dlg.querySelector('#lab-lan-url').value = cur.lanUrl;
      dlg.querySelector('#lab-remote-url').value = cur.remoteUrl;
      dlg.querySelector('#lab-token').value = cur.token;
      dlg.querySelector('#lab-sw-enabled').checked = true;
      dlg.querySelector('#lab-pair-input').value = '';
      lastConnError = '';
      disconnectSocket(false);
      connectBridge();
    } catch (err) {
      lastConnError = err.message || String(err);
      refreshUiState();
    }
  });

  const readFormIntoSettings = () => {
    const cur = getSettings();
    cur.lanUrl = normalizeBaseUrl(dlg.querySelector('#lab-lan-url')?.value || '');
    cur.remoteUrl = normalizeBaseUrl(dlg.querySelector('#lab-remote-url')?.value || '');
    cur.routeMode = dlg.querySelector('#lab-route-mode')?.value || 'auto';
    cur.deviceName = (dlg.querySelector('#lab-device-name')?.value || 'Luker Android').trim();
    cur.token = (dlg.querySelector('#lab-token')?.value || '').trim();
    cur.enabled = Boolean(dlg.querySelector('#lab-sw-enabled')?.checked);
    cur.allowEval = Boolean(dlg.querySelector('#lab-sw-eval')?.checked);
    cur.allowWrite = Boolean(dlg.querySelector('#lab-sw-write')?.checked);
    cur.autoCaptureLogs = Boolean(dlg.querySelector('#lab-sw-logs')?.checked);
    saveSettings();
    sendStateUpdate();
    return cur;
  };

  dlg.querySelector('#lab-save-connect')?.addEventListener('click', () => {
    const cur = readFormIntoSettings();
    disconnectSocket(!cur.enabled);
    if (cur.enabled) connectBridge();
  });

  dlg.querySelector('#lab-disconnect-btn')?.addEventListener('click', () => {
    disconnectSocket(true);
    pushActivity('手动断开连接', '');
  });

  dlg.querySelector('#lab-test-routes')?.addEventListener('click', async () => {
    const cur = readFormIntoSettings();
    const outEl = dlg.querySelector('#lab-probe-out');
    outEl.style.display = 'block';
    outEl.textContent = '正在分别测试局域网与远程地址…';
    const fetcher = origWindowFetch || window.fetch.bind(window);
    const lines = [];
    if (cur.lanUrl) {
      const r = await probeSingleEndpoint(cur.lanUrl, 2500, fetcher);
      lines.push(`局域网 (${cur.lanUrl}): ${r.ok ? `通 (${r.latencyMs}ms)` : `不通 · ${r.error}`}`);
    } else {
      lines.push('局域网: 未填写');
    }
    if (cur.remoteUrl) {
      const r = await probeSingleEndpoint(cur.remoteUrl, 3800, fetcher);
      lines.push(`远程组网 (${cur.remoteUrl}): ${r.ok ? `通 (${r.latencyMs}ms)` : `不通 · ${r.error}`}`);
    } else {
      lines.push('远程组网: 未填写（二期或出门用 Tailscale 时再填）');
    }
    outEl.textContent = lines.join('\n');
  });

  for (const id of ['#lab-sw-enabled', '#lab-sw-eval', '#lab-sw-write', '#lab-sw-logs']) {
    dlg.querySelector(id)?.addEventListener('change', () => {
      const cur = readFormIntoSettings();
      if (id === '#lab-sw-enabled') {
        if (cur.enabled) connectBridge();
        else disconnectSocket(true);
      }
    });
  }

  refreshUiState();
}

function mountSettingsEntry() {
  if (document.getElementById('lab-ext-settings-root')) {
    refreshUiState();
    return;
  }
  const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!host) return;

  const wrap = document.createElement('div');
  wrap.id = 'lab-ext-settings-root';
  wrap.innerHTML = `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>Luker × AGY 远控桥接</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <div class="lab-inline-row">
          <span id="lab-inline-pill" class="lab-pill lab-pill-idle">未连接</span>
          <button id="lab-open-drawer-btn" type="button" class="menu_button">打开桥接设置与日志</button>
        </div>
        <div id="lab-inline-hint" class="lab-inline-hint">正在初始化…</div>
      </div>
    </div>
  `;
  host.appendChild(wrap);

  const btn = wrap.querySelector('#lab-open-drawer-btn');
  if (btn) {
    const fn = () => openBridgeDrawer();
    btn.addEventListener('click', fn);
    domCleanups.push(() => btn.removeEventListener('click', fn));
  }
  refreshUiState();
}

function registerSlashCommand() {
  const ctx = getCtx();
  const Parser = ctx?.SlashCommandParser;
  const Cmd = ctx?.SlashCommand;
  if (!Parser?.addCommandObject || !Cmd?.fromProps) return;
  if (Parser.commands?.['agy-bridge']) return;
  try {
    Parser.addCommandObject(
      Cmd.fromProps({
        name: 'agy-bridge',
        aliases: ['ab'],
        callback: (_named, unnamed) => {
          const arg = String(unnamed || '').trim().toLowerCase();
          if (arg === 'reconnect') {
            disconnectSocket(false);
            connectBridge();
          } else if (arg === 'disconnect') {
            disconnectSocket(true);
          } else {
            openBridgeDrawer();
          }
          return '';
        },
        helpString: '打开或控制 Luker × AGY 桥接中心（/ab | /ab reconnect | /ab disconnect）',
      })
    );
  } catch {}
}

function bindHostAndLifecycleEvents() {
  const ctx = getCtx();
  if (ctx?.eventSource && ctx?.event_types) {
    const add = (evName, fn) => {
      if (!evName) return;
      ctx.eventSource.on(evName, fn);
      boundHostEvents.push([evName, fn]);
    };
    add(ctx.event_types.CHAT_CHANGED, () => sendStateUpdate());
    add(ctx.event_types.APP_READY, () => {
      mountSettingsEntry();
      sendStateUpdate();
    });
  }

  const onRecover = () => {
    if (!runtimeActive || manualDisconnected || !getSettings().enabled) return;
    if (document.visibilityState === 'visible') {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reconnectAttempts = 0;
        scheduleReconnect(true);
      } else {
        sendStateUpdate();
      }
    }
  };
  document.addEventListener('visibilitychange', onRecover);
  window.addEventListener('focus', onRecover);
  window.addEventListener('online', onRecover);
  window.addEventListener('pageshow', onRecover);
  domCleanups.push(() => {
    document.removeEventListener('visibilitychange', onRecover);
    window.removeEventListener('focus', onRecover);
    window.removeEventListener('online', onRecover);
    window.removeEventListener('pageshow', onRecover);
  });
}

function activateRuntime() {
  if (runtimeActive) {
    mountSettingsEntry();
    return;
  }
  const ctx = getCtx();
  if (!ctx) return;

  runtimeActive = true;
  getSettings();
  installTelemetryHooks();
  bindHostAndLifecycleEvents();
  mountSettingsEntry();
  registerSlashCommand();

  globalThis.__LukerAgyBridge = {
    version: EXT_VERSION,
    openDrawer: openBridgeDrawer,
    reconnect: () => {
      disconnectSocket(false);
      connectBridge();
    },
    disconnect: () => disconnectSocket(true),
    getStatus: () => ({
      connState,
      activeRouteKind,
      activeHttpUrl,
      activeLatencyMs,
      lastConnError,
      charlibStatus,
    }),
  };

  if (getSettings().enabled) {
    connectBridge();
  }
}

function teardownRuntime() {
  runtimeActive = false;
  disconnectSocket(true);
  uninstallTelemetryHooks();

  const ctx = getCtx();
  if (ctx?.eventSource) {
    for (const [evName, fn] of boundHostEvents) {
      try { ctx.eventSource.removeListener(evName, fn); } catch {}
    }
  }
  boundHostEvents.length = 0;

  for (const fn of domCleanups) {
    try { fn(); } catch {}
  }
  domCleanups.length = 0;

  document.getElementById('lab-bridge-dialog')?.remove();
  document.getElementById('lab-ext-settings-root')?.remove();
  delete globalThis.__LukerAgyBridge;
}

export function onInstall() {
  getSettings();
  saveSettings();
}

export function onActivate() {
  activateRuntime();
}

export function onEnable() {
  activateRuntime();
}

export function onDisable() {
  teardownRuntime();
}

export function onClean() {
  teardownRuntime();
}

export function onDelete() {
  teardownRuntime();
}

// Guarded auto-boot fallback for SillyTavern builds that do not invoke manifest hooks
if (typeof window !== 'undefined') {
  const tryBootFallback = () => {
    if (!runtimeActive && getCtx()) {
      activateRuntime();
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(tryBootFallback, 500), { once: true });
  } else {
    setTimeout(tryBootFallback, 500);
  }
}
