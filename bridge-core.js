// Pure helper utilities for Luker × AGY Bridge (browser + Node testable)

export const LUKER_MAX_SAFE_CHAT_BYTES = 120;
const FRONT_PREFIX_RE = /^(?:【[^】]{1,32}】|\[[^\]]{1,32}\])\s*/;

export function utf8ByteLength(str) {
  const text = String(str ?? '');
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatShortDateTime(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (v) => String(v).padStart(2, '0');
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return sameDay ? `今天 ${hm}` : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

export function extractLeadingPrefix(name) {
  const m = String(name || '').trim().match(FRONT_PREFIX_RE);
  return m ? m[0].trim() : '';
}

export function findInstalledSigeaCards(characters = []) {
  if (!Array.isArray(characters)) return [];
  const out = [];
  for (let i = 0; i < characters.length; i++) {
    const c = characters[i];
    if (!c || !c.avatar) continue;
    const name = String(c.name || c.avatar.replace(/\.(png|charx)$/i, ''));
    const avatar = String(c.avatar);
    const mf = c.data?.extensions?.st_capsule_manifest;
    const isSigea =
      /🧛|sigea/i.test(`${name} ${avatar}`) ||
      Boolean(mf?.primary_worldbook && /sigea/i.test(mf.primary_worldbook));
    if (!isSigea) continue;
    out.push({
      index: i,
      avatar,
      name,
      prefix: mf?.prefix || extractLeadingPrefix(name) || extractLeadingPrefix(avatar),
      dateAdded: c.date_added || 0,
    });
  }
  out.sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0) || b.index - a.index);
  return out;
}

export function uint8ArrayToBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== 'undefined' && typeof btoa === 'undefined') {
    return Buffer.from(u8).toString('base64');
  }
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < u8.length; i += chunkSize) {
    const slice = u8.subarray(i, Math.min(i + chunkSize, u8.length));
    parts.push(String.fromCharCode.apply(null, slice));
  }
  return btoa(parts.join(''));
}

export function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let withScheme = s;
  if (!/^https?:\/\//i.test(withScheme) && !/^wss?:\/\//i.test(withScheme)) {
    withScheme = `http://${withScheme}`;
  }
  if (/^wss?:\/\//i.test(withScheme)) {
    withScheme = withScheme.replace(/^ws/i, 'http');
  }
  return withScheme.replace(/\/+$/, '');
}

