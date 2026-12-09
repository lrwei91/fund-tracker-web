'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { MarketArchive } = require('../server/archive');
const { MarketReview } = require('../server/review');
const { IntradayService } = require('../server/intraday');
const { PriceAlerts } = require('../server/alerts');
const { ConfigStore } = require('../server/store');
const { IndustryNews } = require('../server/industry-news');
const { createGateway } = require('../server/gateway');
const { Auth } = require('../server/auth');
const { encodedFile, encodingFor } = require('../server/static-assets');
const { brotliDecompressSync, gunzipSync } = require('node:zlib');

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fund-tracker-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('压缩协商、并发复用和版本切换后返回的文件内容', async (t) => {
  assert.equal(encodingFor('gzip;q=1, br;q=0'), 'gzip');
  assert.equal(encodingFor('identity, br;q=0.1'), '');
  assert.equal(encodingFor('br;q=0, gzip;q=0'), '');
  const file = path.join(temporaryDir(t), 'asset.css');
  fs.writeFileSync(file, 'old');
  const [a,b] = await Promise.all([encodedFile(file, 'first', 'br'), encodedFile(file, 'first', 'br')]);
  assert.equal(a, b);
  assert.equal(brotliDecompressSync(a.data).toString(), 'old');
  fs.writeFileSync(file, 'new');
  assert.equal(gunzipSync((await encodedFile(file, 'second', 'gzip')).data).toString(), 'new');
});

test('存档摘要识别外部替换和删除，历史复盘只使用当时可见的数据', async (t) => {
  const dataDir = temporaryDir(t);
  const archive = new MarketArchive({ dataDir });
  const review = new MarketReview({ dataDir, archive });
  const record = { date: '2026-12-07', pools: { zt: [] }, summary: { ztCount: 0 } };
  archive._writeDay(record);
  archive._writeDay({ ...record, date: '2026-12-08' });
  assert.equal(archive.getDayInfo(record.date).complete, false);
  new MarketArchive({ dataDir })._writeDay({ ...record, complete: true });
  assert.equal(archive.getDayInfo(record.date).complete, true);
  const board = review.board(record.date);
  assert.deepEqual(board.themeDates, [record.date]);
  assert.equal(board.historyDays, 1);
  assert.equal(board.dates.length, 2);
  fs.unlinkSync(archive._file(record.date));
  assert.equal(archive.getDayInfo(record.date), null);
});

test('盘中异动保序、封顶和去重，写盘失败后重试同一批', async (t) => {
  const dataDir = temporaryDir(t);
  const service = new IntradayService({ dataDir });
  t.mock.method(Date, 'now', () => Date.parse('2026-12-09T02:00:00Z'));
  const codes = Array.from({ length: 240 }, (_, i) => String(600000 + i));
  service._monitorCodes = () => codes;
  service._quotesFor = async () => Object.fromEntries(codes.map(code => [code, {priceValue: 11, change: 1, changePercent: 10}]));
  const original = service._writeJson.bind(service);
  let writes = 0;
  service._writeJson = (...args) => {
    if (++writes === 1) throw new Error('disk full');
    original(...args);
  };
  await assert.rejects(service._poll(), /disk full/);
  await service._poll();
  await service._poll();
  assert.equal(writes, 2);
  const rows = new IntradayService({ dataDir })._loadEvents('2026-12-09');
  assert.deepEqual(rows.map(r => r.code), codes.slice(-200).reverse());
});

test('提醒保存失败不改变存储，原有设置仍可从文件恢复', (t) => {
  const file = path.join(temporaryDir(t), 'config.json');
  const store = new ConfigStore(file);
  const alerts = new PriceAlerts({stores: {get: () => store}});
  const query = {op: 'save', rule: JSON.stringify({code: '600000', conditions: [{field: 'price',op: '>',value: 1}]})};
  const rule = alerts.handle(query, 'tester').data.rules[0];
  store._persist = () => { throw new Error('disk full'); };
  assert.equal(alerts.handle({op:'toggle', id: rule.id}, 'tester').success, false);
  assert.equal(alerts.handle({}, 'tester').data.rules[0].enabled, true);
  assert.deepEqual(store.load(), new ConfigStore(file).load());
});

