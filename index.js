// ============================================================================
// Luker × AGY Bridge Extension v1.1.0
// - Dual-endpoint auto-failover (LAN Wi-Fi primary + Remote Tailscale/Mesh backup)
// - One-click Sigea latest package pull (binary HTTP stream + auto import)
// - One-click PC Sigea rebuild & pull + Phone -> PC st_capsule_v1 pack & upload
// - Real-time Console / Unhandled Rejection / API Failure telemetry -> PC AGY
// - Safe SillyTavern / Luker RPC handlers (runtime inspect, eval, chats pull/save,
//   character & worldbook push, Sigea fast pull, capsule upload, ST API passthrough)
// - Reserved Phase-2 Cloud Library channel health check (/api/cloud/health)
// - Mobile-first bottom/center <dialog> drawer with 1-paste pairing code setup
// ============================================================================

import {
  LUKER_MAX_SAFE_CHAT_BYTES,
  utf8ByteLength,
  formatBytes,
  formatShortDateTime,
  extractLeadingPrefix,
  findInstalledSigeaCards,
  uint8ArrayToBase64,
  normalizeBaseUrl,
  toWebSocketUrl,
  parsePairingCode,
  probeSingleEndpoint,
  selectBestEndpoint,
  safeSerialize,
} from './bridge-core.js';

const MODULE_NAME = 'luker_agy_bridge';
const EXT_VERSION = '1.2.0';
const LS_CFG_KEY = 'luker_agy_bridge_cfg_v1';
const LS_CLIENT_ID_KEY = 'luker_agy_bridge_client_id_v1';
const LS_PSYNC_REBUILD_KEY = 'luker_agy_psync_rebuild_v1';
const LS_PSYNC_SKIP_KEY = 'luker_agy_psync_skip_preview_v1';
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

let sigeaStatus = null;
let sigeaStatusError = '';
let sigeaBusy = false;
let sigeaBusyKind = ''; // '' | 'pull' | 'build-pull' | 'upload'
let pendingDuplicateConfirmPrefix = '';
let pendingDuplicateConfirmTimer = null;
let uploadIncludeChats = true;
let uploadSelectedAvatar = '';
let sigeaProgress = {
  visible: false,
  pct: 0,
  text: '',
  tone: 'info', // 'info' | 'ok' | 'warn' | 'err'
  importedAvatar: '',
  importedName: '',
  importedChid: -1,
};

function readBoolPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch {}
  return fallback;
}

function writeBoolPref(key, val) {
  try {
    localStorage.setItem(key, val ? '1' : '0');
  } catch {}
}

let phoneSyncJob = null;
let phoneSyncPreview = null;
let phoneSyncPreviewing = false;
let phoneSyncStarting = false;
let phoneSyncRebuildIfChanged = readBoolPref(LS_PSYNC_REBUILD_KEY, true);
let phoneSyncSkipPreview = readBoolPref(LS_PSYNC_SKIP_KEY, false);
let phoneSyncPollTimer = null;
let lastNotifiedPsyncJobId = '';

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
// Sigea Bidirectional Sync Engine (Pull Latest / PC Rebuild+Pull / Capsule Upload)
// ============================================================================
function setSigeaProgress(patch = {}) {
  sigeaProgress = {
    ...sigeaProgress,
    ...patch,
  };
  refreshUiState();
}

function clearDuplicateConfirm() {
  pendingDuplicateConfirmPrefix = '';
  if (pendingDuplicateConfirmTimer) {
    clearTimeout(pendingDuplicateConfirmTimer);
    pendingDuplicateConfirmTimer = null;
  }
}

async function ensureBridgeHttpReady() {
  const settings = getSettings();
  if (!settings.token) {
    throw new Error('未配置桥接 Token，请先粘贴配对码');
  }
  if (activeHttpUrl) {
    return { baseUrl: activeHttpUrl, token: settings.token };
  }
  if (!settings.lanUrl && !settings.remoteUrl) {
    throw new Error('未配置电脑端桥接地址，请先粘贴配对码');
  }
  const fetcher = origWindowFetch || window.fetch.bind(window);
  const picked = await selectBestEndpoint(settings, fetcher);
  if (!picked.ok) {
    throw new Error(picked.error || '无法连接到电脑桥接服务');
  }
  activeHttpUrl = picked.url;
  activeRouteKind = picked.routeKind;
  return { baseUrl: activeHttpUrl, token: settings.token };
}

async function fetchSigeaStatus({ silent = true } = {}) {
  try {
    const { baseUrl, token } = await ensureBridgeHttpReady();
    const fetcher = origWindowFetch || window.fetch.bind(window);
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
    try {
      const resp = await fetcher(`${baseUrl}/api/sigea/status`, {
        method: 'GET',
        headers: { 'X-Bridge-Token': token },
        cache: 'no-store',
        signal: ctrl?.signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.ok === false) {
        const msg = resp.status === 404
          ? '电脑端桥接守护进程版本较旧（需重启至 v1.1.0+）'
          : (data.error || `HTTP ${resp.status}`);
        throw new Error(msg);
      }
      sigeaStatus = data;
      sigeaStatusError = '';
      refreshUiState();
      return data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    sigeaStatusError = err?.name === 'AbortError' ? '读取电脑 Sigea 状态超时' : (err?.message || String(err));
    refreshUiState();
    if (!silent) throw err;
    return null;
  }
}

async function downloadBinaryWithProgress(url, headers, onProgress) {
  const fetcher = origWindowFetch || window.fetch.bind(window);
  const resp = await fetcher(url, { method: 'GET', headers, cache: 'no-store' });
  if (!resp.ok) {
    let errText = '';
    try {
      const j = await resp.json();
      errText = j?.error || '';
    } catch {
      errText = await resp.text().catch(() => '');
    }
    throw new Error(errText || `下载失败 (HTTP ${resp.status})`);
  }

  const totalBytes = Number(resp.headers.get('content-length') || resp.headers.get('x-sigea-size') || 0);
  let headerName = resp.headers.get('x-sigea-filename') || '';
  try {
    if (headerName) headerName = decodeURIComponent(headerName);
  } catch {}
  let headerPrefix = resp.headers.get('x-sigea-prefix') || '';
  try {
    if (headerPrefix) headerPrefix = decodeURIComponent(headerPrefix);
  } catch {}

  let bytes;
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    let lastEmit = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        received += value.byteLength;
        const now = Date.now();
        if (now - lastEmit >= 110 || (totalBytes > 0 && received >= totalBytes)) {
          lastEmit = now;
          onProgress?.(received, totalBytes);
        }
      }
    }
    onProgress?.(received, totalBytes || received);
    bytes = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    const ab = await resp.arrayBuffer();
    bytes = new Uint8Array(ab);
    onProgress?.(bytes.byteLength, bytes.byteLength);
  }

  return {
    bytes,
    fileName: headerName,
    prefix: headerPrefix,
    totalBytes: totalBytes || bytes.byteLength,
  };
}

async function importDownloadedCardBytes(bytes, fileName, { autoSelect = false } = {}) {
  const ctx = getCtx();
  const ext = fileName.toLowerCase().endsWith('.charx') ? 'charx' : 'png';
  const mime = ext === 'charx' ? 'application/zip' : 'image/png';
  const fd = new FormData();
  fd.append('avatar', new Blob([bytes], { type: mime }), fileName);
  fd.append('file_type', ext);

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

  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  const rawFileName = String(parsed?.file_name || '');
  const importedAvatar = rawFileName
    ? (/\.(?:png|webp|jpe?g|gif)$/i.test(rawFileName) ? rawFileName : `${rawFileName}.png`)
    : '';
  const targetStem = rawFileName.replace(/\.(?:png|webp|jpe?g|gif)$/i, '');

  try {
    await ctx?.getCharacters?.();
  } catch {}

  const freshChars = getCtx()?.characters || [];
  const newChid = importedAvatar
    ? freshChars.findIndex((c) => {
        if (!c?.avatar) return false;
        return (
          c.avatar === importedAvatar ||
          c.avatar === rawFileName ||
          String(c.avatar).replace(/\.(?:png|webp|jpe?g|gif)$/i, '') === targetStem
        );
      })
    : -1;
  const matchedChar = newChid >= 0 ? freshChars[newChid] : null;

  if (autoSelect && newChid >= 0 && typeof getCtx()?.selectCharacterById === 'function') {
    try {
      await getCtx().selectCharacterById(String(newChid));
    } catch {}
  }

  return {
    ok: true,
    fileName,
    importedAvatar: matchedChar?.avatar || importedAvatar,
    characterName: matchedChar?.name || targetStem || fileName,
    characterId: newChid,
    capsulePackerActive: Boolean(globalThis.__ST_CAPSULE_PACKER_V2_ACTIVE__),
    response: parsed ?? text,
  };
}

