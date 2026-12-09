'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

test('HTTP 雷达合并并发刷新、回放新鲜和过期结果，每个请求独立追踪', {timeout:10000}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fund-http-'));
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({users:{tester:{}}, sessions:{}}));
  // 保留真实 HTTP、鉴权和缓存路径，只替换数据提供方，离线覆盖熔断分支。
  const fixture = [
    "let round = 0, fail = false;",
    "process.on('message', () => { fail = true; process.send('ready'); });",
    "require('./server/routes-data').createDataRoutes = () => ({",
    "  async handle() {",
    "    const current = ++round;",
    "    await new Promise(resolve => setTimeout(resolve, 100));",
    "    if (fail) return {success:false, errorCode:'upstream_error'};",
    "    return {success:true, data:{round:current, traceId:'source-trace'}};",
    "  }",
    "});",
    "const proto = require('node:http').Server.prototype;",
    "const listen = proto.listen;",
    "proto.listen = function (...args) {",
    "  this.once('listening', () => process.send(this.address().port));",
    "  return listen.apply(this,args);",
    "};",
    "require('./server/server');",
  ].join('\n');
  const child = spawn(process.execPath, ['-e', fixture], {
    cwd: path.join(__dirname, '..'),
    env: {...process.env, DATA_DIR:dir, PORT:'0', HOST:'127.0.0.1'},
    stdio: ['ignore','ignore','inherit','ipc'],
  });
  const exited = once(child,'exit');
  t.after(async () => {
    child.kill();
    await exited;
    fs.rmSync(dir, {recursive:true, force:true});
  });
  const [port] = await once(child, 'message');
  const base = 'http://127.0.0.1:' + port;
  const login = await fetch(base + '/api/auth/login', {method:'POST', body:JSON.stringify({username:'tester'})});
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function radar(cacheMode) {
    const response = await fetch(base + '/api/fetch', {
      method:'POST', headers:{cookie},
      body:JSON.stringify({path:'/opportunity-radar', options:{cacheMode}}),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const batch = await Promise.all(Array.from({length:8}, () => radar('bypass_fresh')));
  assert.deepEqual(batch.map(r => r.data.round), Array(8).fill(1));
  assert.equal(new Set(batch.map(r => r.traceId)).size, 8);
  assert(batch.every(r => r.data.traceId === 'source-trace'));
  assert.equal((await radar('normal')).data.round, 1);
  assert.equal((await radar('bypass_fresh')).data.round, 2);
  const ready = once(child,'message');
  child.send('offline');
  await ready;
  const stale = await radar('bypass_fresh');
  assert.equal(stale.data.round, 2);
  assert.equal(stale.meta.stale, true);
  assert.equal(stale.meta.degraded, true);

  const css = await fetch(base + '/styles.css', {headers:{'accept-encoding':'gzip'}});
  assert.equal(css.headers.get('content-encoding'), 'gzip');
  assert.equal(await css.text(), fs.readFileSync(path.join(__dirname, '../web/styles.css'),'utf8'));
  const validated = await fetch(base + '/styles.css', {headers:{'if-none-match':css.headers.get('etag')}});
  assert.equal(validated.status, 304);
  assert.equal(await validated.text(), '');
});
