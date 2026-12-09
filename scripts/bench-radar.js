'use strict';
// 从待测项目根目录运行一次冷请求。仅观测公开数据源，不读取用户数据目录。
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createGateway } = require(path.resolve('server/gateway'));
const { createDataRoutes } = require(path.resolve('server/routes-data'));

async function main() {
  const gateway = createGateway();
  const hosts = new Map();
  const started = performance.now();
  const routes = createDataRoutes({
    async request(spec) {
      const host = new URL(spec.url).hostname;
      const row = hosts.get(host) || { host, requests: 0, lastCompletionMs: 0 };
      hosts.set(host, row);
      row.requests++;
      try {
        return await gateway.request(spec);
      } finally {
        row.lastCompletionMs = Math.round(performance.now() - started);
      }
    },
  });
  const result = await routes.handle('/opportunity-radar', { limit: '8' });
  console.log(JSON.stringify({
    elapsedMs: Math.round(performance.now() - started),
    success: result.success, candidates: result.data?.items?.length ?? 0,
    fullCoverage: result.data?.items?.filter(item => item.coverage === 100).length ?? 0,
    providers: { quotes: result.meta?.sources?.hotRankEm?.quotes, sector: result.meta?.sources?.sector?.actual,
      fundFlow: result.meta?.sources?.fundFlow?.actual },
    degraded: result.meta?.degraded, sources: result.data?.sourceStatus,
    hosts: [...hosts.values()].sort((a, b) => a.lastCompletionMs - b.lastCompletionMs),
  }, null, 2));
  if (!result.success) process.exitCode = 1;
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
