'use strict';
// 从待测版本的项目根目录运行此脚本。只用隔离数据，不调用远端行情接口。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:net');

const root = process.cwd();
const { MarketArchive } = require(path.join(root, 'server/archive'));
const { MarketReview } = require(path.join(root, 'server/review'));
const { IntradayService } = require(path.join(root, 'server/intraday'));

async function measure(label, run) {
  await run();
  const times = [];
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  console.log(`${label}: median=${times[10].toFixed(3)} ms, p95=${times[19].toFixed(3)} ms`);
}

async function measureStatic(dataDir) {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const srv = spawn(process.execPath, ['server/server.js'], {
    env: { ...process.env, DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(srv, 'exit');
  try {
    await Promise.race([once(srv.stdout, 'data'), exited.then(() => { throw new Error('服务启动失败'); })]);
    const css = fs.readFileSync('web/styles.css', 'utf8');
    await measure('styles.css / Brotli HTTP', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/styles.css`, { headers: { 'accept-encoding': 'br' } });
      assert.equal(response.headers.get('content-encoding'), 'br');
      assert.equal(await response.text(), css);
    });
  } finally {
    srv.kill();
    await exited;
  }
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fund-bench-'));
  const realNow = Date.now;
  try {
    await measureStatic(dataDir);
    const archive = new MarketArchive({ dataDir });
    const review = new MarketReview({ dataDir, archive });
    const rows = Array.from({ length: 100 }, (_, i) => ({
      code: String(600000 + i), name: '样本', industry: '行业', limitDays: 1,
      breakTimes: 0, firstSeal: '09:35:00', sealFund: 100000,
    }));
    for (let i = 0; i < 120; i++) {
      const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      archive._writeDay({ date, complete: true, missing: [], capturedAt: date,
        pools: { zt: rows, zb: rows, dt: rows, yzt: rows }, summary: { maxHeight: 1, ztCount: 100 } });
    }
    await measure('120 日存档列表', async () => assert.equal((await archive.handle({ days: 120 })).data.count, 120));
    await measure('120 日复盘看板', () => assert.equal(review.board().historyDays, 120));

    const service = new IntradayService({ dataDir });
    const codes = Array.from({ length: 240 }, (_, i) => String(600000 + i));
    const quotes = Object.fromEntries(codes.map(code => [code, { priceValue: 11, change: 1, changePercent: 10, name: code }]));
    service._monitorCodes = () => codes;
    service._quotesFor = async () => quotes;
    Date.now = () => Date.parse('2026-12-09T02:00:00Z');
    const write = service._writeJson.bind(service);
    let writes;
    service._writeJson = (...args) => { writes++; write(...args); };
    await measure('240 只股票单轮异动', async () => {
      service.atLimit.clear();
      service.lastEventAt.clear();
      service.eventsDay = '2026-12-09';
      service.events = [];
      writes = 0;
      await service._poll();
      assert.equal(service.events.length, 200);
    });
    console.log(`每轮异动写盘 ${writes} 次`);
  } finally {
    Date.now = realNow;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
