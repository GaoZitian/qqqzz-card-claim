#!/usr/bin/env node
/**
 * qqqzz.cc 免费名片赞自动领取
 *
 * 站点: https://qqqzz.cc   (原 fk.555655.cn 已迁移至此)
 * 商品: 快刷名片赞100个     (id=83, price=0, login_required=0)
 *
 * 实测流程 (Playwright 真浏览器, 与真人点击路径完全一致):
 *   1. GET  https://qqqzz.cc/           -> 访问验证 meta-refresh 自动跟随, 无需干预
 *   2. 进   #/goods/83 -> 点「立即购买」打开订单抽屉（桌面视口优先，低风控，与手动一致）
 *       兜底进   #/order-confirm/83（移动视口，弹窗门禁形态）
 *   3. 填   input[placeholder=请输入QQ号码]（抽屉内或下单确认页内）
 *   4. 点   按钮 "免费领取"
 *      -> POST /api/PreviewPrice   {"is_free":true,"final_price":0}
 *      -> POST /api/add             {"code":200,"msg":"订单创建成功"}
 *
 * 验证码两种形态 —— 视口决定（实测，见下方 VIEWPORT 常量说明）:
 *   桌面视口 1280x800 → B 形态：验证码直接渲染在抽屉里（.order-confirm-panel 内），
 *     填完点「免费领取」提交（按钮本身就不禁用）。
 *   移动视口 390x844 → A 形态：抽屉只有 QQ / 支付方式，点「免费领取」后弹出 el-dialog
 *     「安全验证」，填码后点「验证并下单」（未填码时 is-disabled）。
 *   两种形态共用同一套 OCR / 取图接口 / token 轮换逻辑, 只是提交按钮不同。
 *
 * 用法（QQ_NUMBER 一律从环境变量读取，不走 CONFIG；**一次只跑 1 个 QQ 号**）:
 *   QQ_NUMBER=123456789 node claim.js              真实领取（单号）
 *   QQ_NUMBER=123456789 node claim.js --dry-run     演练到提交前, 不产生订单
 *   node claim.js                                   未设 QQ_NUMBER → 打印「跳过」并 exit 0（矩阵序号超配属正常）
 *
 * **为什么一次只跑 1 个号**：站点按「出口 IP + 会话」限额度（提示「名额不足」）。
 *   同一个 IP 连续领多个号，第 2 个起就会撞限额。GitHub Actions 矩阵模式每个 job 是
 *   独立虚拟机 = 独立出口 IP，所以多号在 Actions 里没问题；**本地是同一个 IP 同一个会话，
 *   跑多号必然撞限额**，因此本地限定一次 1 个号。要在本地连续领多个号，请分次运行、
 *   每次换一个 QQ 号，并留出站点的额度恢复窗口。
 *
 * GitHub Actions 矩阵模式: workflow 按 vars.QQ_IDX 展开多个 job（max-parallel:1 串行），
 *   每个 job 注入 QQ_NUMBER=secrets.QQ_NUMBER_{matrix.idx}（独立虚拟机 = 独立出口 IP，避开「名额不足」限流），
 *   并传 QQ_IDX=<序号> 用于结果文件命名（result-<序号>.json）和日志标识。
 *
 * 退出码: 0 领取成功/今日已领过/未配置 QQ_NUMBER(跳过)  1 领取失败/额度限制或配置错
 *          2 需登录
 *          3 验证码相关两种：服务端返回「需验证」；或验证码弹窗不稳定（重触发后输入框仍不可用）→ 中止需手动领取
 *          10 异常
 *
 * 推送: PUSH_MODE=none 时不推送，只写结果文件（RESULT_DIR/result-<QQ_IDX>.json），
 *       交由 GitHub Actions 的 aggregate 汇总 job 合并成一条消息推送（见 aggregate.js）。
 */

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { loadConfig } = require('./config');
const { createNotifier } = require('./notify');
const { buildReport, meta } = require('./report');

const UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 16_4_1 like Mac OS X) ' +
    'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1';

const SITE = 'https://qqqzz.cc';
const GOODS_ID = 83;

// ============================================================
// 视口 = 站点渲染形态的开关（2026-12-18 实测，这是两条路径的根因）
//
//   桌面视口（1280×800）：
//     商品页「立即购买」→ 订单抽屉里同时渲染 QQ / 支付方式 / 验证码输入框，
//     填完直接点「免费领取」就提交 —— 即「抽屉内嵌」形态。
//
//   移动视口（390×844）：
//     抽屉只渲染 QQ / 支付方式，没有验证码输入框；
//     点「免费领取」之后才弹出「安全验证」对话框，填码后点「验证并下单」
//     （未填码时该按钮 is-disabled）—— 即「弹窗门禁」形态。
//
// 所以脚本优先用桌面视口拿低风控的抽屉路径，抽屉失败才切回移动视口走弹窗兜底。
// ============================================================
const VIEWPORT_DESKTOP = { width: 1280, height: 800 };
const VIEWPORT_MOBILE = { width: 390, height: 844 };

const DRY_RUN = process.argv.includes('--dry-run');

