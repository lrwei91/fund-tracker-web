'use strict';
const fs = require('node:fs/promises');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const cache = new Map();
const pending = new Map();
const MAX_BYTES = 8 * 1024 * 1024;
let cachedBytes = 0;

function encodingFor(header) {
  const weights = new Map();
  for (const token of String(header || '').toLowerCase().split(',')) {
    const [name, param] = token.trim().split(/\s*;\s*/);
    const q = param ? Number(param.replace(/^q=/, '')) : 1;
    weights.set(name, q >= 0 && q <= 1 ? q : 0);
  }
  const weight = (name) => weights.get(name) ?? weights.get('*') ?? 0;
  const best = weight('br') >= weight('gzip') ? 'br' : 'gzip';
  return weight(best) > 0 && weight(best) >= (weights.get('identity') ?? 0) ? best : '';
}

async function encodedFile(file, etag, encoding) {
  const key = JSON.stringify([file, etag, encoding]);
  if (cache.has(key)) return cache.get(key);
  if (pending.has(key)) return pending.get(key);
  const work = (async () => {
    const raw = await fs.readFile(file);
    let data;
    try {
      data = encoding === 'br'
        ? await brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
        : await gzip(raw);
    } catch { return { data: raw, encoding: '' }; }
    const entry = { data, encoding };
    if (data.length <= MAX_BYTES) {
      while (cache.size >= 256 || cachedBytes + data.length > MAX_BYTES) {
        const oldest = cache.keys().next().value;
        cachedBytes -= cache.get(oldest).data.length;
        cache.delete(oldest);
      }
      cache.set(key, entry);
      cachedBytes += data.length;
    }
    return entry;
  })();
  pending.set(key, work);
  try { return await work; } finally { pending.delete(key); }
}
module.exports = { encodingFor, encodedFile };