async function pullLatestSigeaPackage({
  format = 'charx',
  fileName = '',
  autoSelect = false,
  skipDuplicateGuard = false,
  _chained = false,
} = {}) {
  if (sigeaBusy && !_chained) {
    throw new Error('当前有正在进行的 Sigea 同步任务，请稍候');
  }
  const startedAt = Date.now();
  if (!_chained) {
    sigeaBusy = true;
    sigeaBusyKind = 'pull';
  }
  try {
    const { baseUrl, token } = await ensureBridgeHttpReady();
    if (!sigeaStatus && !fileName) {
      setSigeaProgress({ visible: true, pct: 4, text: '正在检查电脑最新 Sigea 包信息…', tone: 'info', importedAvatar: '', importedName: '', importedChid: -1 });
      await fetchSigeaStatus({ silent: true });
    }

    const latestMeta = format === 'png' ? sigeaStatus?.latestPng : sigeaStatus?.latestCharx;
    const expectedPrefix = latestMeta?.prefix || extractLeadingPrefix(fileName);
    if (!skipDuplicateGuard && expectedPrefix) {
      const installed = findInstalledSigeaCards(getCtx()?.characters || []);
      const alreadyHas = installed.some((c) => c.prefix === expectedPrefix);
      if (alreadyHas && pendingDuplicateConfirmPrefix !== expectedPrefix) {
        pendingDuplicateConfirmPrefix = expectedPrefix;
        if (pendingDuplicateConfirmTimer) clearTimeout(pendingDuplicateConfirmTimer);
        pendingDuplicateConfirmTimer = setTimeout(() => {
          pendingDuplicateConfirmPrefix = '';
          refreshUiState();
        }, 15000);
        setSigeaProgress({
          visible: true,
          pct: 0,
          tone: 'warn',
          text: `手机已安装 ${expectedPrefix}，15 秒内再次点击「一键拉取最新包」将重复导入新副本（如需最新改动可点「电脑现打包并拉取」）。`,
          importedAvatar: '',
          importedName: '',
          importedChid: -1,
        });
        return { ok: false, needsConfirm: true, prefix: expectedPrefix };
      }
    }
    clearDuplicateConfirm();

    const qs = new URLSearchParams({ format: format === 'png' ? 'png' : 'charx' });
    if (fileName) qs.set('name', fileName);

    setSigeaProgress({
      visible: true,
      pct: 8,
      tone: 'info',
      text: `正在从电脑拉取最新 Sigea 包${latestMeta?.name ? ` (${latestMeta.name})` : ''}…`,
      importedAvatar: '',
      importedName: '',
      importedChid: -1,
    });

    const dl = await downloadBinaryWithProgress(
      `${baseUrl}/api/sigea/latest-file?${qs.toString()}`,
      { 'X-Bridge-Token': token },
      (received, total) => {
        const pct = total > 0 ? Math.min(78, 8 + Math.round((received / total) * 70)) : 40;
        const sizeDesc = total > 0
          ? `${formatBytes(received)} / ${formatBytes(total)}`
          : formatBytes(received);
        setSigeaProgress({
          visible: true,
          pct,
          tone: 'info',
          text: `正在下载 Sigea 包… ${sizeDesc}`,
        });
      }
    );

    const resolvedName = dl.fileName || fileName || latestMeta?.name || `Sigea_Latest.${format}`;
    setSigeaProgress({
      visible: true,
      pct: 84,
      tone: 'info',
      text: `下载完成 (${formatBytes(dl.bytes.byteLength)})，正在导入 Luker 角色卡…`,
    });

    const imp = await importDownloadedCardBytes(dl.bytes, resolvedName, { autoSelect });
    const durationMs = Date.now() - startedAt;
    const unpackHint = imp.capsulePackerActive
      ? 'ST-Capsule-Packer 将自动解包挂齐全部世界书与专属预设'
      : '点开该角色卡后将由内置引导自动挂齐世界书与预设';

    setSigeaProgress({
      visible: true,
      pct: 100,
      tone: 'ok',
      text: `导入成功：${imp.characterName}（${formatBytes(dl.bytes.byteLength)} · ${(durationMs / 1000).toFixed(1)}s）。${unpackHint}`,
      importedAvatar: imp.importedAvatar,
      importedName: imp.characterName,
      importedChid: imp.characterId,
    });

    pushActivity('拉取最新 Sigea 包', `${resolvedName} (${formatBytes(dl.bytes.byteLength)})`);
    sendStateUpdate();
    globalThis.toastr?.success?.(`已拉取并导入 ${imp.characterName}，${unpackHint}`, 'Sigea 同步完成');

    return {
      ...imp,
      bytes: dl.bytes.byteLength,
      durationMs,
    };
  } catch (err) {
    const msg = err?.message || String(err);
    setSigeaProgress({
      visible: true,
      pct: 0,
      tone: 'err',
      text: `拉取失败：${msg}`,
      importedAvatar: '',
      importedName: '',
      importedChid: -1,
    });
    pushActivity('拉取 Sigea 失败', msg, false);
    globalThis.toastr?.error?.(msg, 'Sigea 拉取失败');
    throw err;
  } finally {
    if (!_chained) {
      sigeaBusy = false;
      sigeaBusyKind = '';
      refreshUiState();
    }
  }
}

async function buildAndPullSigeaPackage({ prefix = '', format = 'charx', updateReadme = true } = {}) {
  if (sigeaBusy) {
    throw new Error('当前有正在进行的 Sigea 同步任务，请稍候');
  }
  sigeaBusy = true;
  sigeaBusyKind = 'build-pull';
  clearDuplicateConfirm();
  try {
    const { baseUrl, token } = await ensureBridgeHttpReady();
    const desiredPrefix = String(prefix || '').trim();
    setSigeaProgress({
      visible: true,
      pct: 10,
      tone: 'info',
      text: `已通知电脑打包最新 Sigea${desiredPrefix ? ` ${desiredPrefix}` : ''}，正在执行 CharXParser 校验…`,
      importedAvatar: '',
      importedName: '',
      importedChid: -1,
    });

    const fetcher = origWindowFetch || window.fetch.bind(window);
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 130000) : null;
    let buildData;
    try {
      const resp = await fetcher(`${baseUrl}/api/sigea/build`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Bridge-Token': token,
        },
        body: JSON.stringify({
          prefix: desiredPrefix,
          updateReadme: updateReadme !== false,
        }),
        signal: ctrl?.signal,
      });
      buildData = await resp.json().catch(() => ({}));
      if (!resp.ok || !buildData.ok) {
        throw new Error(buildData.error || `电脑打包失败 (HTTP ${resp.status})`);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (buildData.status) {
      sigeaStatus = buildData.status;
      sigeaStatusError = '';
    }
    pushActivity(
      '电脑打包 Sigea',
      `${buildData.prefix || ''} (${((buildData.durationMs || 0) / 1000).toFixed(1)}s)`
    );

    const targetName = format === 'png' ? buildData.png?.name : buildData.charx?.name;
    const pullRes = await pullLatestSigeaPackage({
      format,
      fileName: targetName || '',
      skipDuplicateGuard: true,
      _chained: true,
    });

    return {
      ok: true,
      build: {
        prefix: buildData.prefix,
        durationMs: buildData.durationMs,
        summary: buildData.summary,
      },
      pull: pullRes,
    };
  } catch (err) {
    const msg = err?.name === 'AbortError' ? '电脑打包超时（超过 130 秒）' : (err?.message || String(err));
    setSigeaProgress({
      visible: true,
      pct: 0,
      tone: 'err',
      text: `打包并拉取失败：${msg}`,
      importedAvatar: '',
      importedName: '',
      importedChid: -1,
    });
    pushActivity('电脑打包失败', msg, false);
    globalThis.toastr?.error?.(msg, 'Sigea 打包失败');
    throw err;
  } finally {
    sigeaBusy = false;
    sigeaBusyKind = '';
    refreshUiState();
  }
}