// ============================================================
// 统一配置
//
//   QQ_NUMBER 不走 CONFIG：一律从环境变量读取（**一次只跑 1 个号**）
//     - 本地: export QQ_NUMBER=123456789
//     - GitHub Actions: workflow 注入 secrets.QQ_NUMBER_{matrix.idx}（每个号一个 Secret）
//
//   方式 A（推荐）：GitHub Secret 只配一个 CONFIG，内容为 JSON（不含 QQ_NUMBER）：
//     CONFIG='{"TELEGRAM_BOT_TOKEN":"",
//              "TELEGRAM_CHAT_ID":"","WXPUSH_URL":"","WXPUSH_TOKEN":"",
//              "WXPUSH_USERID":"","WXPUSH_TEMPLATE_ID":"","WXPUSH_BASE_URL":""}'
//
//   方式 B（本地调试方便）：不配 CONFIG，改为逐个设置同名环境变量
//
//   注意：CONFIG 存在时，方式 B 的同名环境变量会被**完全忽略**（不会合并覆盖）。
//
//   原来的 BATCH_SIZE / QQ_PAUSE / BATCH_PAUSE / FAIL_STOP 是「一次跑多个 QQ」专用的分批参数，
//   本地已改为一次只跑 1 个号，这 4 项已全部移除（配置里写了也不再生效）。
// ============================================================
const CONFIG = loadConfig();

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================
// 通知配置（全部可选；未配置则只打印预览）
//   TELEGRAM_BOT_TOKEN  Telegram bot token
//   TELEGRAM_CHAT_ID    Telegram 目标 chat id
//   WXPUSH_URL          wxpush Worker 基础地址（不含 /wxsend，代码自动拼接）
//                       项目：https://github.com/frankiejun/wxpush
//   WXPUSH_TOKEN        wxpush 部署时设置的 API_TOKEN
//   WXPUSH_USERID       可选，覆盖默认接收用户（多个 OpenID 用半角 | 分隔）
//   WXPUSH_TEMPLATE_ID  可选，覆盖默认模板 ID
//   WXPUSH_BASE_URL     可选，覆盖点击消息后的跳转地址
// ============================================================
const notifier = createNotifier(CONFIG);

/** 脱敏 QQ：只显示前 4 位，其余用 * 代替（不泄露完整号码） */
function maskQQ(q) {
    return String(q).replace(/^(.{4}).*$/, '$1****');
}

/**
 * 写领取结果文件（供 GitHub Actions 汇总 job 合并成一条消息推送）
 *
 * 文件名：result-<序号>.json（序号来自 QQ_IDX 环境变量；没有则用 matrix-index / 0）
 * 内容：{ idx, results: [{ qq(脱敏), status, code, msg }], stopReason, stopCode, unprocessed }
 *
 * 只有设置了 RESULT_DIR（或默认 ./results 目录可写）时才写；写失败不影响退出码。
 */
function writeResultFile(results, opts = {}) {
    const dir = (process.env.RESULT_DIR || './results').trim();
    let idx = (process.env.QQ_IDX || process.env.MATRIX_INDEX || '').trim();
    if (!/^\d+$/.test(idx)) idx = '0';
    try {
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `result-${idx}.json`);
        const payload = {
            idx: Number(idx),
            results: results.map((r) => ({
                qq: r.qqMask || maskQQ(r.qq),
                status: r.status || 'failed',
                code: r.code,
                msg: r.msg || '',
            })),
            stopReason: opts.stopReason || '',
            stopCode: opts.stopCode || 0,
            unprocessed: opts.unprocessed || 0,
        };
        fs.writeFileSync(file, JSON.stringify(payload, null, 2));
        return file;
    } catch (e) {
        console.error(`⚠️ 写结果文件失败（不影响领取结果）：${e.message}`);
        return null;
    }
}

/** 在 ms-playwright 缓存里找一个可用的 chromium 可执行文件 */
function findChrome() {
    const envPath = process.env.CHROME_EXECUTABLE;
    if (envPath && fs.existsSync(envPath)) return envPath;

    // 系统安装的 Chrome（ms-playwright 缓存被系统清理后仍可用）
    const systemChrome = [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
    ];
    for (const c of systemChrome) {
        if (fs.existsSync(c)) return c;
    }

    const roots = [
        process.env.PLAYWRIGHT_BROWSERS_PATH,
        path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
        path.join(os.homedir(), '.cache', 'ms-playwright'),
    ].filter(Boolean);

    for (const root of roots) {
        let dirs;
        try { dirs = fs.readdirSync(root); } catch (_) { continue; }
        for (const d of dirs) {
            if (!d.startsWith('chromium')) continue;
            const base = path.join(root, d);
            const candidates = [
                path.join(base, 'chrome-mac-arm64',
                    'Google Chrome for Testing.app', 'Contents', 'MacOS',
                    'Google Chrome for Testing'),
                path.join(base, 'chrome-mac',
                    'Google Chrome for Testing.app', 'Contents', 'MacOS',
                    'Google Chrome for Testing'),
                path.join(base, 'chrome-linux', 'headless_shell'),
                path.join(base, 'chrome-linux', 'chrome'),
                path.join(base, 'chrome-linux64', 'chrome'),
                path.join(base, 'chrome-win', 'chrome.exe'),
                path.join(base, 'chrome-headless-shell-mac-arm64',
                    'chrome-headless-shell'),
                path.join(base, 'chrome-headless-shell-linux64',
                    'chrome-headless-shell'),
            ];
            for (const c of candidates) {
                if (fs.existsSync(c)) return c;
            }
        }
    }
    return null;
}

// ============================================================
// 验证码 OCR（4 位数字图片验证码门禁，2026-11 实测）
//
// 门禁行为：订单确认页有「安全验证：输入 4 位数字」。
//   - 不填验证码 → 前端拦截，完全不发 /api/add
//   - 填错 → 发 /api/add，返回「名额不足」（服务端混淆，与额度限制同句）
//   - 填对 → 发 /api/add，返回 code:200 订单创建成功
// 判据只有正向（订单创建成功），负向 msg 无法区分验证码错 vs 额度限制。
//
// OCR 方案：ocr/recognize.py（ONNX CTC 模型 captcha-ctc.onnx）
//   命中率约 40% Top-1 / 60% Top-3 → 用「候选池 + 刷新码重试」策略。
// ============================================================

/** 定位 OCR 识别脚本和模型（ocr/ 子目录） */
function ocrPaths() {
    const script = path.join(__dirname, 'ocr', 'recognize.py');
    const model = path.join(__dirname, 'ocr', 'captcha-ctc.onnx');
    return { script, model, ok: fs.existsSync(script) && fs.existsSync(model) };
}

/**
 * 用 recognize.py 识别验证码图，返回候选数组 [{code, conf}, ...]
 * 失败返回 []。
 *
 * 解释器可用 PYTHON_BIN 环境变量覆盖（默认 python3）。
 * CI 用 actions/setup-python 装好 Python + onnxruntime；本地若 python3 无
 * onnxruntime 依赖，用 PYTHON_BIN=/usr/local/bin/python3 之类指定。
 */
