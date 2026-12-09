<div align="center">

# 恭喜发财 · Web 版

自托管的 A 股盯盘台：行情、板块、资讯、AI 研究报告与价格提醒收在一个浏览器页面里，服务端 7×24 常驻，关掉页面提醒照常触发。

桌面版（Tauri + Rust）的 Web 移植 —— 前端复用原 `app/` 界面，后端用零依赖 Node.js 提供行情网关、存储与提醒服务。

![last commit](https://img.shields.io/github/last-commit/lrwei91/fund-tracker-web)
![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)
![dependencies](https://img.shields.io/badge/dependencies-0-blue)
![license](https://img.shields.io/badge/license-unstated-lightgrey)

<sub>仓库名 <code>fund-tracker-web</code> · 应用名沿用桌面版的「恭喜发财」</sub>

</div>

> **定位**：以用户名区分用户的多用户盯盘台（无密码、无注册流程，用户名白名单开通）。公共行情数据共享；持仓、自选、设置、研究历史与价格提醒按用户隔离存放，配置与凭据落在本机 `DATA_DIR`。

[功能](#功能) · [架构](#架构) · [快速开始](#快速开始) · [配置](#配置) · [部署](#部署) · [接口](#接口) · [与桌面版的差异](#与桌面版的差异) · [已知问题](#已知问题) · [FAQ](#faq) · [许可证](#许可证)

## 功能

| 分区 | 能力 |
|------|------|
| 盯盘 | 持仓与自选分组（含成本、备注）、个股详情多标签、自定义指数 |
| 市场 | 指数行情、资金流（今日/5日/10日 × 行业/概念/地域）、板块轮动、市场热度（合并榜，页面作为单一数据源呈现、不标注组成，合并口径见 API-SPEC）、行业全景融合视图（列表 ↔ 热力图共用一次取数）；原打板情绪视图已移除（复盘页已有情绪读数与连板天梯）；盘中异动与自选指数已移入盯盘页 |
| 研究 | 机会雷达、盘中筛选、个股快照与基本面、AI 单股研究报告 |
| 提醒 | 价格提醒规则 CRUD、30 秒巡检、交易时段 + 120 秒行情新鲜度校验、边沿触发 + 冷却 + 每日上限 |
| 存档 | 收盘存档层：每交易日 15:35 后把东财四池（涨停/炸板/跌停/昨日涨停）定稿名单与情绪读数落盘，近 31 天自动回补，为复盘类功能攒历史序列 |
| 复盘 | 独立「复盘」分页：情绪读数与历史分位、连板天梯（标断层，个股带所属行业与首封时间）、封板质量、近 5 日题材轮动；AI 五段复盘（情绪/资金/题材/龙虎榜/龙头）默认由外部 Muse 任务生成，数字逐个回查资料包、无出处标〔未核实〕；明日预判只在「明日验证」区展示一次（待对账即预判、对账后带实际值），次日收盘自动对账并累计战绩 |
| 盯盘增强 | 盯盘页「盘中异动」卡（位于右侧原详情占位区，内容按当前用户的自选/持仓过滤；「昨日梯队」视图已移除，与复盘页连板天梯重复；服务端昨日梯队数据仍作异动监控集合）：异动流对自选/持仓+昨日梯队做 30 秒报价差分（急拉/急跌、封板、开板，5 分钟去重，落盘可回看）；六时点（09:25/09:35/10:00/11:30/14:00/15:00）情绪快照落盘，复盘页可回看全天情绪路径；自选指数亦在盯盘页（持仓与自选上方） |
| 资讯（产业链） | 只保留产业链：106 个全球产业源 / 12 赛道（移植自 investment-news），外部 Muse 任务提供中文要点与标题翻译，要点带原文溯源；子 Tab 按赛道切换（全部赛道总览每赛道截断展示，单赛道看全量）；原金十/财联社/东财快讯入口已移除（后端路由保留未用） |
| 交互 | ⌘K 全局搜索、明暗主题、SSE 实时事件推送、浏览器通知 + 站内 toast 双通道提醒 |

## 架构

```
fund-tracker-web/
├── web/                    前端静态资源，无构建步骤、无 CDN 依赖
│   ├── index.html          主界面（盯盘 / 市场 / 复盘 / 研究 / 提醒 / 资讯）
│   ├── login.html          输入用户名登录
│   ├── web-shell.js        浏览器版 window.shell：配置、AI 设置、账户绑定、SSE
│   ├── app.js              主应用装配
│   ├── theme.js            明暗主题
│   ├── config-schema.js    配置键契约
│   ├── styles.css / workbench.css / enhance.css
│   └── modules/            数据客户端、渲染、状态、工作台、watchlist 子模块
├── server/                 Node 服务，零第三方依赖
│   ├── server.js           HTTP 入口：静态服务、鉴权、/api/fetch 分发、SSE、预热
│   ├── gateway.js          上游网关：单并发 + 请求间隔 + 熔断 + 超时 + 错误码归一
│   ├── routes-data.js      20 条行情数据路由（复刻 Rust handlers 与降级链）
│   ├── symbol.js           代码规范化与市场判定
│   ├── store.js            config.json v2 存储（配置键白名单、原子写、损坏保护）+ 多用户配置管理（users/<用户名>/config.json）
│   ├── auth.js             用户名白名单登录、30 天会话（会话绑定用户名）
│   ├── ai.js               模型调用与单股研究报告（OpenAI 兼容）
│   ├── alerts.js           价格提醒引擎（30 秒巡检）
│   ├── gen-external.js     外部产业要点与复盘的校验、落盘入口
│   ├── static-assets.js    静态资源压缩缓存与条件请求
│   ├── archive.js          市场存档层（收盘四池定稿 + 情绪读数落盘）
│   ├── industry-news.js    产业链资讯（RSS 抓取 + AI 今日要点/翻译）
│   ├── intraday.js         盯盘增强（昨日梯队/盘中异动差分/六时点情绪快照）
│   ├── industry-sources.json 产业链源库（106 源 / 12 赛道，含合规词表）
│   ├── review.js           复盘层（情绪看板 + AI 五段复盘 + 数字核对 + 明日验证对账）
│   ├── calendar.js         2025–2026 上交所休市表
│   └── test-routes.js      路由自测（对照响应夹具）
├── test/routes.json        行情路由的响应夹具
├── deploy/                 deploy.sh + systemd 单元
└── API-SPEC.md             后端复刻规格：上游 URL、降级链、错误码、存储语义
```

一次页面请求的链路：

```
浏览器 ──POST /api/fetch {path, query}──▶ server.js
                                          ├─ /price-alerts      → alerts.js
                                          ├─ /stock-ai-research → ai.js
                                          ├─ 存档 / 资讯 / 复盘 / 异动 → 对应服务模块
                                          └─ 行情路由               → routes-data.js
                                                                    └─ gateway.js ──▶ 上游行情接口
                                         ◀── 统一信封 {success, data, meta, traceId, errorCode}
```

## 快速开始

环境要求：**Node.js ≥ 18**（依赖全局 `fetch` 与 `AbortSignal.timeout`；线上实测 Node 24.x，开发机 Node 22.x）。无需 `npm install`，仓库不含 `package.json`。

```bash
git clone https://github.com/lrwei91/fund-tracker-web.git
cd fund-tracker-web
mkdir -p /tmp/stock-web-data
PORT=18765 DATA_DIR=/tmp/stock-web-data node server/server.js
```

另开一个终端确认服务就绪：

```bash
curl -s http://127.0.0.1:18765/health
# {"ok":true,"dataReady":true}
```

浏览器打开 <http://127.0.0.1:18765>，输入已开通的用户名即可进入（默认开通 lrwei91）。

在项目根目录运行离线回归测试：

```bash
node --test test/*.test.js
```

真实行情接口检查使用 `node server/test-routes.js`，会访问上游并核对响应字段。双账户切换回归使用 `python3 test/account-switch.py`，需要 Python Playwright 和 Chrome。

### 性能与稳定性

在本地 Chrome 基准中，服务端预热、行情请求固定为离线响应时，从打开首页到导航可用的中位数由 522.1 ms 降至 81.4 ms。该计时只覆盖页面启动。静态资源复用压缩结果，盘中集中触发的异动每轮合并写盘；行情过期时会排除对应的持仓估值和提醒计算。[测试条件、分项结果与复现命令](docs/performance-review.md)

## 配置

服务启动时读取以下配置：

| 变量 | 含义 | 默认值 |
|------|------|--------|
| `PORT` | 监听端口 | `18765` |
| `HOST` | 监听地址 | `127.0.0.1`（不要直接对公网开放，前置反向代理或隧道） |
| `DATA_DIR` | 配置文件目录 | `server/data`（已在 `.gitignore` 中忽略） |
| `STOCKWEB_AI_AUTO` | 设为 `1` 并重启，可启用服务端自动提炼产业要点及交易日 16:05 后的 AI 复盘（需配置模型且当日存档完整） | 关闭 |

默认由外部任务调用 [gen-external.js](server/gen-external.js)，并与服务使用相同的 `DATA_DIR`。仅启动 Web 服务不会安装 Muse 定时任务。明日验证的自动对账独立运行。

`DATA_DIR` 下的文件：

| 文件 | 内容 | 说明 |
|------|------|------|
| `users/<用户名>/config.json` | 每位用户的配置 `{version:2, storageEncoding, updatedAt, data, private}` | 按配置键白名单存储持仓、自选、设置、提醒与研究历史；旧版根目录 `config.json` 首启自动迁移为 lrwei91 的配置并保留原文件 |
| `auth.json` | 已开通用户名清单与会话（会话绑定用户名） | 旧版密码格式首启自动迁移为开通 lrwei91、旧会话失效；开通方式见 FAQ |
| `ai-secret.json` | AI 服务的 API Key | 写入时 0600 权限，不下发前端 |
| `archive/` | 每日市场存档（四池定稿 + 情绪读数） | `YYYY-MM-DD.json` 一天一文件，另有 `state.json` 记失败尝试 |
| `industry-news/` | 产业链资讯抓取结果与 AI 要点 | `items.json`（原文清单）与 `digest.json`（今日要点/翻译） |
| `review/` | AI 复盘报告与明日验证记录 | `YYYY-MM-DD.json`（当日复盘）、`verify.json`（验证条件与对账结果） |
| `intraday/` | 六时点情绪快照与盘中异动事件 | `YYYY-MM-DD.json`（快照）、`anomalies-YYYY-MM-DD.json`（异动事件），另有情绪与板块资金流快照 `sentiment-live.json` / `sector-live.json`；情绪快照沿用上次涨跌家数时，以 `breadthAt` 判断其新鲜度 |

## 部署

`deploy/deploy.sh` 做三件事：打包 `server/ web/` → `scp` 到目标机 → 解包到 `/opt/stock-web` 并安装 `stock-web.service`。

```bash
bash deploy/deploy.sh
```

脚本里的 `SRC`（打包源目录）、`SSH`（跳板封装）与目标 IP 写的是作者本机的路径和机器，直接跑之前需按自己的环境改这三处。

systemd 单元（`deploy/stock-web.service`）以 `Restart=always` 常驻，工作目录 `/opt/stock-web/server`，`DATA_DIR=/opt/stock-web/data`。

对外访问走 Cloudflare 隧道：在服务器 `/etc/atlas-mcp/cloudflared.yml` 增加 `stock.lrwei91.online -> http://127.0.0.1:18765` 后重启 `atlas-mcp-tunnel.service`。线上实例即 <https://stock.lrwei91.online>（输入用户名进入）。

## 接口

业务接口都在 `/api/` 前缀下，浏览器先通过 `/api/account-context.js` 取得页面会话绑定，行情与配置等业务请求需登录态（`ft_session` Cookie）；`/health` 是无鉴权探活接口。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/health` | 健康检查，返回 `dataReady` 表示数据层是否装配成功 |
| GET | `/api/auth/status` | 是否已开通用户、当前是否已登录及当前用户名 |
| POST | `/api/auth/login` | 以用户名登录（白名单校验），发放 30 天会话 |
| POST | `/api/auth/logout` | 登出并清除 Cookie |
| POST | `/api/fetch` | 统一数据入口，请求体 `{path, query}`，响应为统一信封 |
| GET | `/api/account-context.js` | 为当前页面提供会话绑定；浏览器业务请求通过 `X-FT-Account` 携带绑定值，SSE 使用 `account` 查询参数。账户已切换时旧页面请求返回 409 |
| GET | `/api/config` | 配置快照 |
| POST | `/api/config/patch` | 配置增量写入（白名单外键忽略） |
| GET | `/api/ai/status` | AI 设置状态（不含 Key） |
| POST | `/api/ai/save` | 保存 AI 设置与 Key，支持 `clearKey` |
| GET | `/api/events` | SSE 事件流：`price-alert-hit`、`price-alert-error` |

通过 `/api/fetch` 分发的路由：

| 分组 | 路由 |
|------|------|
| 行情与个股 | `/stock` `/stock-search` `/stock-kline` `/stock-minute` `/stock-fundamentals` `/stock-research` `/stock-risk` |
| 市场全景 | `/market-data` `/sector-rotation` `/market-warnings` `/intraday-screening` `/opportunity-radar` |
| 资金与情绪 | `/fund-flow-120d` `/dragon-tiger` `/limit-up` `/hot-rank` |
| 资讯 | `/news` `/cls-news` `/global-news` `/stock-news` |
| 服务类（server.js 内建） | `/price-alerts` `/stock-ai-research` `/market-archive` `/industry-news` `/market-review` `/intraday` |

请求参数、上游地址、降级链与错误码定义见 [`API-SPEC.md`](API-SPEC.md)。

统一信封：成功 `{success:true, data, meta, traceId, errorCode:null, retryable:false}`；失败 `{success:false, message, error, errorCode, retryable, meta}`。错误码全集 `forbidden` / `rate_limited` / `upstream_5xx` / `upstream_4xx` / `timeout` / `circuit_open` / `empty_data` / `parse_error` / `invalid_input` / `upstream_error`。

## 与桌面版的差异

| 能力 | 桌面版 | Web 版 |
|------|--------|--------|
| 提醒呈现 | 原生系统通知 | 浏览器 Notification + 站内 toast + 提示音（页面打开时；服务端引擎保证页面关闭时照常触发，回页面可见记录） |
| AI Key | 存系统钥匙串 | 存服务端 `ai-secret.json`（0600），不下发前端 |
| 访问控制 | 无（本机应用） | 用户名白名单登录，30 天会话；持仓和自选按用户存储 |
| K 线 / 分时 | 可选 tdxrs 本地源 | 无本地进程，等同桌面版未配置 `TDXRS_BIN` / `TDXRS_PYTHON` 时的行为 |
| 时间戳格式 | RFC3339（`+00:00`） | ISO 8601（`Z`），语义等价 |
| 网关熔断 | 默认 300s | 60s（`createGateway({circuitOpenMs})`），为云 IP 限流做更快的自愈 |
| 交易日历 | 覆盖 2025–2026 | 同左；新年份需补休市表 |

## 已知问题

**`push2.eastmoney.com` 对云服务器 IP 偶发 TLS 层限流。** 受影响的是只走该 host 的三个接口：涨跌家数（`market-data?type=breadth`）、板块全景（`market-data?type=sector-panorama`）、东财热榜（`hot-rank?source=em`）。2026-10-22 凌晨实测：01:35 正常，01:58 起连接重置，同 IP 的 `push2his` / `push2ex` 不受影响。

当前实现的缓解措施：

1. 网关熔断时长 300s → 60s，缩短占用窗口；
2. `breadth` / `sector-panorama` 接入 endpoint stale 回放（1800s），上游抖动时返回 `meta.stale=true` 的旧数据而非报错；
3. 交易时段（工作日 08:30–15:45）每 90 秒预热这两个接口填充缓存；
4. DNS 结果 IPv4 优先（服务器无 IPv6 出口）。

限流解除后自动恢复。期间这两个区块可能显示略旧数据或暂时不可用。

**交易日历只到 2026 年。** 未收录年份的交易日判定返回未知，收盘存档和盘中快照等依赖交易日的任务会跳过。需在 `server/calendar.js` 补新一年休市表。

## FAQ

**如何开通或切换用户？**

管理员停服后，在 `DATA_DIR/auth.json` 的 `users` 对象中新增用户名条目（沿用现有条目的结构），保留已有用户和会话，再启动服务。用户在侧栏点击当前用户名即可退出并切换。白名单中的用户名即可登录，对外部署时应在入口增加身份验证。

**为什么某些板块提示数据略旧或不可用？**
东财 `push2` 对云 IP 限流，见「已知问题」。`meta.stale` 为 `true` 时数据可用但非最新，`meta.staleAgeSeconds` 给出落后秒数。

**没有 `package.json`，怎么装依赖？**
后端只用 Node 内置模块（`node:http` / `node:crypto` / `node:fs` / `node:path`）和全局 `fetch`，前端是原生 ES 模块，没有构建步骤，克隆即可运行。

**可以直接把 18765 端口暴露到公网吗？**
不建议。默认只监听 `127.0.0.1`，对外请走反向代理或隧道，并在入口设置访问控制。

## 许可证

仓库当前**未包含 `LICENSE` 文件**。未声明许可证时默认保留所有权利（All rights reserved），他人不获得复制、修改或再分发授权。

个人项目，欢迎开 issue 讨论；如需引用或再分发，请先联系作者。