async function gzipUtf8Text(text) {
  const rawBytes = new TextEncoder().encode(text);
  if (typeof CompressionStream === 'function') {
    try {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      writer.write(rawBytes);
      writer.close();
      const compressedAb = await new Response(cs.readable).arrayBuffer();
      return { bytes: new Uint8Array(compressedAb), encoding: 'gzip', rawBytesLen: rawBytes.byteLength };
    } catch {}
  }
  return { bytes: rawBytes, encoding: '', rawBytesLen: rawBytes.byteLength };
}

function resolveDefaultUploadAvatar() {
  const ctx = getCtx();
  const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
  const chid = ctx?.characterId;
  if (uploadSelectedAvatar && chars.some((c) => c?.avatar === uploadSelectedAvatar)) {
    return uploadSelectedAvatar;
  }
  if (chid !== undefined && chid !== null && chars[chid]?.avatar) {
    return chars[chid].avatar;
  }
  const sigeaCards = findInstalledSigeaCards(chars);
  if (sigeaCards.length > 0) return sigeaCards[0].avatar;
  return chars.find((c) => c?.avatar)?.avatar || '';
}

async function packAndUploadPhoneCapsule({ avatar = '', includeChats = true } = {}) {
  if (sigeaBusy) {
    throw new Error('当前有正在进行的 Sigea 同步任务，请稍候');
  }
  sigeaBusy = true;
  sigeaBusyKind = 'upload';
  const startedAt = Date.now();
  try {
    const { baseUrl, token } = await ensureBridgeHttpReady();
    const ctx = getCtx();
    const targetAvatar = String(avatar || '').trim() || resolveDefaultUploadAvatar();
    if (!targetAvatar) {
      throw new Error('手机端未选中任何角色卡，请先打开或选择要打包上传的角色卡');
    }

    setSigeaProgress({
      visible: true,
      pct: 6,
      tone: 'info',
      text: `正在读取角色卡本体：${targetAvatar}…`,
      importedAvatar: '',
      importedName: '',
      importedChid: -1,
    });

    const fullCard = await stApiCall('/api/characters/get', 'POST', { avatar_url: targetAvatar });
    const charName = fullCard?.data?.name || fullCard?.name || targetAvatar.replace(/\.(png|charx)$/i, '');
    const charKey = targetAvatar.replace(/\.[^/.]+$/, '');

    // Avatar PNG base64
    let avatarPngBase64 = '';
    try {
      setSigeaProgress({ visible: true, pct: 12, tone: 'info', text: '正在读取角色封面原图…' });
      const fetcher = origWindowFetch || window.fetch.bind(window);
      const avResp = await fetcher(`/characters/${encodeURIComponent(targetAvatar)}`, { cache: 'no-store' });
      if (avResp.ok) {
        const avBuf = new Uint8Array(await avResp.arrayBuffer());
        avatarPngBase64 = uint8ArrayToBase64(avBuf);
      }
    } catch {}

    // Settings + Worldbook bindings
    setSigeaProgress({ visible: true, pct: 18, tone: 'info', text: '正在扫描绑定世界书与预设…' });
    let settingsJson = {};
    let parsedServerSettings = {};
    try {
      settingsJson = await stApiCall('/api/settings/get', 'POST', {});
      if (typeof settingsJson?.settings === 'string') {
        parsedServerSettings = JSON.parse(settingsJson.settings);
      } else if (settingsJson?.settings && typeof settingsJson.settings === 'object') {
        parsedServerSettings = settingsJson.settings;
      }
    } catch {}

    const manifest = fullCard?.data?.extensions?.st_capsule_manifest || null;
    const primaryWb = String(
      fullCard?.data?.extensions?.world || manifest?.primary_worldbook || ''
    ).trim() || null;

    const charLoreArr =
      parsedServerSettings?.world_info_settings?.world_info?.charLore ||
      parsedServerSettings?.world_info?.charLore ||
      ctx?.worldInfo?.charLore ||
      [];
    const loreEntry = Array.isArray(charLoreArr)
      ? charLoreArr.find((e) => e && (e.name === charKey || e.name === targetAvatar))
      : null;

    const extraSet = new Set();
    for (const b of (Array.isArray(loreEntry?.extraBooks) ? loreEntry.extraBooks : [])) {
      if (b && b !== primaryWb) extraSet.add(b);
    }
    for (const b of (Array.isArray(manifest?.extra_worldbooks) ? manifest.extra_worldbooks : [])) {
      if (b && b !== primaryWb) extraSet.add(b);
    }
    const extraWbs = [...extraSet];
    const globalWbs = Array.isArray(ctx?.worldInfo?.selected_world_info)
      ? [...ctx.worldInfo.selected_world_info]
      : [];

    const allBookNames = [...new Set([primaryWb, ...extraWbs].filter(Boolean))];
    const books = [];
    const batchSize = 4;
    for (let i = 0; i < allBookNames.length; i += batchSize) {
      const slice = allBookNames.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        slice.map(async (wbName) => {
          try {
            const data = await stApiCall('/api/worldinfo/get', 'POST', { name: wbName });
            const entries = data?.entries && typeof data.entries === 'object' ? data.entries : {};
            const roles = [];
            if (wbName === primaryWb) roles.push('primary');
            if (extraSet.has(wbName)) roles.push('extra');
            return {
              name: wbName,
              roles,
              entry_count: Object.keys(entries).length,
              data,
            };
          } catch {
            return null;
          }
        })
      );
      for (const b of batchResults) {
        if (b) books.push(b);
      }
      const doneCount = Math.min(allBookNames.length, i + slice.length);
      const pct = allBookNames.length > 0 ? 20 + Math.round((doneCount / allBookNames.length) * 38) : 58;
      setSigeaProgress({
        visible: true,
        pct,
        tone: 'info',
        text: `正在打包世界书 ${doneCount} / ${allBookNames.length}…`,
      });
    }

    // Bound or Active OpenAI Preset
    setSigeaProgress({ visible: true, pct: 62, tone: 'info', text: '正在读取绑定预设与正则…' });
    const pm = typeof ctx?.getPresetManager === 'function' ? ctx.getPresetManager('openai') : null;
    const activePresetName = pm?.getSelectedPresetName?.() || '';
    const boundPresetName = manifest?.bound_preset?.name || activePresetName || '';
    const presetItems = [];
    const presetNamesToRead = [...new Set([boundPresetName, activePresetName].filter(Boolean))];
    for (const pName of presetNamesToRead) {
      let pData = null;
      try {
        if (typeof pm?.getCompletionPresetByName === 'function') {
          pData = pm.getCompletionPresetByName(pName);
        }
      } catch {}
      if (!pData) {
        try {
          pData = await stApiCall('/api/presets/get', 'POST', { apiId: 'openai', name: pName });
        } catch {}
      }
      if (pData && typeof pData === 'object') {
        presetItems.push({
          name: pName,
          is_active: pName === activePresetName,
          data: pData,
        });
      }
    }

    // Chats (optional, default true)
    const chats = [];
    if (includeChats) {
      setSigeaProgress({ visible: true, pct: 66, tone: 'info', text: '正在获取该角色卡的聊天记录清单…' });
      let rawChatList = [];
      try {
        const r = await stApiCall('/api/characters/chats', 'POST', { avatar_url: targetAvatar });
        rawChatList = Array.isArray(r) ? r : Object.values(r || {});
      } catch {
        rawChatList = [];
      }
      if (rawChatList.length === 0) {
        try {
          const rSimple = await stApiCall('/api/characters/chats', 'POST', { avatar_url: targetAvatar, simple: true });
          rawChatList = Array.isArray(rSimple) ? rSimple : Object.values(rSimple || {});
        } catch {}
      }
      const activeChatId = ctx?.getCurrentChatId?.() || '';
      const validChats = rawChatList
        .map((c) => String(c?.file_name || c?.file_id || '').replace(/\.jsonl$/i, '').trim())
        .filter(Boolean);

      for (let i = 0; i < validChats.length; i++) {
        const fileId = validChats[i];
        try {
          const msgs = await stApiCall('/api/chats/get', 'POST', {
            ch_name: charName,
            file_name: fileId,
            avatar_url: targetAvatar,
          });
          if (Array.isArray(msgs)) {
            chats.push({
              file_id: fileId,
              file_name: `${fileId}.jsonl`,
              is_active_chat: fileId === activeChatId,
              message_count: Math.max(0, msgs.length - 1),
              chat_metadata: msgs[0]?.chat_metadata || {},
              messages: msgs,
            });
          }
        } catch {}
        const pct = validChats.length > 0 ? 67 + Math.round(((i + 1) / validChats.length) * 16) : 83;
        setSigeaProgress({
          visible: true,
          pct,
          tone: 'info',
          text: `正在打包聊天记录 ${i + 1} / ${validChats.length}…`,
        });
      }
    }

    // Assemble standard st_capsule_v1 payload
    setSigeaProgress({ visible: true, pct: 86, tone: 'info', text: '正在压缩封装标准胶囊 (.stcapsule.json)…' });
    const extSettings = ctx?.extensionSettings || {};
    const capsuleObj = {
      spec: 'st_capsule_v1',
      version: '1.2.0',
      exported_at: new Date().toISOString(),
      source: 'Luker-AGY-Bridge-v1.1.0',
      character: {
        name: charName,
        avatar: targetAvatar,
        card: fullCard,
        avatar_png_base64: avatarPngBase64,
      },
      persona: {
        user_name: ctx?.name1 || '',
        user_avatar: ctx?.powerUserSettings?.default_persona || '',
        description: ctx?.powerUserSettings?.persona_description || '',
        lorebook: '',
      },
      presets: {
        active_preset_name: activePresetName,
        items: presetItems,
      },
      regex: {
        global: Array.isArray(extSettings.regex) ? extSettings.regex : [],
        scoped: Array.isArray(fullCard?.data?.extensions?.regex_scripts)
          ? fullCard.data.extensions.regex_scripts
          : [],
        preset: Array.isArray(presetItems[0]?.data?.extensions?.regex_scripts)
          ? presetItems[0].data.extensions.regex_scripts
          : [],
      },
      tavern_helper: {
        global_scripts: Array.isArray(extSettings?.tavern_helper?.scripts)
          ? extSettings.tavern_helper.scripts
          : [],
        character_scripts: fullCard?.data?.extensions?.tavern_helper || [],
      },
      worldbooks: {
        bindings: {
          primary: primaryWb,
          extra: extraWbs,
          global: globalWbs,
        },
        books,
      },
      chats,
    };

    const jsonText = JSON.stringify(capsuleObj);
    const compressed = await gzipUtf8Text(jsonText);
    const uploadFileName = `${charName}.stcapsule.json`;

    setSigeaProgress({
      visible: true,
      pct: 92,
      tone: 'info',
      text: `正在上传到电脑 (${formatBytes(compressed.bytes.byteLength)}${compressed.encoding ? ` · GZIP自 ${formatBytes(compressed.rawBytesLen)}` : ''})…`,
    });

    const fetcher = origWindowFetch || window.fetch.bind(window);
    const headers = {
      'X-Bridge-Token': token,
      'Content-Type': 'application/octet-stream',
      'X-Capsule-Filename': encodeURIComponent(uploadFileName),
      'X-Capsule-Meta': encodeURIComponent(
        JSON.stringify({
          characterName: charName,
          avatar: targetAvatar,
          worldbookCount: books.length,
          presetCount: presetItems.length,
          chatCount: chats.length,
          includeChats: Boolean(includeChats),
          deviceName: getSettings().deviceName || 'Luker Android',
        })
      ),
    };
    if (compressed.encoding) {
      headers['Content-Encoding'] = compressed.encoding;
    }

    const resp = await fetcher(`${baseUrl}/api/sigea/upload-capsule`, {
      method: 'POST',
      headers,
      body: compressed.bytes,
    });
    const resJson = await resp.json().catch(() => ({}));
    if (!resp.ok || !resJson.ok) {
      throw new Error(resJson.error || `上传失败 (HTTP ${resp.status})`);
    }

    const durationMs = Date.now() - startedAt;
    const summaryText = `已打包上传至电脑：${resJson.fileName}（${formatBytes(resJson.size)} · ${books.length}本世界书 · ${chats.length}段聊天 · ${(durationMs / 1000).toFixed(1)}s）`;
    setSigeaProgress({
      visible: true,
      pct: 100,
      tone: 'ok',
      text: summaryText,
      importedAvatar: '',
      importedName: '',
      importedChid: -1,
    });
    pushActivity('打包上传胶囊', `${resJson.fileName} (${books.length}书/${chats.length}聊)`);
    globalThis.toastr?.success?.(summaryText, '胶囊上传成功');
    fetchSigeaStatus({ silent: true }).catch(() => {});

    return {
      ok: true,
      ...resJson,
      stats: {
        characterName: charName,
        avatar: targetAvatar,
        worldbookCount: books.length,
        presetCount: presetItems.length,
        chatCount: chats.length,
        durationMs,
      },
    };
  } catch (err) {
    const msg = err?.message || String(err);
    setSigeaProgress({
      visible: true,
      pct: 0,
      tone: 'err',
      text: `打包上传失败：${msg}`,
      importedAvatar: '',
      importedName: '',
      importedChid: -1,
    });
    pushActivity('打包上传失败', msg, false);
    globalThis.toastr?.error?.(msg, '打包上传失败');
    throw err;
  } finally {
    sigeaBusy = false;
    sigeaBusyKind = '';
    refreshUiState();
  }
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

  if (method === 'pull_sigea_package') {
    if (!settings.allowWrite) {
      throw new Error('手机端已关闭「允许 AGY 写入手机数据」开关');
    }
    return await pullLatestSigeaPackage({
      format: params.format === 'png' ? 'png' : 'charx',
      fileName: params.fileName ? String(params.fileName) : '',
      autoSelect: Boolean(params.autoSelect),
      skipDuplicateGuard: true,
    });
  }

  if (method === 'pack_and_upload_capsule') {
    return await packAndUploadPhoneCapsule({
      avatar: params.avatar ? String(params.avatar) : '',
      includeChats: params.includeChats !== false,
    });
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
  if (phoneSyncPollTimer) {
    clearInterval(phoneSyncPollTimer);
    phoneSyncPollTimer = null;
  }
}

