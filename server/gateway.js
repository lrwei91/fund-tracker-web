'use strict';
// gateway.js —— 上游 HTTP 网关，复刻 src-tauri/src/api/http.rs 的 Gateway/RequestSpec 语义。
//
// createGateway() -> { request(spec) }
//   spec = {
//     url,                       // 必填
//     method?,                   // 默认：有 body 时 POST，否则 GET
//     body?,                     // 字符串；给出即为请求体
//     headers?,                  // 对象，覆盖默认 UA/Referer（键名大小写不敏感）
//     em?,                       // 东财模式：默认缓存 TTL 改为 10s（显式 cacheTtl 优先）
//     cacheTtl?,                 // 秒，默认 5（em 时 10）；0 = 不写缓存（仍可读已有缓存，与 Rust 一致）
//     timeout?,                  // 秒，默认 10（每次尝试单独计时）
//     independentCircuit?,       // true 时不参与东财共享熔断（仍占信号量、仍受东财间隔与重试约束）
//     fastFallback?,             // 有实时备用源时，主源入队起限时 4 秒，网络限时 2 秒，只尝试一次
//     responseType?,             // 'json'（默认） | 'text' | 'gbk'
//     allowHost?,                // 显式放行的 host（可含回环/自定义端口）；此类请求不跟随重定向
//   }
//   成功返回 { status: 200, data }（data 按 responseType 解析：json 已解析、text 字符串、gbk 已解码）。
//   失败抛 Error，带 .code（规格错误码）、.retryable、.status（有上游 HTTP 状态时为数字，否则 null）、
//   .message（HTTP 错误固定为 "HTTP {status}"，与 Rust ApiError::with_status 一致）。
//
// 已实现策略（规格 §21）：host 白名单 28 个；provider 信号量 东财1/腾讯4/DeepQ2/其他3；
// 东财同 host 请求起点间隔 ≥1000+随机0–300ms；常规东财 GET 在 429/5xx/网络错误时最多重试 3 次（2/5/10 秒退避）；东财按 host 熔断（403 直接记 3 次，失败 ≥3 熔断 300s，半开单探测）；
// raw 缓存按方法/URL/body/请求头/放行策略隔离、上限 256 条/8MiB；在途请求合并；响应体上限 4MiB；固定 UA + 默认 Referer。
// 与 Rust 的已知差异：重定向跟随用 fetch 默认策略，未逐跳复检白名单（allowHost 请求不跟随，与凭据 client 一致）。

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';
const DEFAULT_REFERER = 'https://finance.eastmoney.com/';
const { setTimeout: delay } = require('node:timers/promises');
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RAW_CACHE_ENTRIES = 256;
const MAX_RAW_CACHE_BYTES = 8 * 1024 * 1024;

const ALLOWED_UPSTREAM_HOSTS = new Set([
  'sq.deepq.tech',
  'hq.sinajs.cn',
  'web.ifzq.gtimg.cn',
  'qt.gtimg.cn',
  'push2.eastmoney.com',
  'vip.stock.finance.sina.com.cn',
  'data.hexin.cn',
  'www.hkex.com.hk',
  'push2his.eastmoney.com',
  'searchapi.eastmoney.com',
  'dq.10jqka.com.cn',
  'emappdata.eastmoney.com',
  'push2ex.eastmoney.com',
  'www.cls.cn',
  'np-weblist.eastmoney.com',
  'flash-api.jin10.com',
  'search-api-web.eastmoney.com',
  'so.eastmoney.com',
  'datacenter-web.eastmoney.com',
  'www.szse.cn',
  'disc.static.szse.cn',
  'np-anotice-stock.eastmoney.com',
  'pdf.dfcfw.com',
  'query.sse.com.cn',
  'mobappconfig.securities.eastmoney.com',
  'dycalchis.eastmoney.com',
  'portfolio.lrwei91.cn',
]);