export function toWebSocketUrl(baseHttpUrl, queryParams = {}) {
  const normalized = normalizeBaseUrl(baseHttpUrl);
  if (!normalized) return '';
  const wsBase = normalized.replace(/^http/i, 'ws');
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(queryParams)) {
    if (v !== undefined && v !== null && String(v) !== '') {
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return `${wsBase}/ws${qs ? `?${qs}` : ''}`;
}

function decodeBase64UrlToUtf8(b64url) {
  const norm = String(b64url || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (norm.length % 4)) % 4;
  const padded = norm + '='.repeat(padLen);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(padded, 'base64').toString('utf8');
  }
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function parsePairingCode(rawInput) {
  const text = String(rawInput || '').trim();
  if (!text) throw new Error('配对码不能为空');

  let obj = null;
  if (text.startsWith('luker-bridge://')) {
    const encoded = text.slice('luker-bridge://'.length).trim();
    const decoded = decodeBase64UrlToUtf8(encoded);
    obj = JSON.parse(decoded);
  } else if (text.startsWith('{')) {
    obj = JSON.parse(text);
  } else {
    throw new Error('无效的配对码格式（应以 luker-bridge:// 开头）');
  }

  if (!obj || typeof obj !== 'object') {
    throw new Error('配对码内容损坏');
  }
  const lanUrl = normalizeBaseUrl(obj.lanUrl || '');
  const remoteUrl = normalizeBaseUrl(obj.remoteUrl || '');
  const token = String(obj.token || '').trim();
  if (!token) throw new Error('配对码中缺少 token');
  if (!lanUrl && !remoteUrl) throw new Error('配对码中缺少服务端地址');

  return { lanUrl, remoteUrl, token };
}

export async function probeSingleEndpoint(baseUrl, timeoutMs = 2000, fetchImpl = globalThis.fetch) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) {
    return { ok: false, url: '', latencyMs: 0, error: '未配置地址' };
  }
  const start = Date.now();
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const resp = await fetchImpl(`${normalized}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: ctrl?.signal,
    });
    const latencyMs = Date.now() - start;
    if (!resp.ok) {
      return { ok: false, url: normalized, latencyMs, error: `HTTP ${resp.status}` };
    }
    const data = await resp.json().catch(() => null);
    if (!data || data.service !== 'luker-agy-bridge') {
      return { ok: false, url: normalized, latencyMs, error: '目标不是 luker-agy-bridge 服务' };
    }
    return { ok: true, url: normalized, latencyMs, info: data };
  } catch (err) {
    return {
      ok: false,
      url: normalized,
      latencyMs: Date.now() - start,
      error: err?.name === 'AbortError' ? `连接超时 (${timeoutMs}ms)` : (err?.message || String(err)),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Dual-endpoint LAN-first auto-failover router.
 * - routeMode === 'lan'    -> only probe lanUrl
 * - routeMode === 'remote' -> only probe remoteUrl
 * - routeMode === 'auto'   -> probe lanUrl first (fast 1800ms timeout), fall back to remoteUrl (3500ms)
 */
export async function selectBestEndpoint(settings, fetchImpl = globalThis.fetch) {
  const mode = settings?.routeMode || 'auto';
  const lanUrl = normalizeBaseUrl(settings?.lanUrl || '');
  const remoteUrl = normalizeBaseUrl(settings?.remoteUrl || '');

  const attempts = [];
  if (mode === 'lan') {
    if (!lanUrl) return { ok: false, error: '未配置局域网地址', attempts };
    const r = await probeSingleEndpoint(lanUrl, 2500, fetchImpl);
    attempts.push({ routeKind: 'lan', ...r });
    return r.ok ? { ok: true, routeKind: 'lan', ...r, attempts } : { ok: false, error: r.error, attempts };
  }

  if (mode === 'remote') {
    if (!remoteUrl) return { ok: false, error: '未配置远程组网地址', attempts };
    const r = await probeSingleEndpoint(remoteUrl, 4000, fetchImpl);
    attempts.push({ routeKind: 'remote', ...r });
    return r.ok ? { ok: true, routeKind: 'remote', ...r, attempts } : { ok: false, error: r.error, attempts };
  }

  // auto mode: LAN first, seamless fallback to remoteUrl if configured
  if (lanUrl) {
    const lanRes = await probeSingleEndpoint(lanUrl, remoteUrl ? 1800 : 2800, fetchImpl);
    attempts.push({ routeKind: 'lan', ...lanRes });
    if (lanRes.ok) {
      return { ok: true, routeKind: 'lan', ...lanRes, attempts };
    }
  }
  if (remoteUrl) {
    const remoteRes = await probeSingleEndpoint(remoteUrl, 3800, fetchImpl);
    attempts.push({ routeKind: 'remote', ...remoteRes });
    if (remoteRes.ok) {
      return { ok: true, routeKind: 'remote', ...remoteRes, attempts };
    }
  }

  const summary = attempts.length
    ? attempts.map((a) => `${a.routeKind}:${a.error}`).join(' | ')
    : '请先填写局域网或远程服务端地址';
  return { ok: false, error: summary, attempts };
}

export function safeSerialize(value, maxDepth = 5, maxArray = 200, maxKeys = 120) {
  const seen = new WeakSet();

  function walk(val, depth) {
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t === 'boolean' || t === 'number') return Number.isFinite(val) ? val : String(val);
    if (t === 'string') return val.length > 20000 ? `${val.slice(0, 20000)}…[truncated:${val.length}]` : val;
    if (t === 'bigint') return `${val.toString()}n`;
    if (t === 'symbol') return val.toString();
    if (t === 'function') return `[Function ${val.name || 'anonymous'}]`;

    if (val instanceof Error) {
      return {
        __type: 'Error',
        name: val.name,
        message: val.message,
        stack: val.stack || '',
      };
    }

    if (typeof Element !== 'undefined' && val instanceof Element) {
      const cls = typeof val.className === 'string' ? val.className.trim() : '';
      return `[Element <${val.tagName.toLowerCase()}${val.id ? `#${val.id}` : ''}${cls ? `.${cls.split(/\s+/).slice(0, 3).join('.')}` : ''}>]`;
    }

    if (depth >= maxDepth) {
      return Array.isArray(val) ? `[Array(${val.length})]` : `[Object]`;
    }

    if (seen.has(val)) return '[Circular]';
    seen.add(val);

    if (Array.isArray(val)) {
      const out = [];
      const lim = Math.min(val.length, maxArray);
      for (let i = 0; i < lim; i++) {
        out.push(walk(val[i], depth + 1));
      }
      if (val.length > lim) out.push(`…[+${val.length - lim} more items]`);
      return out;
    }

    if (val instanceof Map) {
      const out = {};
      let i = 0;
      for (const [k, v] of val.entries()) {
        if (i++ >= maxKeys) break;
        out[String(k)] = walk(v, depth + 1);
      }
      return { __type: 'Map', size: val.size, entries: out };
    }

    if (val instanceof Set) {
      return { __type: 'Set', size: val.size, values: walk([...val].slice(0, maxArray), depth + 1) };
    }

    const out = {};
    const keys = Object.keys(val);
    const lim = Math.min(keys.length, maxKeys);
    for (let i = 0; i < lim; i++) {
      const k = keys[i];
      try {
        out[k] = walk(val[k], depth + 1);
      } catch (err) {
        out[k] = `[Unreadable: ${err?.message || 'error'}]`;
      }
    }
    if (keys.length > lim) {
      out.__truncatedKeys = keys.length - lim;
    }
    return out;
  }

  return walk(value, 0);
}