test('会话关联已开通用户，退出后立即失效', (t) => {
  const auth = new Auth(path.join(temporaryDir(t), 'auth.json'));
  auth.addUser('tester');
  const token = auth.login('tester');
  assert.equal(auth.sessionUser(token), 'tester');
  auth.logout(token);
  assert.equal(auth.sessionUser(token), null);
  assert.throws(() => auth.login('unregistered'));
});

test('网关限制流式响应，公开请求按头区分缓存', async (t) => {
  let calls = 0;
  t.mock.method(global, 'fetch', async (_, init) => {
    calls++;
    if (init.headers.accept === 'large') return new Response(new Uint8Array(4 * 1024 * 1024 + 1));
    return new Response(JSON.stringify({accept: init.headers.accept}));
  });
  const gw = createGateway();
  const spec = {url: 'https://qt.gtimg.cn/sample', headers: {accept:'one'}};
  await Promise.all([gw.request(spec), gw.request(spec)]);
  assert.equal(calls, 1);
  assert.equal((await gw.request({...spec, headers:{accept:'two'}})).data.accept, 'two');
  await assert.rejects(gw.request({...spec, headers:{accept:'large'}}), /大小限制/);
});

test('全部 RSS 源失败时仍保留上次成功的资讯和时间', async (t) => {
  const news = new IndustryNews({dataDir:temporaryDir(t)});
  const previous = {items:[], fetchedAt:'2026-12-01T00:00:00Z'};
  news._writeJson('items.json', previous);
  news._fetchSource = async () => { throw new Error('offline'); };
  assert.equal((await news.handle({action:'refresh'})).success, false);
  assert.deepEqual(news.items(), previous);
});

test('热榜行情补全失败时保留东财排名和实际来源', async () => {
  const { createDataRoutes } = require('../server/routes-data');
  const mockGateway = { async request({ url }) {
    const host = new URL(url).hostname;
    if (host === 'emappdata.eastmoney.com') return {data:{data:[{sc:'SH600000', rk:1, hisRc:2}]}};
    if (host === 'push2.eastmoney.com') throw new Error('上游暂不可用');
    assert.equal(host, 'qt.gtimg.cn');
    const fields = Array(33).fill('');
    fields[1] = '样本';
    fields[3] = '10.50';
    fields[32] = '1.2';
    return {data:'v_sh600000="' + fields.join('~') + '";'};
  }};
  const result = await createDataRoutes(mockGateway).handle('/hot-rank', {source:'em'});
  assert.deepEqual(result.data.items, [{rank:1, code:'600000', name:'样本', price:10.5, pct:1.2, rankChg:2}]);
  assert.equal(result.meta.degraded, true);
  assert.equal(result.meta.sources.quotes.actual, 'tencent');
});