function psyncModeLabel(mode) {
  if (mode === 'backup') return '仅全量备份与归档';
  if (mode === 'migrate') return '仅迁移旧卡聊天';
  if (mode === 'cleanup') return '仅安全清理手机冗余';
  return '一键备份换新';
}

function applyIncomingPhoneSyncJob(job, { toastOnComplete = true } = {}) {
  if (!job || typeof job !== 'object') return;
  const prevStatus = phoneSyncJob?.status;
  phoneSyncJob = job;

  if (job.status === 'running') {
    startPhoneSyncJobPolling();
  } else {
    if (phoneSyncPollTimer) {
      clearInterval(phoneSyncPollTimer);
      phoneSyncPollTimer = null;
    }
    if (toastOnComplete && job.jobId && job.jobId !== lastNotifiedPsyncJobId) {
      if (job.status === 'done' && (prevStatus === 'running' || Date.now() - Date.parse(job.finishedAt || 0) < 45000)) {
        lastNotifiedPsyncJobId = job.jobId;
        const v = job.result?.cleanup?.postReloadVerification;
        const desc = v
          ? `手机现余 ${v.remainingCharactersCount} 卡 / ${v.remainingWorldbooksCount} 书 / ${v.remainingPresetsCount} 预设`
          : '已安全落盘电脑冷备与归档库';
        pushActivity(`手机同步完成 (${psyncModeLabel(job.mode)})`, desc);
        globalThis.toastr?.success?.(desc, `${psyncModeLabel(job.mode)}完成`);
      } else if (job.status === 'error' && prevStatus === 'running') {
        lastNotifiedPsyncJobId = job.jobId;
        pushActivity(`手机同步中止 (${psyncModeLabel(job.mode)})`, job.error || '', false);
        globalThis.toastr?.error?.(job.error || '同步失败', `${psyncModeLabel(job.mode)}中止`);
      }
    }
  }
  refreshUiState();
}

