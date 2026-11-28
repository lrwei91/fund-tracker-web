'use strict';
// 外部模型生成入口（Muse 侧定时任务调用）：模型内容由调用方（Muse）产出，
// 本脚本只负责把内容送进项目自身的生成管线——校验、数字核对、落盘、验证登记
// 全部走 IndustryNews.buildDigest / MarketReview.generate 的原有逻辑，不另起口径。
//
// 用法（DATA_DIR 须与服务一致）：
//   node gen-external.js digest <payload.json>
//     payload: {"sectors": {"<赛道key>": {"points": [...], "translations": {...}}}}
//   node gen-external.js review-facts <YYYY-MM-DD>
//     输出该日复盘资料包 JSON（供外部模型据此撰写，数字只许出自此包）
//   node gen-external.js review <YYYY-MM-DD> <payload.json>
//     payload: {"sections": {"emotion": "...", ...}, "tomorrow": {"stance": "中性", "conditions": [...]}}
//
// 生成内容统一标注 model=Muse。服务端自动调用原模型服务已默认关闭
// （STOCKWEB_AI_AUTO=1 可恢复），本脚本是现行生成通道。
try { require('dns').setDefaultResultOrder('ipv4first'); } catch { /* ignore */ }
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MODEL_NAME = 'Muse';

async function runDigest(payloadFile) {
  const { IndustryNews } = require('./industry-news');
  const payload = JSON.parse(fs.readFileSync(payloadFile, 'utf8'));
  const sectors = payload.sectors || {};
  const inn = new IndustryNews({ dataDir: DATA_DIR, ai: null });
  const caller = async (prompt, facts) => {
    const v = sectors[facts.sector.key];
    if (v == null) return JSON.stringify({ points: [], translations: {} });
    return typeof v === 'string' ? v : JSON.stringify(v);
  };
  const digest = await inn.buildDigest(caller);
  digest.model = MODEL_NAME;
  inn._writeJson('digest.json', digest);
  console.log(JSON.stringify({ ok: true, generatedAt: digest.generatedAt, failedSectors: digest.failedSectors }));
}

function buildReviewStack(rawPayload) {
  const { createGateway } = require('./gateway');
  const { createDataRoutes } = require('./routes-data');
  const { MarketArchive } = require('./archive');
  const { IntradayService } = require('./intraday');
  const { MarketReview } = require('./review');
  const gateway = createGateway({ circuitOpenMs: 60 * 1000 });
  const dataRoutes = createDataRoutes(gateway);
  const internals = dataRoutes ? dataRoutes.internals : null;
  const archive = new MarketArchive({ dataDir: DATA_DIR, internals });
  const intraday = new IntradayService({ dataDir: DATA_DIR, stores: null, internals, archive, getQuotes: null });
  const stubAi = {
    acquireManual: async () => () => {},
    tryAutomatic: () => () => {},
    modelRequest: async () => ({ raw: rawPayload, model: MODEL_NAME }),
  };
  const getSnapshots = (d) => { try { return intraday.snapshots(d); } catch { return { slots: [] }; } };
  return new MarketReview({ dataDir: DATA_DIR, ai: stubAi, internals, archive, getSnapshots });
}

async function runReviewFacts(date) {
  const review = buildReviewStack('{}');
  const { facts } = await review._facts(date);
  console.log(JSON.stringify(facts));
}

async function runReview(date, payloadFile) {
  const raw = fs.readFileSync(payloadFile, 'utf8');
  JSON.parse(raw); // 先校验 payload 本身是合法 JSON，错误尽早暴露
  const review = buildReviewStack(raw);
  const report = await review.generate(date, { automatic: false });
  if (!report) throw new Error('生成被跳过（模型忙）');
  console.log(JSON.stringify({
    ok: true, date: report.date, generatedAt: report.generatedAt,
    unverified: report.numbers.unverified, tomorrow: report.tomorrow,
  }));
}

(async () => {
  const [mode, a1, a2] = process.argv.slice(2);
  if (mode === 'digest' && a1) await runDigest(a1);
  else if (mode === 'review-facts' && a1) await runReviewFacts(a1);
  else if (mode === 'review' && a1 && a2) await runReview(a1, a2);
  else {
    console.error('用法: node gen-external.js digest <payload.json> | review-facts <date> | review <date> <payload.json>');
    process.exit(2);
  }
})().catch((e) => {
  console.error(JSON.stringify({ ok: false, message: String(e && e.message || e) }));
  process.exit(1);
});