function recognizeCaptcha(imagePath) {
    const { script, ok } = ocrPaths();
    if (!ok) {
        log(`   ⚠️ OCR 脚本/模型缺失（${path.join(__dirname, 'ocr')}），无法识别验证码`);
        return [];
    }
    const pythonBin = (process.env.PYTHON_BIN || 'python3').trim() || 'python3';
    try {
        const r = spawnSync(pythonBin, [script, imagePath, '--top', '3'], {
            encoding: 'utf8',
            timeout: 25000,
        });
        if (r.error) {
            log(`   ⚠️ 启动 OCR 失败（${pythonBin}）：${r.error.message}`);
            return [];
        }
        if (r.status !== 0) {
            log(`   ⚠️ recognize.py 退出码 ${r.status}: ${(r.stderr || '').slice(0, 200)}`);
            return [];
        }
        const out = JSON.parse(r.stdout || '{}');
        const cands = Array.isArray(out.candidates) ? out.candidates : [];
        if (!cands.length && out.best) cands.push({ code: out.best, conf: 0 });
        return cands.filter((c) => /^\d{4}$/.test(c.code)).slice(0, 3);
    } catch (e) {
        log(`   ⚠️ OCR 识别异常: ${e.message}`);
        return [];
    }
}

/**
 * 检测验证码形态:
 *   'dialog'  弹窗门禁: .captcha-input 在 .el-dialog 内, 提交按钮「验证并下单」
 *   'drawer'  抽屉内嵌: .captcha-input 在订单确认容器内, 提交按钮「免费领取」直接可点
 *   'none'    无验证码: 页面未出现 .captcha-input
 *
 * 容器判据要覆盖两种内嵌宿主（实测）:
 *   - #/order-confirm/83 路由: .order-confirm-container
 *   - #/goods/83 + 立即购买抽屉: .el-drawer > .order-confirm-panel
 * 轮询等待最多 timeoutMs, 返回形态字符串。
 */
async function detectCaptchaMode(page, timeoutMs = 15000) {
    try {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const mode = await page.evaluate(() => {
                const cap = document.querySelector('.captcha-input');
                if (!cap) return 'none';
                if (cap.closest('.el-dialog')) return 'dialog';
                if (cap.closest('.el-drawer')
                    || cap.closest('.order-confirm-container')
                    || cap.closest('.order-confirm-panel')) return 'drawer';
                return 'none';
            });
            if (mode !== 'none') return mode;
            await sleep(500);
        }
        return 'none';
    } catch (_) {
        return 'none';
    }
}

/**
 * 取「免费领取」提交按钮：只在订单确认容器/抽屉内定位，排除页面其它按钮
 * （手机扫码购买 / 立即购买 / 分享商品 等）。弹窗形态下这里点了也不触发提交
 * （被 el-dialog 盖住），由调用方自行处理验证码形态分流。
 */
function claimSubmitBtn(page) {
    return page.locator('.order-confirm-container button, .el-drawer button')
        .filter({ hasText: '免费领取' }).first();
}

/**
 * 取一张新的验证码图，存到临时文件，返回路径；失败返回 null。
 *
 * ⚠️ 关键（2026-11-29 实测）：**不能靠点击页面 img 刷新**。
 *   - 点击 img.captcha-image 后 src 会变（时间戳更新），但**新图加载不出来**
 *     （complete=false, naturalWidth=0），screenshot() 截到空白图（PNG 只有 ~730 字节），
 *     OCR 候选池直接为空；连续点击还会让整个 .captcha-row 区块从 DOM 消失。
 *   - 页面内手动改 img.src 同样加载失败。
 *   - 但用 `context.request.get()` 直连 /api/getLoginImage **每次都成功**：
 *     HTTP 200 + 合法 PNG（1100-1200 字节，各不相同 = 确实是新码），
 *     响应头 X-Captcha-Token == 服务端新设的 cookie xqy_captcha_sid（每次轮换，len=32）。
 *   - Playwright 的 context.request 与 context 共享 cookie jar → 拿码后 cookie 已是最新 token，
 *     页面随后的 /api/add 会带上匹配的 token。
 * 所以：验证码图直接走 API 拿，不依赖页面 img。
 *
 * 带 KEEP_CAPTCHA=1 时额外把图复制到 ocr/debug-captcha-<tag>.png 供人工核对。
 */
async function fetchCaptchaImage(context, tag) {
    try {
        const url = `${SITE}/api/getLoginImage?type=guestOrder&t=${Date.now()}`;
        const res = await context.request.get(url);
        if (!res.ok()) {
            log(`   ⚠️ 取验证码图失败: HTTP ${res.status()}`);
            return null;
        }
        const body = await res.body();
        // PNG magic check（避免把错误页当验证码图）
        if (!(body.length > 8 && body[0] === 0x89 && body[1] === 0x50)) {
            log(`   ⚠️ 取验证码图返回非 PNG (${body.length} 字节)`);
            return null;
        }
        const tmp = path.join(os.tmpdir(), `qzz_captcha_${Date.now()}_${tag || 'x'}.png`);
        fs.writeFileSync(tmp, body);
        if (process.env.KEEP_CAPTCHA) {
            const save = path.join(__dirname, 'ocr', `debug-captcha-${tag || 'x'}.png`);
            fs.copyFileSync(tmp, save);
            log(`   📷 验证码图已保存: ${save}`);
        }
        return tmp;
    } catch (e) {
        log(`   ⚠️ 取验证码图异常: ${e.message}`);
        return null;
    }
}

/**
 * 填验证码并点领取，返回 { add, addMsg, isQuota }。
 * 不填验证码直接点领取 → 前端拦截不发 /api/add → add=null。
 *
 * 注意：只有 getLoginImage 会轮换 xqy_captcha_sid token；提交 /api/add 不轮换，
 * 所以同一张验证码图的多个候选可以依次尝试。
 */