// policy.rs::error_code 的等价实现：返回 [code, retryable]。
function errorCodeFor(message, status) {
  let parsed = status != null ? status : null;
  if (parsed === null && typeof message === 'string' && message.startsWith('HTTP ')) {
    const token = message.slice(5).split(/\s+/)[0];
    const n = Number.parseInt(token, 10);
    if (Number.isInteger(n)) parsed = n;
  }
  if (parsed !== null) {
    if (parsed === 403) return ['forbidden', true];
    if (parsed === 429) return ['rate_limited', true];
    if (parsed >= 500 && parsed <= 599) return ['upstream_5xx', true];
    if (parsed >= 400 && parsed <= 499) return ['upstream_4xx', false];
    return ['upstream_error', true];
  }
  const msg = String(message || '');
  const lower = msg.toLowerCase();
  if (lower.includes('timeout') || msg.includes('超时')) return ['timeout', true];
  if (msg.includes('熔断') || lower.includes('circuit')) return ['circuit_open', true];
  if (msg.includes('为空') || lower.includes('empty')) return ['empty_data', true];
  if (
    lower.includes('json') ||
    lower.includes('eof') ||
    lower.includes('expected value') ||
    lower.includes('at line') ||
    msg.includes('解析') ||
    msg.includes('乱码')
  ) {
    return ['parse_error', true];
  }
  if (msg.includes('缺少') || msg.includes('无效') || msg.includes('非法')) {
    return ['invalid_input', false];
  }
  return ['upstream_error', true];
}

class GatewayError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'GatewayError';
    this.status = status != null ? status : null;
    const [code, retryable] = errorCodeFor(this.message, this.status);
    this.code = code;
    this.retryable = retryable;
  }
}