function startPhoneSyncJobPolling() {
  if (phoneSyncPollTimer) return;
  phoneSyncPollTimer = setInterval(async () => {
    if (!phoneSyncJob || phoneSyncJob.status !== 'running') {
      clearInterval(phoneSyncPollTimer);
      phoneSyncPollTimer = null;
      return;
    }
    try {
      const { baseUrl, token } = await ensureBridgeHttpReady();
      const fetcher = origWindowFetch || window.fetch.bind(window);
      const resp = await fetcher(`${baseUrl}/api/sigea/phone-sync/job`, {
        headers: { 'X-Bridge-Token': token },
        cache: 'no-store',
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.ok && data.job) {
        applyIncomingPhoneSyncJob(data.job);
      }
    } catch {}
  }, 2200);
}

async function previewPhoneSyncFromMobile(mode = 'full') {
  if (phoneSyncPreviewing || phoneSyncStarting || phoneSyncJob?.status === 'running') return;
  phoneSyncPreviewing = true;
  phoneSyncPreview = null;
  refreshUiState();
  try {
    const { baseUrl, token } = await ensureBridgeHttpReady();
    const fetcher = origWindowFetch || window.fetch.bind(window);
    const resp = await fetcher(`${baseUrl}/api/sigea/phone-sync/preview`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': token,
      },
      body: JSON.stringify({
        clientId: getOrCreateClientId(),
        mode,
        rebuildIfChanged: phoneSyncRebuildIfChanged,
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      throw new Error(
        resp.status === 404
          ? '电脑端桥接服务仍是旧版本，请重启电脑端 luker-agy-bridge'
          : data.error || `预检失败 (HTTP ${resp.status})`
      );
    }
    phoneSyncPreview = data;
    pushActivity('生成手机同步预检', psyncModeLabel(mode));
  } catch (err) {
    const msg = err?.message || String(err);
    pushActivity('手机同步预检失败', msg, false);
    globalThis.toastr?.error?.(msg, '预检失败');
  } finally {
    phoneSyncPreviewing = false;
    refreshUiState();
  }
}

async function startPhoneSyncFromMobile(mode = 'full') {
  if (phoneSyncStarting || phoneSyncJob?.status === 'running') return;
  phoneSyncStarting = true;
  phoneSyncPreview = null;
  refreshUiState();
  try {
    const { baseUrl, token } = await ensureBridgeHttpReady();
    const fetcher = origWindowFetch || window.fetch.bind(window);
    const resp = await fetcher(`${baseUrl}/api/sigea/phone-sync/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': token,
      },
      body: JSON.stringify({
        clientId: getOrCreateClientId(),
        mode,
        rebuildIfChanged: phoneSyncRebuildIfChanged,
        format: 'charx',
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      throw new Error(
        resp.status === 404
          ? '电脑端桥接服务仍是旧版本，请重启电脑端 luker-agy-bridge'
          : data.error || `启动失败 (HTTP ${resp.status})`
      );
    }
    pushActivity(`启动${psyncModeLabel(mode)}`, '请保持 Luker 前台亮屏');
    applyIncomingPhoneSyncJob(data.job, { toastOnComplete: false });
    globalThis.toastr?.info?.('已开始在电脑端编排执行，请保持手机 Luker 前台亮屏', psyncModeLabel(mode));
  } catch (err) {
    const msg = err?.message || String(err);
    pushActivity('启动手机同步失败', msg, false);
    globalThis.toastr?.error?.(msg, '启动失败');
  } finally {
    phoneSyncStarting = false;
    refreshUiState();
  }
}

async function triggerPhoneSyncAction(mode = 'full') {
  if (mode === 'backup' || phoneSyncSkipPreview) {
    await startPhoneSyncFromMobile(mode);
  } else {
    await previewPhoneSyncFromMobile(mode);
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
        if (msg.sigea && typeof msg.sigea === 'object') {
          sigeaStatus = { ...(sigeaStatus || {}), ...msg.sigea };
          sigeaStatusError = '';
        }
        if (msg.phoneSync?.currentJob || msg.phoneSync?.lastJob) {
          applyIncomingPhoneSyncJob(msg.phoneSync.currentJob || msg.phoneSync.lastJob, { toastOnComplete: true });
        }
        refreshUiState();
        fetchSigeaStatus({ silent: true }).catch(() => {});
        return;
      }

      if (msg.type === 'phone_sync_update') {
        if (msg.job && typeof msg.job === 'object') {
          applyIncomingPhoneSyncJob(msg.job, { toastOnComplete: true });
        }
        return;
      }

      if (msg.type === 'sigea_update') {
        if (msg.sigea && typeof msg.sigea === 'object') {
          sigeaStatus = { ...(sigeaStatus || {}), ...msg.sigea };
          sigeaStatusError = '';
          refreshUiState();
        }
        if (document.getElementById('lab-bridge-dialog')) {
          fetchSigeaStatus({ silent: true }).catch(() => {});
        }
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

function renderSigeaMetaHtml() {
  if (connState !== 'connected' && !sigeaStatus) {
    return `<div class="lab-desc">连接电脑桥接后，自动显示电脑端最新 Sigea 单卡包与未打包改动状态。</div>`;
  }
  if (sigeaStatusError && !sigeaStatus) {
    return `<div class="lab-desc" style="color:#fca5a5;">${escapeHtml(sigeaStatusError)}</div>`;
  }
  const st = sigeaStatus;
  if (!st) {
    return `<div class="lab-desc">正在查询电脑端最新 Sigea 包状态…</div>`;
  }
  const latest = st.latestCharx;
  const installed = findInstalledSigeaCards(getCtx()?.characters || []);
  const phoneTop = installed[0] || null;
  const pcPrefix = latest?.prefix || '';
  const hasSameOnPhone = Boolean(pcPrefix && installed.some((c) => c.prefix === pcPrefix));

  const changeBadge = st.hasPendingChanges
    ? `<span class="lab-badge lab-badge-warn">电脑有 ${st.pendingChangeCount || 1} 项未打包改动</span>`
    : `<span class="lab-badge lab-badge-ok">电脑产物已是最新</span>`;

  const versionBadge = !latest
    ? `<span class="lab-badge lab-badge-muted">电脑暂无成品包</span>`
    : hasSameOnPhone
      ? `<span class="lab-badge lab-badge-ok">手机已装 ${escapeHtml(pcPrefix)}</span>`
      : phoneTop?.prefix
        ? `<span class="lab-badge lab-badge-accent">手机 ${escapeHtml(phoneTop.prefix)} ➔ 可拉取 ${escapeHtml(pcPrefix || '新版')}</span>`
        : `<span class="lab-badge lab-badge-accent">可拉取 ${escapeHtml(pcPrefix || '最新版')}</span>`;

  const recentPending = (st.recentChanges || [])
    .filter((r) => !latest || (r.mtimeMs || 0) > (latest.mtimeMs || 0))
    .slice(0, 3);
  const recentHtml = recentPending.length > 0
    ? `<div class="lab-recent-changes">未打包改动：${recentPending.map((r) => escapeHtml(r.baseName || r.name)).join('、')}</div>`
    : '';

  const pkgLine = latest
    ? `
      <div class="lab-sigea-pkg-name">${escapeHtml(latest.name)}</div>
      <div>体积：<b>${escapeHtml(formatBytes(latest.size))}</b> · 构建时间：${escapeHtml(formatShortDateTime(latest.mtimeMs))}${st.worldbookCount ? ` · 世界书：<b>${st.worldbookCount} 本</b>` : ''}</div>
    `
    : `<div class="lab-sigea-pkg-name">电脑输出目录暂无 .charx，点下方「电脑现打包并拉取」可直接构建。</div>`;

  const errLine = sigeaStatusError
    ? `<div style="color:#fca5a5;font-size:11.5px;">状态刷新异常：${escapeHtml(sigeaStatusError)}</div>`
    : '';

  return `
    ${pkgLine}
    <div class="lab-sigea-badges">
      ${changeBadge}
      ${versionBadge}
      ${st.suggestedPrefix ? `<span class="lab-badge lab-badge-muted">下次打包 ${escapeHtml(st.suggestedPrefix)}</span>` : ''}
    </div>
    ${recentHtml}
    ${errLine}
  `;
}

function renderPhoneSyncPreviewHtml() {
  const pv = phoneSyncPreview;
  if (!pv) return '';
  const keepItems = (pv.plan?.keepCards || [])
    .map((c) => `<li><code>${escapeHtml(c.avatar)}</code>（${escapeHtml(c.note || '')}）</li>`)
    .join('');
  const otherItems = (pv.plan?.archiveOtherCards || []).length > 0
    ? pv.plan.archiveOtherCards.map((c) => `<li><code>${escapeHtml(c.avatar)}</code> · ${c.chatCount} 聊</li>`).join('')
    : '<li style="opacity:0.7;">无其他非 Sigea 角色卡</li>';
  const warns = (pv.warnings || [])
    .map((w) => `<div style="color:#fde68a;">⚠️ ${escapeHtml(w)}</div>`)
    .join('');
  return `
    <div class="lab-ps-preview">
      <div class="lab-ps-preview-title">📋 预检清单 · ${escapeHtml(psyncModeLabel(pv.mode))}</div>
      ${warns}
      <div><b>最终保留在手机（仅 2 张卡 + 最新配套）：</b><ul>${keepItems}</ul></div>
      <div><b>备份更新进电脑归档库的其他卡 (${pv.plan?.archiveOtherCards?.length || 0} 张)：</b><ul>${otherItems}</ul></div>
      <div>
        新版策略：<b>${escapeHtml(pv.pcPackage?.willRebuild ? `现打 ${pv.pcPackage.targetPrefix}` : pv.pcPackage?.willPushNewCard ? `直推 ${pv.pcPackage.targetPrefix}` : '已装最新')}</b>
        · 迁聊：<b>${pv.plan?.migrateSourceSigeaCards?.length || 0} 卡 / ${pv.plan?.migrateSourceChatsCount || 0} 聊</b>
      </div>
      <div>
        验妥后清理：<b>${pv.plan?.deleteCardsCount || 0} 卡</b> · <b>${pv.plan?.deleteWorldbooksEstimate || 0} 书</b> · <b>${pv.plan?.deletePresetsEstimate || 0} 预设</b>
      </div>
      <div class="lab-btn-bar">
        <button id="lab-ps-confirm-btn" type="button" class="lab-btn lab-btn-primary" style="flex:1;">✓ 确认执行</button>
        <button id="lab-ps-cancel-btn" type="button" class="lab-btn">取消</button>
      </div>
    </div>
  `;
}

function renderPhoneSyncProgressHtml() {
  const job = phoneSyncJob;
  if (!job) return '';
  const tone = job.status === 'done' ? 'ok' : job.status === 'error' ? 'err' : 'info';
  const pct = Math.max(0, Math.min(100, Number(job.percent) || 0));
  const stepsHtml = (job.steps || [])
    .map((s) => {
      const icon = s.status === 'done' ? '✓' : s.status === 'running' ? '⏳' : s.status === 'failed' ? '✕' : '○';
      return `<div class="lab-ps-step is-${escapeHtml(s.status)}"><span>${icon}</span><span>${escapeHtml(s.label)}</span><span class="lab-ps-step-detail">${escapeHtml(s.detail || '')}</span></div>`;
    })
    .join('');
  const v = job.result?.cleanup?.postReloadVerification;
  const doneLine =
    job.status === 'done'
      ? `<div style="font-weight:600;">${v ? `终态复核：剩余 ${v.remainingCharactersCount} 卡 / ${v.remainingWorldbooksCount} 书 / ${v.remainingPresetsCount} 预设，新版聊天 ${v.targetSigeaChatCount} 条` : '全部步骤已完成并安全落盘电脑'}</div>`
      : job.error
        ? `<div>失败原因：${escapeHtml(job.error)}</div>`
        : '';
  const tailLogs = (job.logs || []).slice(-6).map((l) => `[${l.ts}] ${l.text}`).join('\n');
  return `
    <div class="lab-progress-box is-${tone}">
      <div><b>${escapeHtml(psyncModeLabel(job.mode))}</b> · ${escapeHtml(job.message || job.status)} (${pct}%)</div>
      <div class="lab-progress-bar"><div class="lab-progress-fill" style="width:${pct}%"></div></div>
      ${doneLine}
      <div class="lab-ps-steps">${stepsHtml}</div>
      ${tailLogs ? `<pre class="lab-ps-log">${escapeHtml(tailLogs)}</pre>` : ''}
    </div>
  `;
}

function refreshUiState() {
  const badge = getStatusBadgeInfo();
  const isOnline = connState === 'connected' || Boolean(activeHttpUrl && getSettings().token);

  const inlinePill = document.getElementById('lab-inline-pill');
  if (inlinePill) {
    inlinePill.className = `lab-pill ${badge.cls}`;
    inlinePill.textContent = badge.text;
  }

  const inlineHint = document.getElementById('lab-inline-hint');
  if (inlineHint) {
    if (phoneSyncJob?.status === 'running') {
      inlineHint.textContent = `手机同步中 (${phoneSyncJob.percent || 0}%)：${phoneSyncJob.message || ''}`;
    } else if (sigeaProgress.visible && sigeaProgress.text) {
      inlineHint.textContent = sigeaProgress.text;
    } else if (connState === 'connected') {
      const latest = sigeaStatus?.latestCharx;
      const latestDesc = latest
        ? `电脑最新：${latest.prefix || latest.name} (${formatBytes(latest.size)})${sigeaStatus?.hasPendingChanges ? ` · 有${sigeaStatus.pendingChangeCount || 1}项未打包改动` : ''}`
        : `当前通道：${activeHttpUrl}`;
      inlineHint.textContent = latestDesc;
    } else {
      inlineHint.textContent = lastConnError || '打开设置抽屉粘贴电脑端配对码即可自动连接';
    }
  }

  const psRunning = phoneSyncJob?.status === 'running';
  const psBusy = psRunning || phoneSyncPreviewing || phoneSyncStarting;

  const inlineSyncBtn = document.getElementById('lab-inline-phone-sync');
  if (inlineSyncBtn) {
    inlineSyncBtn.disabled = psBusy || !isOnline;
    inlineSyncBtn.textContent = psRunning
      ? `🔄 备份换新中 (${phoneSyncJob?.percent || 0}%)…`
      : phoneSyncPreviewing
        ? '🔍 正在生成预检清单…'
        : '🔄 一键备份换新（只留最新 Sigea + 塞拉菲娜）';
  }

  const inlinePullBtn = document.getElementById('lab-inline-pull-sigea');
  const inlineBuildBtn = document.getElementById('lab-inline-build-sigea');
  const inlineUploadBtn = document.getElementById('lab-inline-upload-sigea');
  if (inlinePullBtn) {
    inlinePullBtn.disabled = sigeaBusy || !isOnline;
    inlinePullBtn.textContent = sigeaBusyKind === 'pull' ? '拉取中…' : '📥 拉取最新';
  }
  if (inlineBuildBtn) {
    inlineBuildBtn.disabled = sigeaBusy || !isOnline;
    inlineBuildBtn.textContent = sigeaBusyKind === 'build-pull' ? '打包中…' : '⚡ 现打并拉';
  }
  if (inlineUploadBtn) {
    inlineUploadBtn.disabled = sigeaBusy || !isOnline;
    inlineUploadBtn.textContent = sigeaBusyKind === 'upload' ? '上传中…' : '📤 打包上传';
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

  const sigeaMetaEl = document.getElementById('lab-sigea-meta');
  if (sigeaMetaEl) {
    sigeaMetaEl.innerHTML = renderSigeaMetaHtml();
  }

  const sigeaPullBtn = document.getElementById('lab-sigea-pull-btn');
  const sigeaBuildPullBtn = document.getElementById('lab-sigea-build-pull-btn');
  const sigeaUploadBtn = document.getElementById('lab-sigea-upload-btn');
  const sigeaRefreshBtn = document.getElementById('lab-sigea-refresh-btn');
  if (sigeaPullBtn) {
    sigeaPullBtn.disabled = sigeaBusy || !isOnline || (sigeaStatus && !sigeaStatus.latestCharx);
    sigeaPullBtn.textContent = sigeaBusyKind === 'pull'
      ? '正在拉取导入…'
      : pendingDuplicateConfirmPrefix
        ? `确认重复拉取 ${pendingDuplicateConfirmPrefix}`
        : `📥 一键拉取最新包${sigeaStatus?.latestCharx?.prefix ? ` ${sigeaStatus.latestCharx.prefix}` : ''}`;
  }
  if (sigeaBuildPullBtn) {
    sigeaBuildPullBtn.disabled = sigeaBusy || !isOnline;
    sigeaBuildPullBtn.textContent = sigeaBusyKind === 'build-pull'
      ? '电脑打包与拉取中…'
      : `⚡ 电脑现打包并拉取${sigeaStatus?.suggestedPrefix ? ` ${sigeaStatus.suggestedPrefix}` : ''}`;
  }
  if (sigeaUploadBtn) {
    sigeaUploadBtn.disabled = sigeaBusy || !isOnline;
    sigeaUploadBtn.textContent = sigeaBusyKind === 'upload'
      ? '正在打包上传电脑…'
      : '📤 一键打包当前卡上传电脑';
  }
  if (sigeaRefreshBtn) {
    sigeaRefreshBtn.disabled = sigeaBusy || !isOnline;
  }

  const progBox = document.getElementById('lab-sigea-progress');
  if (progBox) {
    if (!sigeaProgress.visible) {
      progBox.style.display = 'none';
    } else {
      progBox.style.display = 'flex';
      progBox.className = `lab-progress-box is-${sigeaProgress.tone || 'info'}`;
      const textEl = progBox.querySelector('#lab-sigea-progress-text');
      const fillEl = progBox.querySelector('#lab-sigea-progress-fill');
      const switchBtn = progBox.querySelector('#lab-sigea-switch-btn');
      if (textEl) textEl.textContent = sigeaProgress.text || '';
      if (fillEl) fillEl.style.width = `${Math.max(0, Math.min(100, Number(sigeaProgress.pct) || 0))}%`;
      if (switchBtn) {
        if (sigeaProgress.importedChid >= 0 && sigeaProgress.tone === 'ok') {
          switchBtn.style.display = 'inline-flex';
          switchBtn.textContent = `切换到新版卡：${sigeaProgress.importedName || '新导入角色'}`;
        } else {
          switchBtn.style.display = 'none';
        }
      }
    }
  }

  const psFullBtn = document.getElementById('lab-ps-full-btn');
  const psBackupBtn = document.getElementById('lab-ps-backup-btn');
  const psMigrateBtn = document.getElementById('lab-ps-migrate-btn');
  const psCleanupBtn = document.getElementById('lab-ps-cleanup-btn');
  if (psFullBtn) {
    psFullBtn.disabled = psBusy || !isOnline;
    psFullBtn.textContent = phoneSyncPreviewing
      ? '🔍 正在生成手机预检清单…'
      : psRunning
        ? `⏳ 同步执行中 (${phoneSyncJob?.percent || 0}%)…`
        : phoneSyncSkipPreview
          ? '🚀 直接一键备份换新'
          : '🚀 一键备份换新（先看预检）';
  }
  if (psBackupBtn) psBackupBtn.disabled = psBusy || !isOnline;
  if (psMigrateBtn) psMigrateBtn.disabled = psBusy || !isOnline;
  if (psCleanupBtn) psCleanupBtn.disabled = psBusy || !isOnline;

  const psPreviewSlot = document.getElementById('lab-ps-preview-slot');
  if (psPreviewSlot) {
    psPreviewSlot.innerHTML = renderPhoneSyncPreviewHtml();
    psPreviewSlot.querySelector('#lab-ps-confirm-btn')?.addEventListener('click', () => {
      const mode = phoneSyncPreview?.mode || 'full';
      startPhoneSyncFromMobile(mode).catch(() => {});
    });
    psPreviewSlot.querySelector('#lab-ps-cancel-btn')?.addEventListener('click', () => {
      phoneSyncPreview = null;
      refreshUiState();
    });
  }

  const psProgressSlot = document.getElementById('lab-ps-progress-slot');
  if (psProgressSlot) {
    psProgressSlot.innerHTML = renderPhoneSyncProgressHtml();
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

function buildUploadCharOptionsHtml() {
  const ctx = getCtx();
  const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
  const defaultAv = resolveDefaultUploadAvatar();
  uploadSelectedAvatar = defaultAv;
  if (chars.length === 0) {
    return '<option value="">未检测到角色卡</option>';
  }
  const activeAv = ctx?.characterId !== undefined && ctx?.characterId !== null
    ? chars[ctx.characterId]?.avatar || ''
    : '';
  return chars
    .filter((c) => c?.avatar)
    .map((c) => {
      const tag = c.avatar === activeAv ? ' [当前]' : '';
      const label = `${c.name || c.avatar}${tag}`;
      const sel = c.avatar === defaultAv ? 'selected' : '';
      return `<option value="${escapeHtml(c.avatar)}" ${sel}>${escapeHtml(label)}</option>`;
    })
    .join('');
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

        <section class="lab-card lab-sigea-card">
          <div class="lab-card-head-row">
            <div class="lab-card-title">Sigea 单卡包双向同步</div>
            <button id="lab-sigea-refresh-btn" type="button" class="lab-mini-btn">↻ 刷新状态</button>
          </div>
          <div id="lab-sigea-meta" class="lab-sigea-meta">正在读取电脑端最新包状态…</div>

          <div class="lab-sigea-btn-grid">
            <button id="lab-sigea-pull-btn" type="button" class="lab-btn lab-btn-primary">📥 一键拉取最新包</button>
            <button id="lab-sigea-build-pull-btn" type="button" class="lab-btn lab-btn-accent">⚡ 电脑现打包并拉取</button>
          </div>

          <details class="lab-details">
            <summary>高级选项：自定义打包前缀 / 格式</summary>
            <div class="lab-details-body">
              <div class="lab-grid-2">
                <label class="lab-field">
                  <span>自定义短前缀（留空自动递增）</span>
                  <input id="lab-sigea-custom-prefix" type="text" class="lab-input" placeholder="${escapeHtml(sigeaStatus?.suggestedPrefix || '[A1217_2]')}" autocomplete="off" />
                </label>
                <label class="lab-field">
                  <span>拉取格式</span>
                  <select id="lab-sigea-format" class="lab-input">
                    <option value="charx" selected>.charx 单卡包（推荐，体积小）</option>
                    <option value="png">.png 角色卡原图包</option>
                  </select>
                </label>
              </div>
            </div>
          </details>

          <div id="lab-sigea-progress" class="lab-progress-box" style="display:none;">
            <div id="lab-sigea-progress-text"></div>
            <div class="lab-progress-bar"><div id="lab-sigea-progress-fill" class="lab-progress-fill"></div></div>
            <button id="lab-sigea-switch-btn" type="button" class="lab-btn lab-btn-success" style="display:none;min-height:34px;font-size:12px;">切换到新版卡</button>
          </div>

          <div class="lab-divider"></div>
          <div class="lab-subhead">手机端打包上传电脑（标准 .stcapsule.json 备份）</div>
          <label class="lab-field">
            <span>选择要打包上传的角色卡</span>
            <select id="lab-upload-char-select" class="lab-input">${buildUploadCharOptionsHtml()}</select>
          </label>
          <label class="lab-switch">
            <input id="lab-upload-include-chats" type="checkbox" ${uploadIncludeChats ? 'checked' : ''} />
            <span>附带该角色卡的全部聊天记录（经 GZIP 压缩直传电脑）</span>
          </label>
          <button id="lab-sigea-upload-btn" type="button" class="lab-btn lab-btn-success">📤 一键打包当前卡上传电脑</button>
        </section>

        <section class="lab-card lab-ps-card" id="lab-ps-card-section">
          <div class="lab-card-title">🔄 手机一键备份换新与精简清理</div>
          <div class="lab-desc">全量冷备并把其他卡/独立书/预设更新进电脑归档库 ➔ 推最新 Sigea ➔ 迁全部聊天 ➔ 100% 校验后清理手机冗余（只留最新 Sigea + 主页展示卡塞拉菲娜）。</div>
          <label class="lab-switch">
            <input id="lab-ps-sw-rebuild" type="checkbox" ${phoneSyncRebuildIfChanged ? 'checked' : ''} />
            <span>电脑源码有改动时自动先重新打包</span>
          </label>
          <label class="lab-switch">
            <input id="lab-ps-sw-skip" type="checkbox" ${phoneSyncSkipPreview ? 'checked' : ''} />
            <span>跳过预检清单直接一键执行</span>
          </label>
          <button id="lab-ps-full-btn" type="button" class="lab-btn lab-btn-accent">🚀 一键备份换新（先看预检）</button>
          <div class="lab-ps-subgrid">
            <button id="lab-ps-backup-btn" type="button" class="lab-quick-btn">💾 仅全量备份</button>
            <button id="lab-ps-migrate-btn" type="button" class="lab-quick-btn">💬 仅迁聊新版</button>
            <button id="lab-ps-cleanup-btn" type="button" class="lab-quick-btn lab-btn-danger">🧹 仅安全清理</button>
          </div>
          <div id="lab-ps-preview-slot"></div>
          <div id="lab-ps-progress-slot"></div>
        </section>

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

  // Sigea Sync Controls
  dlg.querySelector('#lab-sigea-refresh-btn')?.addEventListener('click', () => {
    fetchSigeaStatus({ silent: true }).catch(() => {});
  });

  dlg.querySelector('#lab-sigea-pull-btn')?.addEventListener('click', () => {
    const fmt = dlg.querySelector('#lab-sigea-format')?.value || 'charx';
    pullLatestSigeaPackage({ format: fmt }).catch(() => {});
  });

  dlg.querySelector('#lab-sigea-build-pull-btn')?.addEventListener('click', () => {
    const fmt = dlg.querySelector('#lab-sigea-format')?.value || 'charx';
    const customPrefix = (dlg.querySelector('#lab-sigea-custom-prefix')?.value || '').trim();
    buildAndPullSigeaPackage({ prefix: customPrefix, format: fmt }).catch(() => {});
  });

  dlg.querySelector('#lab-sigea-switch-btn')?.addEventListener('click', async () => {
    const chid = sigeaProgress.importedChid;
    if (chid >= 0 && typeof getCtx()?.selectCharacterById === 'function') {
      try {
        await getCtx().selectCharacterById(String(chid));
        close();
      } catch {}
    }
  });

  dlg.querySelector('#lab-upload-char-select')?.addEventListener('change', (ev) => {
    uploadSelectedAvatar = ev.target.value || '';
  });

  dlg.querySelector('#lab-upload-include-chats')?.addEventListener('change', (ev) => {
    uploadIncludeChats = Boolean(ev.target.checked);
  });

  dlg.querySelector('#lab-sigea-upload-btn')?.addEventListener('click', () => {
    const selectedAv = dlg.querySelector('#lab-upload-char-select')?.value || '';
    const incChats = Boolean(dlg.querySelector('#lab-upload-include-chats')?.checked);
    packAndUploadPhoneCapsule({ avatar: selectedAv, includeChats: incChats }).catch(() => {});
  });

  // Phone Sync / Full Backup & Clean Replace Controls
  dlg.querySelector('#lab-ps-sw-rebuild')?.addEventListener('change', (ev) => {
    phoneSyncRebuildIfChanged = Boolean(ev.target.checked);
    writeBoolPref(LS_PSYNC_REBUILD_KEY, phoneSyncRebuildIfChanged);
  });
  dlg.querySelector('#lab-ps-sw-skip')?.addEventListener('change', (ev) => {
    phoneSyncSkipPreview = Boolean(ev.target.checked);
    writeBoolPref(LS_PSYNC_SKIP_KEY, phoneSyncSkipPreview);
    refreshUiState();
  });
  dlg.querySelector('#lab-ps-full-btn')?.addEventListener('click', () => {
    triggerPhoneSyncAction('full').catch(() => {});
  });
  dlg.querySelector('#lab-ps-backup-btn')?.addEventListener('click', () => {
    triggerPhoneSyncAction('backup').catch(() => {});
  });
  dlg.querySelector('#lab-ps-migrate-btn')?.addEventListener('click', () => {
    triggerPhoneSyncAction('migrate').catch(() => {});
  });
  dlg.querySelector('#lab-ps-cleanup-btn')?.addEventListener('click', () => {
    triggerPhoneSyncAction('cleanup').catch(() => {});
  });

  if (connState === 'connected') {
    fetchSigeaStatus({ silent: true }).catch(() => {});
    ensureBridgeHttpReady()
      .then(({ baseUrl, token }) => {
        const fetcher = origWindowFetch || window.fetch.bind(window);
        return fetcher(`${baseUrl}/api/sigea/phone-sync/job`, {
          headers: { 'X-Bridge-Token': token },
          cache: 'no-store',
        });
      })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.ok && d.job) applyIncomingPhoneSyncJob(d.job, { toastOnComplete: false });
      })
      .catch(() => {});
  }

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
        <b>📦 CN的Akria远控桥接</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <div class="lab-inline-row">
          <span id="lab-inline-pill" class="lab-pill lab-pill-idle">未连接</span>
          <button id="lab-open-drawer-btn" type="button" class="menu_button">打开桥接与同步中心</button>
        </div>
        <div class="lab-inline-actions">
          <button id="lab-inline-pull-sigea" type="button" class="lab-quick-btn">📥 拉取最新</button>
          <button id="lab-inline-build-sigea" type="button" class="lab-quick-btn lab-quick-btn-accent">⚡ 现打并拉</button>
          <button id="lab-inline-upload-sigea" type="button" class="lab-quick-btn lab-quick-btn-upload">📤 打包上传</button>
        </div>
        <button id="lab-inline-phone-sync" type="button" class="lab-inline-sync-btn">🔄 一键备份换新（只留最新 Sigea + 塞拉菲娜）</button>
        <div id="lab-inline-hint" class="lab-inline-hint">正在初始化…</div>
      </div>
    </div>
  `;
  host.appendChild(wrap);

  const bindInline = (selector, handler) => {
    const el = wrap.querySelector(selector);
    if (!el) return;
    el.addEventListener('click', handler);
    domCleanups.push(() => el.removeEventListener('click', handler));
  };

  bindInline('#lab-open-drawer-btn', () => openBridgeDrawer());
  bindInline('#lab-inline-pull-sigea', () => {
    pullLatestSigeaPackage({ format: 'charx' }).catch(() => {});
  });
  bindInline('#lab-inline-build-sigea', () => {
    buildAndPullSigeaPackage({ format: 'charx' }).catch(() => {});
  });
  bindInline('#lab-inline-upload-sigea', () => {
    packAndUploadPhoneCapsule({ includeChats: uploadIncludeChats }).catch(() => {});
  });
  bindInline('#lab-inline-phone-sync', () => {
    openBridgeDrawer();
    setTimeout(() => {
      document.getElementById('lab-ps-card-section')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      triggerPhoneSyncAction('full').catch(() => {});
    }, 60);
  });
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
          } else if (arg === 'pull' || arg === 'sigea') {
            pullLatestSigeaPackage({ format: 'charx' }).catch(() => {});
          } else if (arg === 'pack' || arg === 'build') {
            buildAndPullSigeaPackage({ format: 'charx' }).catch(() => {});
          } else if (arg === 'upload') {
            packAndUploadPhoneCapsule({ includeChats: true }).catch(() => {});
          } else if (arg === 'sync' || arg === 'clean') {
            openBridgeDrawer();
            setTimeout(() => triggerPhoneSyncAction('full').catch(() => {}), 60);
          } else {
            openBridgeDrawer();
          }
          return '';
        },
        helpString: '打开或控制 Luker × AGY 桥接中心（/ab | /ab sync | /ab pull | /ab pack | /ab upload | /ab reconnect | /ab disconnect）',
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
    pullLatestSigea: (opts) => pullLatestSigeaPackage(opts),
    buildAndPullSigea: (opts) => buildAndPullSigeaPackage(opts),
    packAndUploadCapsule: (opts) => packAndUploadPhoneCapsule(opts),
    previewPhoneSync: (mode) => previewPhoneSyncFromMobile(mode),
    startPhoneSync: (mode) => startPhoneSyncFromMobile(mode),
    refreshSigeaStatus: () => fetchSigeaStatus({ silent: false }),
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
      sigeaStatus,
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