async function fillCaptchaAndClaim(page, code, qq, claimBtn, api, mode = 'dialog') {
    // 2026-12-06 实测：验证码弹窗（「安全验证」）内真正提交的按钮叫「验证并下单」，
    // 初始 is-disabled（填码后才解禁）。被弹窗覆盖的「免费领取」点了不触发提交 → /api/add 一直不发。
    // 2026-12-17 实测：抽屉内嵌形态下，验证码填了没填按钮都不禁用，直接点「免费领取」即可触发提交。
    const input = page.locator('.captcha-input').first();
    try {
        await input.fill(code, { timeout: 8000 });
    } catch (e) {
        // 弹窗/抽屉可能已被前端关闭（如上一候选失败触发关窗），此时不能再填码
        log(`   ⚠️ 验证码输入框不可用（弹窗/抽屉可能已关闭）：${e.message.split('\n')[0]}`);
        return { got: false, add: api.add, addMsg: api.add && api.add.msg ? String(api.add.msg) : '', isQuota: !!(api.add && String(api.add.msg).includes('名额不足')) };
    }
    await sleep(500);
    api.add = null;   // 清空上一次，等本次响应
    api.addStatus = null;

    if (mode === 'dialog') {
        // 弹窗门禁：确保「验证并下单」按钮可用后再点
        const confirmBtn = page.getByRole('button', { name: '验证并下单' }).first();
        try {
            await page.waitForFunction(() => {
                const btn = [...document.querySelectorAll('button')]
                    .find(b => (b.innerText || '').includes('验证并下单'));
                return btn && !btn.disabled && !(btn.className || '').includes('is-disabled');
            }, { timeout: 5000 });
        } catch (_) {
            log('   ⚠️「验证并下单」按钮 5 秒内未解禁，仍尝试点击');
        }
        await confirmBtn.click({ force: true });
    } else {
        // 抽屉内嵌：用订单确认容器/抽屉里的「免费领取」提交（按钮本身就不禁用，填码与否都可点）
        // ⚠️ 站点右下角有「在线客服」悬浮按钮，会盖住「免费领取」按钮的右半边，
        //   force:true 直接点会误点客服按钮（只建聊天会话，不发 /api/add）；
        //   必须点按钮左侧部分避开客服按钮。
        const btn = claimSubmitBtn(page);
        const bb = await btn.boundingBox().catch(() => null);
        if (bb && bb.width > 120) {
            await page.mouse.click(bb.x + bb.width * 0.2, bb.y + bb.height / 2);
        } else {
            await btn.click({ force: true });
        }
    }

    // 等 /api/add 响应（最多 60s，与主流程一致）
    let got = false;
    for (let i = 0; i < 60; i++) {
        await sleep(1000);
        if (api.add) { got = true; break; }
    }
    const addMsg = api.add && api.add.msg ? String(api.add.msg) : '';
    return { got, add: api.add, addMsg, isQuota: addMsg.includes('名额不足') };
}

/**
 * 尝试用 OCR 候选池完成领取。
 * 返回最终判定结果对象，供主流程复用。
 *
 * 策略：
 *   1. 用 API 取一张新验证码图 → recognize.py → 候选池（Top-3）
 *   2. 逐候选填码点领取：命中（code 200）即成功；失败则记录
 *   3. 全部候选失败 → 再取一张新码（token 会轮换，旧候选作废），重试最多 OCR_MAX_ROUNDS 轮
 *
 * 注意：填错码与额度限制返回同一句「名额不足」，无法区分。
 * 因此重试上限要保守（避免在真实额度限制时浪费太多请求）。
 */
const OCR_MAX_ROUNDS = 3;   // 最多取新码重试轮数（每轮 1 张新码，最多试 3 个候选）

async function solveCaptchaAndClaim(page, context, qq, claimBtn, api, mode = 'dialog') {
    let last = { got: false, add: null, addMsg: '', isQuota: false };
    const tried = new Set();   // 已试过的码，避免重复

    for (let round = 1; round <= OCR_MAX_ROUNDS; round++) {
        // 取新码 → 识别
        const imgPath = await fetchCaptchaImage(context, `r${round}`);
        if (!imgPath) {
            log(`   ⚠️ 第 ${round} 轮：取验证码图失败`);
            break;
        }
        const cands = recognizeCaptcha(imgPath);
        try { fs.unlinkSync(imgPath); } catch (_) {}
        if (!cands.length) {
            log(`   ⚠️ 第 ${round} 轮：OCR 无候选，换新码重试`);
            continue;
        }
        log(`   第 ${round} 轮 OCR 候选: ${cands.map((c) => `${c.code}(${c.conf})`).join(' ')}`);

        for (const cand of cands) {
            if (tried.has(cand.code)) continue;
            tried.add(cand.code);
            log(`   尝试验证码 ${cand.code} ...`);
            const r = await fillCaptchaAndClaim(page, cand.code, qq, claimBtn, api, mode);
            last = r;
            if (r.add && (r.add.code === 200 || r.add.succ === 1)) {
                log(`   ✅ 验证码 ${cand.code} 命中，订单创建成功`);
                return { ...r, status: 'success', captchaCode: cand.code };
            }
            // 服务端明确返回「名额不足」= 站点会话/IP 短窗额度已用尽，与填哪个码无关，
            // 继续试后续候选只会浪费请求并可能因弹窗关闭触发 fill 超时 → 立即停止重试。
            if (r.isQuota) {
                log(`   ⚠️ 检测到「名额不足」（额度限制），停止重试`);
                return { ...r, status: 'quota' };
            }
            log(`   ${r.got ? `✗ ${r.addMsg || '失败'}` : '未收到响应'}，尝试下一候选`);
            // 如果没收到响应（前端仍拦截），说明该码未通过前端校验，无需等待太久
        }

        // 本轮候选全失败：下一轮会自动取新码（token 轮换，旧候选作废）
        if (round < OCR_MAX_ROUNDS) {
            log(`   第 ${round} 轮候选全部失败，下一轮取新码重试...`);
            await sleep(1000);
        }
    }
    return last;
}

