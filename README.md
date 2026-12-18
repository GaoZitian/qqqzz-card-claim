# qqqzz 免费名片赞自动领取（每天100个）

通过 GitHub Actions + Playwright 浏览器自动化，每天自动领取 qqqzz.cc 的免费名片赞。

> 原站 `fk.555655.cn` 已迁移至 `https://qqqzz.cc`。

商品：**快刷名片赞100个**（id=83，价格 0，游客可下，无需登录）

## 原理

用 Playwright 真浏览器走与手动相同的路径：

1. 打开 `https://qqqzz.cc/`（访问验证是 meta-refresh，真浏览器自动通过）
2. 进下单页：**桌面视口**优先，商品页 `#/goods/83` ；**移动视口**兜底 `#/order-confirm/83`（渲染异常自动重进，最多 3 次）
3. 填 QQ 号 → `POST /api/PreviewPrice` 返回 `is_free: true`
4. 填验证码 → 提交 → `POST /api/add` 返回「订单创建成功」

### 验证码：形态由视口决定（实测）

<table>
<thead>
<tr>
<th width="110">视口</th>
<th width="110">形态</th>
<th>流程</th>
</tr>
</thead>
<tbody>
<tr><td><strong>桌面端</strong><br>1280×800</td><td><strong>抽屉内嵌</strong></td><td>商品页点「立即购买」→ 抽屉里 QQ 号、支付方式、验证码一起填 → 点「免费领取」即完成（按钮不禁用）</td></tr>
<tr><td><strong>移动端</strong><br>390×844</td><td><strong>弹窗门禁</strong></td><td>抽屉里只有 QQ 号和支付方式 → 点「免费领取」→ 弹「安全验证」对话框 → 填码 → 点「验证并下单」（未填码时禁用 <code>is-disabled</code>，脚本最多等 5 秒解禁）</td></tr>
</tbody>
</table>

两种形态共用同一套取图 / OCR / 提交逻辑，只是提交按钮不同。

其它保护：

- 抽屉里「免费领取」右半边被右下角「在线客服」悬浮按钮盖住，脚本改点按钮左侧 20%（误点只会建会话，不发 `/api/add`）
- 没有验证码时每 3 秒复查、最多等 90 秒；查到了但输入框不可用（风控导致弹窗不稳定）就重触发一次，仍不可用则中止并提示「需手动领取」，不干等 60 秒假超时
- 商品变收费时中止；「需登录」立即中止；「名额不足」识别成额度限制，不误报成失败

### OCR

1. `/api/getLoginImage` 取图（**不点页面图片刷新**——实测点完新图加载不出、截图空白）
2. `ocr/recognize.py` 本地 ONNX 模型识别，取概率最高的前 3 个候选，逐个填入提交
3. 全失败再取新码，最多 3 轮

> 系统 `python3` 常缺 `numpy`/`onnxruntime`，用 `export PYTHON_BIN=/usr/local/bin/python3` 指定（不设则用 `python3`）；CI 已自动装好。`KEEP_CAPTCHA=1` 会把验证码图存到 `ocr/debug-captcha-*.png`。

> **一次只跑 1 个 QQ 号**：站点按「出口 IP + 会话」限额度，同 IP 第 2 个号必撞「名额不足」。GitHub 矩阵每个 job 独立虚拟机 = 独立 IP，所以多号只在 CI 上可行；本地请分次运行。

> **推送只有一条**：矩阵每个 job 只领取不发消息（`PUSH_MODE=none`），结果写 JSON 传 artifact，由 `aggregate` 合并成一条推送。

## 快速开始

### 1. Fork 本仓库

### 2. 配置仓库（Settings → Secrets and variables → Actions）

两个 tab 各放什么：

<table>
<thead>
<tr>
<th width="120">配置</th>
<th width="110">Tab</th>
<th width="70">必填</th>
<th>内容</th>
</tr>
</thead>
<tbody>
<tr><td><code>QQ_NUMBER_N</code></td><td><strong>Secrets</strong></td><td>✅</td><td>每个 QQ 号一个 Secret（N=1,2,3…），5-12 位纯数字、首位不能为 0</td></tr>
<tr><td><code>QQ_IDX</code></td><td><strong>Variables</strong></td><td>✅</td><td>JSON 序号数组，如 <code>[1,2,3]</code>，控制跑哪几个号</td></tr>
<tr><td><code>CONFIG</code></td><td><strong>Secrets</strong></td><td>可选</td><td>一个 JSON 装全部通知项（Telegram + wxpush），推荐</td></tr>
<tr><td><code>TELEGRAM_*</code><br><code>WXPUSH_*</code></td><td><strong>Secrets</strong></td><td>可选</td><td>兼容方式：逐个单独建同名 Secret（共 7 个），效果同 CONFIG</td></tr>
</tbody>
</table>

> QQ 号是敏感值只能放 Secrets；`QQ_IDX` 要做矩阵展开（`fromJSON(vars.QQ_IDX)`）只能放 Variables。
> `CONFIG` 与逐个 Secret **二选一**——`CONFIG` 存在时逐个 Secret 被完全忽略（日志开头有 `⚠️`）。