class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.queue = [];
  }
  async acquire(signal) {
    signal?.throwIfAborted();
    if (this.active < this.limit) { this.active += 1; return; }
    if (!signal) return new Promise((resolve) => this.queue.push(resolve));
    await new Promise((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        this.queue.splice(this.queue.indexOf(grant), 1);
        reject(new GatewayError('备用源切换等待超时'));
      };
      this.queue.push(grant);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
  release() {
    const next = this.queue.shift();
    if (next) next();
    else this.active -= 1;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function normalizeHost(host) {
  return String(host || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
}

// http.rs::validate_upstream_url 的等价实现，返回小写 host，失败抛 GatewayError。
function validateUpstreamUrl(raw, allowHost) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new GatewayError('上游地址无效');
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.username || parsed.password || parsed.hash) {
    throw new GatewayError('上游地址包含凭据或片段');
  }
  const allowed = allowHost ? String(allowHost).toLowerCase() : null;
  const hostBare = normalizeHost(host);
  if (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    isLoopbackHost(host) &&
    allowed !== null &&
    (allowed === host || allowed === hostBare)
  ) {
    return host;
  }
  if (parsed.protocol !== 'https:' || parsed.port) {
    throw new GatewayError('上游地址未通过 HTTPS 与端口策略');
  }
  const isIp =
    /^(\d{1,3}\.){3}\d{1,3}$/.test(hostBare) || hostBare.includes(':');
  if (isIp || !(ALLOWED_UPSTREAM_HOSTS.has(host) || allowed === host || allowed === hostBare)) {
    throw new GatewayError('上游地址未登记');
  }
  return host;
}

function providerOf(host, spec) {
  if (spec.em || host.endsWith('eastmoney.com')) return 'eastmoney';
  if (host.endsWith('gtimg.cn') || host.endsWith('qq.com')) return 'tencent';
  if (host === 'sq.deepq.tech') return 'deepq';
  return 'default';
}

function createGateway(options) {
  // 熔断时长可调：服务器部署默认由 server.js 传入更短的恢复时间（云 IP 被上游限流时恢复更快）。
  const CIRCUIT_OPEN_MS = (options && options.circuitOpenMs) || 300 * 1000;
  const semaphores = {
    eastmoney: new Semaphore(1),
    tencent: new Semaphore(4),
    deepq: new Semaphore(2),
    default: new Semaphore(3),
  };
  // host -> { failures, until(ms epoch|null), lastStarted(ms epoch|null), halfOpenProbe }
  const circuits = new Map();
  // key -> { fetchedAt, expiresAt, bytes(Buffer) }
  const rawCache = new Map();
  // key -> Promise<Buffer>
  const inflight = new Map();

  function circuitState(host) {
    let state = circuits.get(host);
    if (!state) {
      state = { slot: new Semaphore(1), failures: 0, until: null, lastStarted: null, halfOpenProbe: false };
      circuits.set(host, state);
    }
    return state;
  }

  function readCache(key) {
    const entry = rawCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      rawCache.delete(key);
      return null;
    }
    return entry.bytes;
  }

  function writeCache(key, bytes, ttlSeconds) {
    rawCache.set(key, {
      fetchedAt: Date.now(),
      expiresAt: Date.now() + ttlSeconds * 1000,
      bytes,
    });
    pruneCache();
  }

  function pruneCache() {
    const now = Date.now();
    for (const [key, entry] of rawCache) {
      if (entry.expiresAt <= now) rawCache.delete(key);
    }
    let total = 0;
    for (const entry of rawCache.values()) total += entry.bytes.length;
    while (rawCache.size > MAX_RAW_CACHE_ENTRIES || total > MAX_RAW_CACHE_BYTES) {
      let oldestKey = null;
      let oldestAt = Infinity;
      let oldestSize = 0;
      for (const [key, entry] of rawCache) {
        if (entry.fetchedAt < oldestAt) {
          oldestAt = entry.fetchedAt;
          oldestKey = key;
          oldestSize = entry.bytes.length;
        }
      }
      if (oldestKey === null) break;
      rawCache.delete(oldestKey);
      total -= oldestSize;
    }
  }

  async function fetchOnce(spec, deadline) {
    const headers = {
      'user-agent': BROWSER_USER_AGENT,
      referer: DEFAULT_REFERER,
    };
    if (spec.headers) {
      for (const [name, value] of Object.entries(spec.headers)) {
        headers[String(name).toLowerCase()] = String(value);
      }
    }
    const init = {
      method: spec.method,
      headers,
      redirect: spec.allowHost ? 'manual' : 'follow',
      signal: deadline || AbortSignal.timeout((spec.timeout != null ? spec.timeout : 10) * 1000),
    };
    if (spec.body != null) init.body = spec.body;
    const response = await fetch(spec.url, init);
    const status = response.status;
    if (status < 200 || status >= 300) {
      try {
        if (response.body) await response.body.cancel();
      } catch {
        /* ignore */
      }
      return { status, bytes: null };
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
      try {
        if (response.body) await response.body.cancel();
      } catch {
        /* ignore */
      }
      return { status, bytes: Buffer.alloc(0), tooBig: true };
    }
    const chunks = [];
    let length = 0;
    // content-length 可能缺失或只描述压缩体积，按实际解码字节限制读取。
    for await (const chunk of response.body || []) {
      length += chunk.length;
      if (length > MAX_RESPONSE_BYTES) return { status, bytes: null, tooBig: true };
      chunks.push(chunk);
    }
    return { status, bytes: Buffer.concat(chunks, length) };
  }

  function wrapTransportError(error) {
    if (error instanceof GatewayError) return error;
    if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return new GatewayError('请求超时（timeout）');
    }
    const cause = error && error.cause && error.cause.message ? error.cause.message : null;
    const message = cause || (error && error.message) || '网络请求失败';
    return new GatewayError(message);
  }

  async function perform(spec, key) {
    const host = spec.host;
    const provider = providerOf(host, spec);
    const semaphore = semaphores[provider];
    const ttl = spec.cacheTtl != null ? spec.cacheTtl : spec.em ? 10 : 5;
    // 同 host 的请求排队等待间隔；等待和退避期间让其他 host 使用供应商的网络槽。
    const circuit = provider === 'eastmoney' ? circuitState(host) : null;
    // 给共享域名的三个并发查询留出正常的限速间隔，单次联网仍限 2 秒。
    const deadlineMs = spec.fastFallback ? Date.now() + 4000 : 0;
    const deadline = deadlineMs ? AbortSignal.timeout(4000) : undefined;
    if (circuit) await circuit.slot.acquire(deadline);
    try {
      const sharedCircuit = provider === 'eastmoney' && !spec.independentCircuit;
      if (circuit) {
        const now = Date.now();
        if (sharedCircuit && circuit.until !== null && circuit.until > now) {
          throw new GatewayError('eastmoney 数据源熔断中');
        }
        if (sharedCircuit && circuit.until !== null && !deadline) {
          if (circuit.halfOpenProbe) {
            throw new GatewayError('eastmoney 数据源半开探测中');
          }
          circuit.halfOpenProbe = true;
        }
        if (circuit.lastStarted !== null) {
          const target = 1000 + Math.floor(Math.random() * 301);
          const wait = target - (Date.now() - circuit.lastStarted);
          if (wait > 0) await delay(wait, undefined, { signal: deadline });
        }
      }
      // 东财无 body 请求的重试退避（2026-12-03 用户批准）：push2 集群会间歇性整段
      // RST 本机出口、坏窗口持续数分钟，原 300ms 起步的短退避只会连撞；拉长为
      // 2s/5s/10s 递增（共 4 次尝试），提高坏窗口内单轮取数成功率。
      const EM_RETRY_DELAYS_MS = [2000, 5000, 10000];
      const attempts = !deadline && provider === 'eastmoney' && spec.body == null ? EM_RETRY_DELAYS_MS.length + 1 : 1;
      let last = new GatewayError('请求失败');
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          await semaphore.acquire(deadline);
          let result;
          try {
            if (circuit) circuit.lastStarted = Date.now();
            const networkDeadline = deadline
              ? AbortSignal.timeout(Math.max(1, Math.min(2000, deadlineMs - Date.now())))
              : undefined;
            result = await fetchOnce(spec, networkDeadline);
          } finally { semaphore.release(); }
          if (result.status >= 200 && result.status < 300) {
            if (result.tooBig) {
              last = new GatewayError('响应体超过大小限制');
              break;
            }
            if (sharedCircuit && circuit) {
              circuit.failures = 0;
              circuit.until = null;
              circuit.halfOpenProbe = false;
            }
            if (ttl > 0) writeCache(key, result.bytes, ttl);
            return result.bytes;
          }
          last = new GatewayError(`HTTP ${result.status}`, result.status);
          if (result.status !== 429 && result.status < 500) break;
        } catch (error) {
          last = wrapTransportError(error);
        }
        if (attempt + 1 < attempts) {
          await sleep(provider === 'eastmoney' && spec.body == null
            ? EM_RETRY_DELAYS_MS[attempt] + Math.floor(Math.random() * 200)
            : 300 * 2 ** attempt + Math.floor(Math.random() * 100));
        }
      }
      if (sharedCircuit && circuit && (!deadline || last.status === 403)) {
        circuit.halfOpenProbe = false;
        if (last.status === 403) {
          circuit.failures = 3;
        } else if (last.status === null || last.status === 429 || last.status >= 500) {
          circuit.failures += 1;
        } else {
          circuit.failures = 0;
        }
        if (circuit.failures >= 3) {
          circuit.until = Date.now() + CIRCUIT_OPEN_MS;
        }
      }
      throw last;
    } finally {
      if (circuit) circuit.slot.release();
    }
  }

  async function bytes(spec, key) {
    const cached = readCache(key);
    if (cached !== null) return cached;
    // 成功的原始响应可共用，等待策略不同的调用不能共用在途 Promise。
    const workKey = spec.fastFallback ? 'fast:' + key : key;
    let work = inflight.get(workKey);
    if (!work) {
      work = perform(spec, key);
      inflight.set(workKey, work);
      const cleanup = () => {
        if (inflight.get(workKey) === work) inflight.delete(workKey);
      };
      work.then(cleanup, cleanup);
    }
    return work;
  }

  // TextDecoder 无解码状态（未启用 stream 模式），模块级复用，避免每请求重建。
  const GBK_DECODER = new TextDecoder('gbk');
  const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });
  const UTF8_DECODER = new TextDecoder('utf-8');

  async function request(spec) {
    if (!spec || typeof spec.url !== 'string') {
      throw new GatewayError('上游地址无效');
    }
    const method = String(
      spec.method || (spec.body != null ? 'POST' : 'GET'),
    ).toUpperCase();
    const host = validateUpstreamUrl(spec.url, spec.allowHost);
    const normalized = { ...spec, method, host };
    const headers = Object.entries(spec.headers || {}).map(([name, value]) => [name.toLowerCase(), String(value)]).sort();
    const buffer = headers.some(([name]) => name === 'authorization' || name === 'cookie')
      ? await perform({ ...normalized, cacheTtl: 0 }, null)
      : await bytes(normalized, JSON.stringify([method, spec.url, spec.body ?? null, headers, spec.allowHost || null]));
    const responseType = spec.responseType || 'json';
    if (responseType === 'gbk') {
      return { status: 200, data: GBK_DECODER.decode(buffer) };
    }
    if (responseType === 'text') {
      try {
        return { status: 200, data: UTF8_STRICT_DECODER.decode(buffer) };
      } catch (error) {
        throw new GatewayError(error.message);
      }
    }
    try {
      return { status: 200, data: JSON.parse(UTF8_DECODER.decode(buffer)) };
    } catch (error) {
      const wrapped = new GatewayError(error.message);
      wrapped.code = 'parse_error';
      wrapped.retryable = true;
      throw wrapped;
    }
  }

  return { request };
}

module.exports = { createGateway, GatewayError, errorCodeFor };