async function main() {
    // QQ_NUMBER 一律从环境变量读取（不走 CONFIG）：本地 export；Actions 由 workflow 按 matrix 序号注入。
    // **一次只跑 1 个号**：站点按 IP/会话限额度，同 IP 连续领多个号从第 2 个起就会「名额不足」。
    const qq = (process.env.QQ_NUMBER || '').trim();
    if (!qq) {
        const idx = (process.env.QQ_IDX || process.env.GH_MATRIX_IDX || '').trim();
        if (idx) {
            console.log(`⏭️ QQ_NUMBER_${idx} 未配置（矩阵序号 ${idx} 没有对应的 Secret），跳过该号`);
        } else {
            console.log('⏭️ 未配置 QQ_NUMBER，跳过（本地调试请 export QQ_NUMBER=123456789，一次一个）');
        }
        process.exit(0);
    }
    // 只接受单个 QQ 号；带竖线 | 一律拒绝并提示原因（避免本地同 IP 连撞限额）
    if (qq.includes('|')) {
        console.error('❌ QQ_NUMBER 只能填 1 个 QQ 号（一次只跑 1 个号），检测到竖线 | 多号写法：', qq);
        console.error('   原因：站点按「出口 IP + 会话」限额度，同一个 IP 连续领多个号，第 2 个起就会「名额不足」。');
        console.error('   做法：要领多个号就分次运行、每次换一个号（GitHub Actions 矩阵模式各 job 独立 IP，无此限制）。');
        process.exit(1);
    }
    if (!/^[1-9][0-9]{4,11}$/.test(qq)) {
        console.error('❌ QQ_NUMBER 格式不合法（5-12 位纯数字、首位不能为 0）:', qq);
        process.exit(1);
    }

    log(DRY_RUN ? '=== DRY-RUN: 不会真正提交订单 ===' : '=== 正式模式 ===');
    log('本次 QQ:', maskQQ(qq), '（一次只跑 1 个号）');

    const execPath = findChrome();
    const launchOpts = {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    };
    if (execPath) {
        launchOpts.executablePath = execPath;
        log('浏览器:', execPath);
    }

    const browser = await chromium.launch(launchOpts);
    let code = 10;

    try {
        const context = await browser.newContext({
            userAgent: UA,
            viewport: { ...VIEWPORT_MOBILE },
            isMobile: true,
            hasTouch: true,
        });

        // --- 1. 首页: 等访问验证自然通过（用临时 page，验证后关闭）---
        const homePage = await context.newPage();
        log('步骤 1: 打开首页...');
        await homePage.goto(SITE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });

        let passed = false;
        for (let i = 0; i < 15; i++) {
            await sleep(1000);
            const title = await homePage.title().catch(() => '');
            const blocked = title.includes('验证') || title.includes('稍候')
                || title.includes('Bad Gateway') || title.includes('502');
            if (title && !blocked) {
                passed = true;
                log(`   访问验证通过 (${i + 1}s), 标题: ${title}`);
                break;
            }
            if (i === 0) log('   等待访问验证...');
        }
        if (!passed) {
            throw new Error('访问验证未通过: ' + await homePage.title().catch(() => '?'));
        }
        await homePage.close();

        // --- 单号领取（一次只跑 1 个 QQ） ---
        const results = [];
        let stopReason = '';   // 中止原因（空 = 未中止）
        let stopCode = 0;      // 中止退出码
        {
            const page = await context.newPage();
            const api = { preview: null, add: null, addStatus: null };

            page.on('response', async (resp) => {
                const url = resp.url();
                try {
                    if (url.includes('/api/PreviewPrice')) {
                        // 只接收「带 QQ 号」的预览响应。页面加载时站点会自动发一条
                        // 空表单预览（body={"0":"","pt":83}），它的响应可能延迟 10-20 秒才到，
                        // 会在填号后反向覆盖掉正确的带号响应，被误读成「QQ号码不能为空！」。
                        // 判据：本次填入的 QQ 号出现在该请求的 body 里。
                        const req = resp.request();
                        const body = (req.postData() || '').replace(/\s+/g, '');
                        if (!body.includes(qq)) return;   // 空表单 / 其它号的预览，不参与判断
                        api.preview = await resp.json();
                    } else if (url.includes('/api/add')) {
                        api.addStatus = resp.status();
                        api.add = await resp.json();
                    }
                } catch (_) { /* ignore non-json */ }
            });

            page.on('request', async (req) => {
                if (DRY_RUN && req.method() === 'POST' && req.url().includes('/api/add')) {
                    log('🛑 [DRY-RUN] 拦截 POST /api/add, 不提交');
                    log('   body:', req.postData());
                }
            });

            // 收集页面 console 报错，用于站点前端异常时在日志里留证据
            const consoleErrors = [];
            page.on('console', (m) => {
                if (m.type() === 'error') consoleErrors.push(String(m.text()).slice(0, 200));
            });
            page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String(e.message).slice(0, 200)));

            if (DRY_RUN) {
                await page.route('**/api/add', async (route) => {
                    await route.fulfill({
                        status: 200,
                        contentType: 'application/json',
                        body: JSON.stringify({
                            code: 200,
                            data: { id: 0, out_trade_no: 'DRY_RUN_NO_ORDER' },
                            msg: '订单创建成功(模拟未提交)',
                        }),
                    });
                });
            }

            log('\n════════════════════════════════════');
            const qqMask = maskQQ(qq);
            log('处理 QQ:', qqMask);
            log('════════════════════════════════════');

            // --- 2. 进入下单确认页（优先走低风控路径：商品页点「立即购买」打开订单抽屉，
            //    抽屉内嵌验证码，与手动操作路径一致；兜底再进入下单确认页 #/order-confirm/...
            //    弹窗门禁形态。站点偶发渲染异常：Vue 组件挂载抛错导致控件不渲染，
            //    表现为 QQ 输入框长时间不存在，重新进入页面重试即可恢复。
            //    ⚠️ 用 page.goto 整页重进，不用 page.reload：本站是 hash 路由 SPA，
            //    reload() 实测会卡到 domcontentloaded 超时；goto 才能拿到全新 Vue 实例。---
            log('步骤 2: 进入下单确认页（优先商品页立即购买抽屉，兜底下单确认页）...');
            let orderReady = false;

            // 优先：商品页点「立即购买」→ 打开订单抽屉（抽屉内嵌验证码，低风控，与手动一致）
            //    ⚠️ 必须用桌面视口：视口决定站点渲染哪种形态（见 VIEWPORT_DESKTOP 注释）。
            //    桌面 1280×800：抽屉里直接有 QQ / 支付方式 / 验证码输入框，填完点「免费领取」即提交。
            //    移动 390×844：抽屉里只有 QQ / 支付方式，验证码要等点「免费领取」后弹「安全验证」对话框。
            //    所以这里临时切桌面视口拿抽屉内嵌形态，抽屉没开成才切回移动视口走弹窗兜底。
            {
                try {
                    await page.setViewportSize({ ...VIEWPORT_DESKTOP });
                    await page.goto(`${SITE}/#/goods/${GOODS_ID}`,
                        { waitUntil: 'domcontentloaded', timeout: 45000 });
                    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
                    await sleep(2500);
                    const buyBtn = page.locator('.pd-dock-buy, .pd-buy').first();
                    await buyBtn.waitFor({ state: 'visible', timeout: 15000 });
                    await buyBtn.click({ force: true });
                    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
                    await sleep(2500);
                    const drawerQq = await page.locator('.el-drawer input[placeholder="请输入QQ号码"]').count();
                    if (drawerQq > 0) {
                        orderReady = true;
                        log('   商品页立即购买抽屉：下单确认页就绪（抽屉内嵌形态）');
                    } else {
                        log('   商品页立即购买未打开订单抽屉，回退到下单确认页');
                    }
                } catch (_) {
                    log('   商品页立即购买未打开抽屉（或按钮缺失），回退到下单确认页');
                }
                if (!orderReady) {
                    await page.setViewportSize({ ...VIEWPORT_MOBILE }).catch(() => {});
                }
            }

            // 兜底：下单确认页（弹窗门禁形态），遇渲染异常重试最多 3 次
            if (!orderReady) {
                log('步骤 2: 进入下单确认页 #/order-confirm/' + GOODS_ID + '...');
                for (let retry = 1; retry <= 3; retry++) {
                    await page.goto(`${SITE}/#/order-confirm/${GOODS_ID}`,
                        { waitUntil: 'domcontentloaded', timeout: 45000 });
                    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
                    await sleep(2500);
                    const hasQq = await page.locator('input[placeholder="请输入QQ号码"]').count();
                    if (hasQq > 0) { orderReady = true; break; }
                    if (retry === 3) {
                        log('   ⚠️ 下单页 3 次重试仍无 QQ 输入框（站点前端渲染异常），中止');
                        throw new Error('下单页渲染失败: QQ 输入框未出现（站点前端异常）');
                    }
                    log(`   第 ${retry} 次重试：下单页渲染失败（input 总数=${await page.locator('input').count()}），重新进入页面再试...`);
                    await sleep(1000);
                }
            }

            // --- 3. 填 QQ ---
            log('步骤 3: 填写 QQ 号...');
            const qqInput = page.locator('input[placeholder="请输入QQ号码"]').first();
            await qqInput.waitFor({ state: 'visible', timeout: 25000 });
            await qqInput.fill(qq);
            await sleep(800);

            // 触发一次价格预览, 确认商品仍免费。
            // 站点 PreviewPrice 响应实测要 10-20 秒才返回（带防抖延迟），
            // 之前只等 1.5 秒就往下走，导致带号预览还没回来就点了领取。
            await qqInput.blur().catch(() => {});
            let previewGot = false;
            for (let i = 0; i < 40; i++) {   // 最多等 40 秒
                await sleep(1000);
                if (api.preview) { previewGot = true; break; }
            }
            if (previewGot) {
                log('   PreviewPrice:', JSON.stringify(api.preview.data || api.preview));
                const d = api.preview.data || {};
                if (d.is_free === false) {
                    throw new Error(`该商品已非免费 (final_price=${d.final_price}), 中止`);
                }
            } else {
                log('   ⚠️ 预览响应超时（站点响应偏慢），继续尝试领取');
            }

            // --- 4. 验证码形态检测 → 分流 ---
            // 两种形态互斥：
            //   A. 弹窗门禁：点「免费领取」之后才渲染 el-dialog「安全验证」，提交按钮「验证并下单」
            //   B. 抽屉内嵌：验证码直接在订单确认容器里，无需先点；提交按钮就是「免费领取」（不禁用）
            // 关键顺序：先查验证码是否已存在（B），没有才去点按钮触发（A）。
            //   旧逻辑一律先点 → B 形态下点了会被前端拦截弹「请输入验证码」，白费一次；
            //   A 形态下不点则门禁永远不出现 → 干等 60 秒假超时。
            const claimBtn = claimSubmitBtn(page);
            await claimBtn.waitFor({ state: 'visible', timeout: 15000 });
            await sleep(400);

            // 先探测是否已有内嵌验证码（抽屉形态）
            let captchaMode = await detectCaptchaMode(page, 3000);

            if (captchaMode === 'none') {
                // 没有现成验证码 → 点一次触发弹窗门禁
                log('步骤 4: 点击「免费领取」触发安全验证...');
                await claimBtn.click({ force: true });
                captchaMode = await detectCaptchaMode(page, 15000);
            } else {
                log(`步骤 4: 页面已有验证码（形态: ${captchaMode}），无需点击触发`);
            }

            let captchaResult = null;
            if (captchaMode !== 'none') {
                log(`步骤 4: 检测到验证码（${captchaMode === 'dialog' ? '弹窗门禁' : '抽屉内嵌'}），走 OCR 识别流程...`);
                captchaResult = await solveCaptchaAndClaim(page, context, qq, claimBtn, api, captchaMode);
                log(`   验证码流程结束: add=${captchaResult && captchaResult.add ? JSON.stringify(captchaResult.add) : '无响应'}`);
            } else {
                log('步骤 4: 未出现验证码，持续复查验证码是否出现...');
                // 站点偶发静默拦截（不给验证码、也不发 /api/add，如 CI 数据中心 IP 被风控）时，
                // 验证码可能延迟很久才出现（实测本地最多 46 秒后才不出现）。
                // 旧逻辑等满 60 秒不复查就直接超时判定失败，会错过「验证码延迟出现」的情况。
                // 现在每 3 秒复查一次，一旦出现就立即转 OCR 流程。
                let captchaSeen = false;
                const startNoCaptcha = Date.now();
                const waitTimeout = 90 * 1000;   // 最多等 90 秒（比原 60 秒更长，给延迟出现留窗口）
                for (let i = 0; i < 30; i++) {
                    await sleep(3000);
                    if (Date.now() - startNoCaptcha > waitTimeout) break;
                    if (await detectCaptchaMode(page, 1000)) { captchaSeen = true; break; }
                }
                if (captchaSeen) {
                    log('步骤 4: 复查到验证码（延迟出现），转 OCR 识别流程...');
                    captchaMode = await detectCaptchaMode(page, 15000);
                    // ⚠️ 关键：验证码延迟出现时，弹窗/抽屉可能还没渲染完（.captcha-input 在 DOM 里
                    //    但不可见），直接 fill 会超时。先等输入框真正可见，再走 OCR 填码。
                    //    再兜底：若 15 秒后输入框仍不可用（站点风控导致弹窗渲染后很快关闭），
                    //    重新点击「免费领取」触发一次稳定弹窗，再等输入框可见。
                    let inputReady = false;
                    try {
                        await page.locator('.captcha-input').first().waitFor({ state: 'visible', timeout: 15000 });
                        inputReady = true;
                    } catch (_) {
                        log('   ⚠️ 验证码输入框 15 秒内仍不可见，重新点击「免费领取」触发稳定弹窗...');
                        try {
                            const reTrigger = claimSubmitBtn(page);
                            await reTrigger.click({ force: true });
                            await sleep(3000);
                            await page.locator('.captcha-input').first().waitFor({ state: 'visible', timeout: 15000 });
                            inputReady = true;
                        } catch (e) {
                            inputReady = false;
                            log('   ⚠️ 重新触发后验证码输入框仍不可见（站点风控导致弹窗不稳定），中止验证码流程');
                        }
                    }
                    if (!inputReady) {
                        // 不 throw：走主流程既有 captcha 判定，让汇总/结果文件正常写出。
                        // 否则 throw 会跳过 writeResultFile 和汇总，aggregate 只会看到「序号 X 未返回结果」，
                        // 真正的原因（弹窗不稳定）会丢失。
                        // 通过设置 stopReason/stopCode 让汇总段据此写出结果并退出（code=3），
                        // 并 push 一条结果进 results 供 writeResultFile 写出。
                        const unstableMsg = '验证码弹窗不稳定：输入框不可用，站点风控导致无法自动识别验证码，需手动领取';
                        results.push({ qq, qqMask, code: 3, status: 'captcha', msg: unstableMsg });
                        stopReason = unstableMsg;
                        stopCode = 3;
                        log(`步骤 5: ${unstableMsg}`);
                    }
                    if (!stopReason) {
                        captchaResult = await solveCaptchaAndClaim(page, context, qq, claimBtn, api, captchaMode);
                        log(`   验证码流程结束: add=${captchaResult && captchaResult.add ? JSON.stringify(captchaResult.add) : '无响应'}`);
                    }
                } else {
                    log(`步骤 4: 持续等待 ${Math.round(waitTimeout / 1000)} 秒仍未出现验证码`);
                    if (consoleErrors.length) {
                        log('   页面 console 报错（便于定位站点前端异常）:');
                        consoleErrors.forEach((e) => log('     ' + e));
                    }
                    log('步骤 5: 等待服务器响应...');
                    // 等结果（最多 60 秒）
                    let addGot = false;
                    for (let j = 0; j < 60; j++) {
                        await sleep(1000);
                        if (api.add) { addGot = true; break; }
                    }
                    if (!addGot) {
                        log(`   ⚠️ 等待 ${60} 秒仍未收到 /api/add 响应（站点响应超时）`);
                    }
                }
            }

            // 若已设置中止原因（如验证码弹窗不稳定）：已 push 结果并设置 stopReason/stopCode，
            // 直接关闭 page 走汇总段（汇总段会按 stopReason 写出结果文件、退出码 code=3），
            // 跳过后续判定（避免重复 push 结果）。
            if (stopReason) {
                await page.close().catch(() => {});
            } else {
            let pageText = '';
            try { pageText = await page.innerText('body'); } catch (_) {}

            log('\n--- PreviewPrice ---');
            log(api.preview ? JSON.stringify(api.preview, null, 1) : '(未捕获)');
            log('\n--- add ---');
            log(api.add ? JSON.stringify(api.add, null, 1) : '(未捕获)');

            // 判定（qqCode 用于退出码；status 用于文案区分：领取成功 / 今日已领过 / 额度限制…）
            // 额度限制可能出现在**任一阶段**：
            //   - PreviewPrice 阶段：「检查免费商品失败: 本商品可购买或领取的名额不足，请稍后重试」
            //   - /api/add 阶段：「名额不足」
            // 两个阶段都要查，否则会被误判成「领取失败」。
            const addMsg = api.add && api.add.msg ? String(api.add.msg) : '';
            // api.preview 现在只可能是「带号」的预览响应（上游已按请求体过滤掉空表单那条），
            // 所以这里的 previewMsg 是可信的额度信号。
            const previewMsg = api.preview && api.preview.msg ? String(api.preview.msg) : '';
            const isQuota = addMsg.includes('名额不足') || previewMsg.includes('名额不足');
            let qqCode = 1;
            let qqStatus = 'failed';
            let resultMsgPending = '';   // 需要写进结果文件的原因（超时等特殊情况）
            if (isQuota) {
                // 额度限制：站点会话/IP 短窗口额度已用尽（非风控、非每日一次）。
                // 优先于「成功」判定：PreviewPrice 阶段报名额不足时，后续 /api/add 不会真正下单，
                // 但页面上可能仍出现 add 的请求/响应，不能据此判成「领取成功」。
                qqCode = 1;
                qqStatus = 'quota';
                const quotaMsg = addMsg.includes('名额不足') ? addMsg : previewMsg;
                log(`\n⚠️ 额度限制  QQ=${qqMask}  ${quotaMsg}`);
                log('   （站点会话/IP 短窗口领取额度已用尽，非风控；矩阵模式下后续 job 会用新 IP）');
            } else if (api.add && (api.add.code === 200 || api.add.succ === 1)) {
                qqCode = 0;
                qqStatus = 'success';
                const d = api.add.data || {};
                const outNo = DRY_RUN ? '(dry-run, 未真实提交)' : (d.out_trade_no || '?');
                log(`\n✅ 领取成功  QQ=${qqMask}  订单id=${d.id ?? '?'}  out_trade_no=${outNo}`);
            } else if (addMsg.includes('已') && (addMsg.includes('领取') || addMsg.includes('下单') || addMsg.includes('购买'))) {
                qqCode = 0;
                qqStatus = 'already';
                log(`\n⏭️ 今日已领过  QQ=${qqMask}  ${addMsg}`);
            } else if (addMsg.includes('登录') || (api.add && api.add.code === 4)) {
                qqCode = 2;
                qqStatus = 'login';
                log(`\n🔒 需要登录  QQ=${qqMask}  ${addMsg || 'code=4'}`);
            } else if (addMsg.includes('验证') || addMsg.includes('验证码') || (api.add && api.add.code === 2)) {
                qqCode = 3;
                qqStatus = 'captcha';
                log(`\n🔐 需要验证码  QQ=${qqMask}  ${addMsg || 'code=2'}`);
            } else if (pageText.includes('订单创建成功')) {
                qqCode = 0;
                qqStatus = 'success';
                log(`\n✅ 订单创建成功  QQ=${qqMask}  (页面确认)`);
            } else if (!api.add) {
                // 没收到 /api/add 响应 —— 是「响应超时」，不是「领取被拒」。
                // 服务端可能已经下单成功，只是响应没回来，误报成单纯失败会误导，
                // 所以用 failed 但 msg 说清「未收到响应 + 可能已下单」。
                qqCode = 1;
                qqStatus = 'failed';
                const timeoutMsg = `未收到下单响应（等待 ${60}s，站点响应超时；服务端可能已实际下单，请核对后重试）`;
                log(`\n❌ 未收到下单响应  QQ=${qqMask}`);
                log('   （等待 ' + 60 + ' 秒仍无 /api/add 响应；服务端可能已实际下单，请到站点核对，避免重复领取）');
                resultMsgPending = timeoutMsg;
            } else {
                qqCode = 1;
                qqStatus = 'failed';
                log(`\n❌ 领取失败  QQ=${qqMask}  ${addMsg || JSON.stringify(api.add)}`);
            }
            // msg 存「本次状态的原因」：额度限制取额度相关的消息（可能来自 PreviewPrice 阶段），
            // 其余状态取 /api/add 的消息；成功/已领过不需要额外说明，留空。
            let resultMsg = '';
            if (qqStatus === 'quota') {
                resultMsg = addMsg.includes('名额不足') ? addMsg : previewMsg;
            } else if (qqStatus !== 'success' && qqStatus !== 'already') {
                resultMsg = resultMsgPending || addMsg || '';
            }
            results.push({ qq, qqMask, code: qqCode, status: qqStatus, msg: resultMsg });
            // 关闭 page，释放资源
            await page.close().catch(() => {});
            }
        }

        // 汇总
        const ok = results.filter((r) => r.code === 0).length;
        const fail = results.length - ok;
        const unprocessed = 0;   // 一次只跑 1 个号，不存在未处理的号
        log('\n════════ 汇总 ════════');
        for (const r of results) {
            const m = meta(r.status);
            log(`  ${m.mark} ${r.qqMask || maskQQ(r.qq)}  ${m.label}`);
        }
        if (stopReason) {
            log(`⚠️ 已中止：${stopReason}，${unprocessed} 个 QQ 未处理`);
            code = stopCode;
        } else if (fail === 0) {
            code = 0;
        } else {
            // 一次只跑 1 个号：保留具体退出码（2=需要登录 / 3=需要验证码 / 1=其它失败），
            // 便于调用方区分「要人工处理」和「普通失败」。
            const last = results[results.length - 1];
            code = (last && last.code) || 1;
        }

        // 写结果文件（供 GitHub Actions 汇总 job 合并成一条消息推送）
        const resultFile = writeResultFile(results, { stopReason, stopCode, unprocessed });
        if (resultFile) {
            log(`📄 结果已写入：${resultFile}`);
        }

        // 推送通知（Telegram + wxpush）
        // PUSH_MODE=none 时不推送（GitHub Actions 矩阵模式：worker 只写结果，由汇总 job 统一推一条）
        {
            const pushMode = (process.env.PUSH_MODE || 'all').trim().toLowerCase();
            if (pushMode === 'none' || pushMode === 'off' || pushMode === '0') {
                log('\n🔇 PUSH_MODE=none，本次不推送（结果已写文件，交由汇总 job 统一推送）');
            } else {
                const report = buildReport(
                    results.map((r) => ({ qq: r.qqMask || maskQQ(r.qq), status: r.status, msg: r.msg })),
                    { unprocessed, aborted: !!stopReason }
                );
                log('\n📤 推送通知...');
                await notifier.notify(report.title, report.text);
            }
        }
    } catch (e) {
        code = 10;
        console.error('\n❌ 流程异常:', e.message);
        try {
            const pushMode = (process.env.PUSH_MODE || 'all').trim().toLowerCase();
            if (pushMode !== 'none' && pushMode !== 'off' && pushMode !== '0') {
                await notifier.notify('🛑 名片赞领取异常', `流程异常：${e.message}`);
            }
        } catch (_) { /* 推送失败不影响退出码 */ }
    } finally {
        await browser.close();
    }

    process.exit(code);
}

main();