test('损坏的用户配置保留原文件', (t) => {
  const file = path.join(temporaryDir(t), 'auth.json');
  fs.writeFileSync(file, '{');
  assert.throws(() => new Auth(file), /用户配置读取失败/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
});

test('混合新旧行情分批返回时，仅用新数据计算持仓', async () => {
  const codes = Array.from({ length: 51 }, (_, index) => String(600000 + index));
  let combined;
  const window = {
    AppState: {}, AppUtils: {},
    AppWatchlist: {
      getAllWatchCodes: () => codes,
      applyWatchQuoteBatch: (value) => { combined = value; },
    },
    AppDataClient: {
      fetchData: async (_, query) => ({
        success: true, data: Object.fromEntries(query.codes.split(',').map(code => [code, { priceValue: 10 }])),
        meta: { stale: query.codes.includes(',') },
      }),
    },
  };
  const document = {
    visibilityState: 'visible', addEventListener() {}, getElementById: () => null,
    body: { classList: { toggle() {} } },
  };
  const vm = require('node:vm');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../web/modules/refresh-coordinator.js'), 'utf8'), { window, document });
  await window.AppRefreshCoordinator.refreshMain();
  assert.equal(combined.success, true);
  assert.equal(combined.meta.degraded, true);
  assert.equal(combined.meta.stale, true);
  assert.deepEqual(Object.keys(combined.data), [codes[50]]);
});

test('带端口的本地 AI 服务可按配置调用，模型返回由原校验管线处理', async (t) => {
  const { AiService } = require('../server/ai');
  const store = { dataValue: () => ({ baseUrl: 'http://127.0.0.1:18111/v1', model: 'test-model' }) };
  const ai = new AiService({ dataDir: temporaryDir(t), getStore: () => store, gateway: createGateway() });
  ai._secret = () => 'test-placeholder';
  t.mock.method(global, 'fetch', async (url) => {
    assert.equal(url, 'http://127.0.0.1:18111/v1/chat/completions');
    return Response.json({ choices: [{ message: { content: 'mock response' } }] });
  });
  assert.deepEqual(await ai.modelRequest('prompt', {}, 100, store), {raw:'mock response',model:'test-model'});
});

test('东财同域限速时其他域名可前进，同时只有一个上游请求', async (t) => {
  const events = [];
  let active = 0;
  let peak = 0;
  t.mock.method(global, 'fetch', async (url) => {
    events.push({ path: new URL(url).pathname, time: performance.now() });
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
    return Response.json({ok:true});
  });
  const gateway = createGateway();
  await Promise.all([
    'https://push2ex.eastmoney.com/first',
    'https://push2ex.eastmoney.com/second',
    'https://search-api-web.eastmoney.com/other',
  ].map(url => gateway.request({url})));
  assert.equal(peak, 1);
  assert.deepEqual(events.map(event => event.path), ['/first', '/other', '/second']);
  assert(events[2].time - events[0].time >= 995);
});

test('雷达强刷等待期间显示带时间的旧结果，新结果就绪后替换', async () => {
  const list = { innerHTML:'', querySelectorAll: () => [] };
  const time = { textContent:'' };
  let finish;
  const day = '2026-12-09';
  const data = { generatedAt:day + 'T02:00:00Z', items:[] };
  const window = {
    AppState:{KEYS:{}}, AppUtils:{getShanghaiDateKey:() => day, formatShanghaiTime:() => '10:01:00', escapeHtml:String},
    AppCache:{readJson:() => ({date:day,data,updatedAt:Date.now()}), writeJson() {}},
    AppDataClient:{fetch:() => new Promise(resolve => {finish = resolve;})},
  };
  const document = {getElementById:id => id.endsWith('update-time') ? time : list};
  require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname,'../web/modules/render-signals.js'),'utf8'),{window,document});
  const work = window.AppSignals.loadOpportunityRadarData(true);
  assert.match(time.textContent, /缓存.*10:00:00.*正在更新/);
  finish({ok:true, json:async () => ({success:true,data:{...data,generatedAt:day+'T02:01:00Z'}})});
  await work;
  assert.match(time.textContent, /更新.*10:01:00/);
  assert.doesNotMatch(time.textContent, /缓存/);
});

test('雷达切换备用源不会等待常规请求的长重试，成功响应仍共享缓存', async (t) => {
  let finish;
  let calls = 0;
  t.mock.method(global, 'fetch', async () => {
    calls++;
    await new Promise(resolve => { finish = resolve; });
    return Response.json({ value: 1 });
  });
  const gateway = createGateway();
  const url = 'https://push2.eastmoney.com/quote';
  const normal = gateway.request({ url });
  await new Promise(resolve => setImmediate(resolve));
  const guard = setTimeout(() => finish(), 8000);
  try {
    await assert.rejects(gateway.request({ url, fastFallback: true }), /超时/);
    assert.equal(calls, 1);
  } finally {
    clearTimeout(guard);
    finish();
  }
  await normal;
  assert.deepEqual((await gateway.request({ url, fastFallback: true })).data, { value: 1 });
  assert.equal(calls, 1);
});