创建：Secrets tab 里逐个建 `QQ_NUMBER_1`、`QQ_NUMBER_2`…；Variables tab 里建 `QQ_IDX` = `[1,2,3]`。以后加减号只改这两处，不用动代码和 workflow。
`QQ_IDX` 配了序号却没有对应 `QQ_NUMBER_N` 时，该 job 打「跳过」并 exit 0，不会让 run 变红。

**通知（可选）** —— 用 `CONFIG` Secret 装整段 JSON（键必须双引号，**不含 QQ_NUMBER**，格式错 exit 1）：

```json
{
  "TELEGRAM_BOT_TOKEN": "",
  "TELEGRAM_CHAT_ID": "",
  "WXPUSH_URL": "",
  "WXPUSH_TOKEN": "",
  "WXPUSH_USERID": "",
  "WXPUSH_TEMPLATE_ID": "",
  "WXPUSH_BASE_URL": ""
}
```

<table>
<thead>
<tr>
<th width="180">配置项</th>
<th>说明</th>
</tr>
</thead>
<tbody>
<tr><td><code>TELEGRAM_BOT_TOKEN</code></td><td>Telegram Bot Token</td></tr>
<tr><td><code>TELEGRAM_CHAT_ID</code></td><td>Telegram 会话 ID</td></tr>
<tr><td><code>WXPUSH_URL</code></td><td>wxpush Worker 基础地址（不含 <code>/wxsend</code>，代码自动拼接）</td></tr>
<tr><td><code>WXPUSH_TOKEN</code></td><td>部署 wxpush 时设的 API_TOKEN；需同时配 <code>WXPUSH_URL</code></td></tr>
<tr><td><code>WXPUSH_USERID</code></td><td>可选，覆盖默认接收用户（多个 OpenID 用半角 <code>|</code> 分隔）</td></tr>
<tr><td><code>WXPUSH_TEMPLATE_ID</code></td><td>可选，覆盖默认模板 ID</td></tr>
<tr><td><code>WXPUSH_BASE_URL</code></td><td>可选，点模板消息后的跳转地址</td></tr>
</tbody>
</table>

> 两个通道互相独立，可只配一个；都不配则只在 Actions 日志里看结果（不影响领取）。
> Telegram 先找 [@BotFather](https://t.me/BotFather) 建 bot；wxpush 是自建的 Cloudflare Worker 推送服务（[frankiejun/wxpush](https://github.com/frankiejun/wxpush)），部署后有域名和 `API_TOKEN`。

### 3. 启用 GitHub Actions

Actions 页签 → **Run workflow** 可手动触发；默认每天北京时间 00:30（UTC 16:30）自动跑。

## 本地运行

```bash
npm run setup                          # 装依赖 + 下载 Chromium（首次必须）
pip install onnxruntime pillow numpy   # OCR 依赖
export QQ_NUMBER='123456789'           # 必填，一次只填 1 个号
npm start                              # 真实领取
npm run dry-run                        # 演练：提交前拦截，不产生订单
```

- QQ 号 5-12 位纯数字、首位不能为 0，不合法 exit 1；**不能填多个号**（`123456789|987654321` 会被拒绝），要连续跑请分次运行
- 通知可选，二选一：`export CONFIG='{...}'`（同 GitHub 的 CONFIG），或逐个 `TELEGRAM_BOT_TOKEN` / `WXPUSH_URL` 等环境变量
- 其余环境变量（`QQ_IDX`、`RESULT_DIR`、`PUSH_MODE`…）是 Actions 内部用的，本地不用设

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功 / 今日已领过 / 未配置 `QQ_NUMBER`（跳过） |
| 1 | 配置错误（`CONFIG` 格式、QQ 号非法）或领取失败 / 额度限制 |
| 2 | 需要登录（站点级封禁） |
| 3 | 验证码相关，见下 |
| 10 | 流程异常（浏览器启动失败、访问验证未通过等） |

> exit 3 两种来源：① 服务端返回「需验证」；② 验证码弹窗不稳定（重触发后输入框仍不可用）→ 中止并提示「需手动领取」。后者是当前 IP 被风控，换网络或手动领取即可。

`aggregate` 汇总 job：exit 0 = 消息已推送（或没配通知通道），exit 1 = 汇总本身出错 / 消息没发出去。某个 QQ 没领到**不会**让 run 变红——失败信号在消息内容里（逐号写 `领取成功` / `今日已领过` / `额度限制` / `失败`），run 变红只代表通知没送到这种要修的故障。`aggregate` 用 `if: always()`，矩阵 job 崩了照样汇总（缺的序号标「序号 N 未返回结果」）。

## 注意事项

- 站点要求：同一个 QQ 一次性下好数量，且需开启「允许任何人赞我」
- 「名额不足」是**额度限制**（同一出口 IP / 会话的短时间窗口），不是风控、也不是每天限领一次；`PreviewPrice` 和 `/api/add` 任一阶段返回都会识别成额度限制
- 下单接口响应可能延迟 10-20 秒，脚本最长等 60 秒；超时会报「未收到下单响应」——**服务端可能已实际下单**，请去站点核对订单
- 日志脱敏：QQ 只显示前 4 位（`1234****`），请求里仍发完整号
- 本地报浏览器版本不匹配时，可设 `CHROME_EXECUTABLE` 指向具体浏览器路径
- 请遵守网站使用条款

---

**⭐ 喜欢这个项目？**

如果这个项目对你有帮助，请点个 **Star** 支持一下！

## License

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
