/**
 * 第 113 轮护栏 —— 巡检异常通知的第二条渠道：Webhook
 * ============================================================================
 *
 * 本轮是**功能需求**（不是审计修复）：「增加 Webhook 通知，可直接复用 SMTP 相关功能，
 * 当完整性巡检出现问题时邮件通知用户。」拆开是两件事：多一条**并列**的投递渠道，
 * 以及那条渠道必须与邮件**各自独立**地判断「该不该发」。
 *
 * 这里钉住的是六个「看起来做了、其实没做」的形状：
 *
 *  ① **没配 SMTP 也能通知**。这是本轮最容易被做错的一点 —— 如果实现里让 Webhook 走
 *     「先确认 SMTP 配好了」那道闸，那么没配发信服务器的实例（正是最需要 Webhook
 *     的那批）依旧收不到任何东西，而界面上一切正常。
 *  ② **两条渠道的状态必须分开**。共用一份签名时：邮件成功会把「这批已通知」推进掉，
 *     于是 Webhook 那次失败就永远补不上（反过来亦然）。这是隐藏最深的一种：
 *     单看每条渠道的代码都对，组合起来才漏。
 *  ③ **Webhook 地址是凭据**（企业微信 `?key=` / 钉钉 `?access_token=` / 飞书路径末段）。
 *     它绝不能进日志、不能原样回给前端 —— 后者等于把「往群里发消息」的能力
 *     交给任何打开设置页的人。
 *  ④ **HTTP 200 不等于成功**。三家机器人在参数错误时照样回 200，真正的结论在
 *     `errcode` / `code` 里。只看状态码会把「地址填错」记成「已通知」。
 *  ⑤ **地址是服务端去访问的** ⇒ SSRF 面。必须复用 `endpoint-guard` 的判据，
 *     而不是自己写一份「只判 http/https」的宽松版本。
 *  ⑥ **测试推送不得污染真实告警的冷却**：点一次「发送测试」就把签名推进掉，
 *     等于用一次测试把下一轮真告警静音。
 *
 * ## 隔离
 *
 * 每个用例独占一个临时数据目录并清 `server` 侧模块缓存；SMTP 一律用 `require.cache`
 * 换掉 `sendMail`（真模块 + 只换边界）；Webhook 对端是**本机真起的 http 服务器**
 * （`ALLOW_LOOPBACK_ENDPOINT=1`，在 require 任何 server 模块之前设好 ——
 * `endpoint-guard` 在**加载期**就把这个开关读成模块级常量，之后再改环境变量无效）。
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');

const {
  assert, assertEqual, ROOT, makeTempDir, cleanupTempDir, request,
} = require('./helpers.js');

/**
 * ⚠️ 必须在 require 任何 `server/**` 模块之前设置：`endpoint-guard.js` 把这两个开关
 * 读成了模块级常量。设在后面不会报错，只会让「指向本机桩服务器」的用例莫名其妙
 * 被判成 SSRF 而 400。
 */
process.env.ALLOW_LOOPBACK_ENDPOINT = '1';

const slot = makeTempDir('r113-slot-');
process.env.S3_DATA_DIR = slot.dir;

const SERVER = (...p) => path.join(ROOT, 'server', ...p);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const readSrc = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

/** 清掉 server 侧模块缓存（数据目录、SMTP 桩、endpoint-guard 的环境变量都要重新绑定） */
function clearServerCache() {
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(path.join(ROOT, 'server'))) delete require.cache[k];
  }
}

/** 全新的模块集合；`sendMail` 可换成桩（必须在 `integrity-notify` 加载之前塞进去） */
function fresh(sendMail) {
  clearServerCache();
  const smtpPath = SERVER('smtp.js');
  const realSmtp = require(smtpPath);
  require.cache[smtpPath] = {
    id: smtpPath,
    filename: smtpPath,
    loaded: true,
    exports: Object.assign({}, realSmtp, { sendMail }),
  };
  return {
    configStore: require(SERVER('config-store.js')),
    notify: require(SERVER('integrity-notify.js')),
    webhook: require(SERVER('webhook.js')),
    integrity: require(SERVER('integrity.js')),
  };
}

/**
 * 起一个**真的** HTTP 服务器充当 Webhook 对端。
 *
 * handler 返回 `{status, body}`；收到的请求体逐条记下来（`hits`），用于证明
 * 「发了几次、发的是什么」。用真服务器而不是桩 `postJson`，是因为本轮要验证的
 * 恰是「从鉴权到出站」这一整段：URL 校验、报文形状、超时、状态码判定。
 */
async function serveHook(handler) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let json = null;
      try { json = JSON.parse(body); } catch (e) { json = null; }
      hits.push({ url: req.url, json, raw: body });
      const r = handler ? handler(req, json) : { status: 200, body: '{"ok":true}' };
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(r.body || '');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return {
    hits,
    url: `http://127.0.0.1:${port}/hook`,
    failUrl: `http://127.0.0.1:${port}/fail`,
    close: () => new Promise((r) => srv.close(r)),
  };
}

/**
 * 起一个「配好通知」的实例：独立数据目录 + 可选 SMTP / 两条渠道开关。
 *
 * `opts.smtp === false` 用来造「没配发信服务器」的世界 —— 这正是 Webhook 要覆盖的主场景。
 */
async function withInstance(label, opts, fn) {
  const o = opts || {};
  const dir = makeTempDir(`r113-${label}-`);
  const prevDir = process.env.S3_DATA_DIR;
  process.env.S3_DATA_DIR = dir.dir;
  const mails = [];
  const sendMail = async (msg) => {
    mails.push(msg);
    if (o.failMail) throw new Error('SMTP 连接超时');
    return { ok: true };
  };
  let m = null;
  try {
    m = fresh(sendMail);
    await m.configStore.addUser({ username: 'root', password: 'RootPass123', role: 'root' });
    m.configStore.flushPending();
    await wait(120);
    m.configStore.getMasterKey();
    if (o.smtp !== false) {
      m.configStore.saveSmtp({
        enabled: true, host: 'smtp.example.com', port: 587, secure: false,
        user: 'bot', password: 'x', from: 'bot@example.com', fromName: 'Kepler',
      });
    }
    m.configStore.saveIntegrityNotify({
      enabled: o.email === true,
      email: o.email === true ? (o.address || 'ops@example.com') : '',
      webhook: { enabled: o.hook === true, url: o.hookUrl || '' },
    });
    m.configStore.flushPending();
    await wait(120);
    return await fn(Object.assign({ mails, dir: dir.dir }, m));
  } finally {
    try { if (m) m.configStore.flushPending(); } catch (e) { /* 尽力而为 */ }
    await wait(50);
    process.env.S3_DATA_DIR = prevDir;
    await cleanupTempDir(dir.dir, { label: `r113-${label}-` });
  }
}

/** 一轮「查出 1 个丢失对象」的结果（形状与 `integrity.runOnce()` 一致） */
function badResult(extra) {
  return Object.assign({
    at: '2026-11-05T05:00:00.000Z',
    durationMs: 12, scanned: 3, ok: 2, bad: 1, skipped: 0, buckets: 1,
    findings: [{ bucket: 'b1', key: 'docs/a.txt', mode: 'crypto', verdict: 'missing', detail: '云端已无此对象（HEAD 404 / NoSuchKey）' }],
  }, extra || {});
}

const T0 = Date.parse('2026-11-05T05:00:00.000Z');

/* ============================ ① 配置 ============================ */

test('R113-01 · Webhook 配置：默认关闭；只改邮件不得清空已配好的地址；旧配置读盘补齐', async () => {
  await withInstance('cfg', {}, async ({ configStore }) => {
    const d = configStore.getIntegrityNotify();
    assertEqual(d.webhook.enabled, false, '默认必须关闭（往外发通知是管理员的选择）');
    assertEqual(d.webhook.url, '', '默认没有地址');

    configStore.saveIntegrityNotify({ webhook: { enabled: true, url: 'https://example.com/hook' } });
    assertEqual(configStore.getIntegrityNotify().webhook.enabled, true, '开关应落盘');
    assertEqual(configStore.getIntegrityNotify().webhook.url, 'https://example.com/hook', '地址应落盘');

    /**
     * 核心一条：邮件侧的部分写入**不得**把这个地址清掉。
     * `saveIntegrityNotify` 若写成「整体替换 notify」，一次只带 `email` 的提交就会
     * 把 webhook 归一成空 —— 表现为「改了个邮箱，群通知悄悄失效」。
     */
    configStore.saveIntegrityNotify({ enabled: true, email: 'ops@example.com' });
    const after = configStore.getIntegrityNotify();
    assertEqual(after.webhook.enabled, true, '只改邮件不得关掉 Webhook');
    assertEqual(after.webhook.url, 'https://example.com/hook', '只改邮件不得清空 Webhook 地址');
    assertEqual(after.email, 'ops@example.com', '邮件地址应更新');

    /** 历史配置（完全没有 integrity 段）读出来必须是完整结构 */
    configStore.save({ integrity: undefined });
    const legacy = configStore.getIntegrityNotify();
    assertEqual(legacy.webhook.enabled, false, '缺这一段时应补齐为关闭');
    assertEqual(legacy.webhook.url, '', '缺这一段时应补齐为空地址');

    /** 脏值：`enabled: 'true'`（字符串）不得被当成真 */
    configStore.saveIntegrityNotify({ webhook: { enabled: 'true' } });
    assertEqual(configStore.getIntegrityNotify().webhook.enabled, false, '只认真正的 true');
  });
});

/* ============================ ② 地址校验 ============================ */

test('R113-02 · 地址校验复用 SSRF 判据，且错误文案不含原地址（它是凭据）', () => {
  const m = fresh(async () => ({ ok: true }));
  const w = m.webhook;

  const bad = [
    ['ftp://example.com/hook', '协议'],
    ['https://169.254.169.254/latest/meta-data/', '元数据'],
    ['https://metadata.google.internal./x', '元数据'],
    ['http://example.com/hook', 'https'],
    ['https://user:pass@example.com/hook', '内嵌'],
    ['https://example.com/hook\nX: y', '换行'],
    ['not-a-url', '格式'],
  ];
  for (const [input, why] of bad) {
    let err = null;
    try { w.assertSafeUrl(input); } catch (e) { err = e; }
    assert(err, `${why}：${JSON.stringify(input)} 必须被拒绝 —— 地址是服务端去访问的，宽松校验就是 SSRF`);
    assertEqual(err.status, 400, `${why}：应当是可回 400 的入参错误`);
    assert(err.message.indexOf('service') < 0, '错误文案应已换成本处的名词');
  }

  // 元数据地址的报错必须说清「为什么不行」，而不是一句「地址非法」
  let meta = '';
  try { w.assertSafeUrl('https://169.254.169.254/x'); } catch (e) { meta = e.message; }
  assert(meta.indexOf('元数据') > 0, '元数据地址要单独说明，否则运维会以为是格式问题：' + meta);

  assertEqual(w.assertSafeUrl(''), '', '空串表示「这一路没配」，由调用方决定');
  assertEqual(w.assertSafeUrl('https://example.com/hook'), 'https://example.com/hook', 'https 正常地址应放行');
  assertEqual(w.assertSafeUrl('  https://example.com/hook  '), 'https://example.com/hook', '首尾空白应被裁掉');

  /**
   * 脱敏：只留 `协议 + 主机 + 第一段路径`。
   * 三家的凭据位置不同（企业微信 query、飞书路径末段），所以 query 与第二段之后都不能留。
   */
  const cases = [
    ['https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SECRET-KEY', 'SECRET-KEY'],
    ['https://open.feishu.cn/open-apis/bot/v2/hook/uuid-SECRET', 'uuid-SECRET'],
    ['https://oapi.dingtalk.com/robot/send?access_token=SECRET-TOKEN', 'SECRET-TOKEN'],
  ];
  for (const [url, secret] of cases) {
    const r = w.redactUrl(url);
    assert(r.indexOf(secret) < 0, `脱敏后不得含凭据：${r}`);
    assert(r.indexOf('https://') === 0, '脱敏后仍要能看出是哪一家：' + r);
  }
});

/* ============================ ③ 报文形状 ============================ */

test('R113-03 · 报文按地址识别厂商；超长正文按字节截断；HTTP 200 + errcode≠0 算失败', () => {
  const w = require(SERVER('webhook.js'));
  const text = '第一行\n第二行';

  const wecom = w.buildPayload('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=1', text);
  assertEqual(wecom.vendor, 'wecom', '企业微信地址应被识别');
  assertEqual(JSON.stringify(wecom.payload), JSON.stringify({ msgtype: 'text', text: { content: text } }),
    '企业微信要的是 {msgtype, text:{content}}');

  const ding = w.buildPayload('https://oapi.dingtalk.com/robot/send?access_token=1', text);
  assertEqual(ding.vendor, 'dingtalk', '钉钉地址应被识别');
  assertEqual(JSON.stringify(ding.payload), JSON.stringify({ msgtype: 'text', text: { content: text } }),
    '钉钉与企业微信同形，但仍是两条分支（地址不同、上限不同）');

  const feishu = w.buildPayload('https://open.feishu.cn/open-apis/bot/v2/hook/x', text);
  assertEqual(feishu.vendor, 'feishu', '飞书地址应被识别');
  assertEqual(JSON.stringify(feishu.payload), JSON.stringify({ msg_type: 'text', content: { text } }),
    '飞书要的是 snake_case 的 msg_type + content.text（写成 msgtype 会被静默忽略）');

  const slack = w.buildPayload('https://hooks.slack.com/services/T/B/X', text);
  assertEqual(slack.vendor, 'slack', 'Slack 地址应被识别');
  assertEqual(JSON.stringify(slack.payload), JSON.stringify({ text }), 'Slack 只要 {text}');

  const generic = w.buildPayload('https://example.com/hook', text, {
    site: 'K', bad: 2, scanned: 5, findings: [{ bucket: 'b', key: 'k', verdict: 'missing' }],
  });
  assertEqual(generic.vendor, null, '认不出的地址走通用格式');
  assertEqual(generic.payload.event, 'kepler.integrity.alert', '通用格式要有事件名，便于自建端分流');
  assertEqual(generic.payload.bad, 2, '通用格式要带计数（机器消费不该去解析正文）');
  assertEqual(generic.payload.findings.length, 1, '通用格式要带明细');

  /**
   * 企业微信 text 上限是 **2048 字节**（不是字符）。超了会被对端整条拒收，
   * 而拒收的报错只会说「内容超长」—— 所以必须自己截，且截在字符边界上。
   */
  const long = w.buildPayload('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=1', '中'.repeat(2000));
  const bytes = Buffer.byteLength(long.payload.text.content, 'utf8');
  assert(bytes <= 2048, `截断后仍超字节上限：${bytes}`);
  assert(long.payload.text.content.endsWith('）'), '截断要留一句「已截断」的说明，别让人以为明细就这么多');
  assertEqual(Buffer.from(long.payload.text.content, 'utf8').toString('utf8'), long.payload.text.content,
    '截断不得劈开多字节字符');

  // 判定：「200 但业务失败」必须算失败
  assertEqual(w.judgeResponse(200, '{"errcode":0,"errmsg":"ok"}').ok, true, 'errcode=0 是成功');
  assertEqual(w.judgeResponse(200, 'ok').ok, true, '非 JSON 回执按状态码算');
  assertEqual(w.judgeResponse(200, '{"code":"ok"}').ok, true,
    '字符串型 code 不是错误码（自建端点常见），别误判成失败');
  const bad200 = w.judgeResponse(200, '{"errcode":93000,"errmsg":"invalid webhook url"}');
  assertEqual(bad200.ok, false, 'HTTP 200 但 errcode≠0 必须算失败 —— 否则「地址填错」会被记成「已通知」');
  assert(bad200.message.indexOf('93000') > 0, '失败消息要带上业务码，否则只能瞎猜：' + bad200.message);
  assertEqual(w.judgeResponse(500, 'oops').ok, false, '5xx 是失败');
  assertEqual(w.judgeResponse(302, '').ok, false,
    '3xx 是失败：跟随跳转等于把正文送去一个**没过**地址校验的地方');
});

/* ============================ ④ 真的发出去（不依赖 SMTP） ============================ */

test('R113-04 · 没配 SMTP 也能通知：Webhook 单独启用时真的 POST 到对端', async () => {
  const hook = await serveHook();
  try {
    await withInstance('nosmtp', { smtp: false, email: false, hook: true, hookUrl: hook.url }, async ({ notify, mails }) => {
      const r = await notify.maybeNotify(badResult(), T0);
      assertEqual(r.sent, true, '只配了 Webhook 也必须能发出去 —— 这正是它存在的理由');
      assertEqual(r.channels.webhook.sent, true, 'Webhook 渠道应成功');
      assertEqual(r.channels.email.reason, 'disabled', '邮件没开，如实回答 disabled');
      assertEqual(mails.length, 0, '不该尝试发邮件');
      assertEqual(hook.hits.length, 1, '对端应收到一次请求');

      const got = hook.hits[0];
      assertEqual(got.json.event, 'kepler.integrity.alert', '通用格式的事件名');
      assertEqual(got.json.bad, 1, '计数应随报文走');
      assert(got.json.text.indexOf('b1 / docs/a.txt') > 0, '正文要写清是哪个桶的哪个对象');
      assert(got.json.text.indexOf('已丢失') > 0, '结论要用中文，不把 missing 甩给群里的人');
    });
  } finally {
    await hook.close();
  }
});

test('R113-05 · 两条渠道的冷却状态彼此独立（一条失败不会把另一条的告警吃掉）', async () => {
  const hook = await serveHook();
  try {
    /* ── 方向一：邮件失败、Webhook 成功 ── */
    await withInstance('indep', { email: true, hook: true, hookUrl: hook.url, failMail: true }, async ({ notify }) => {
      let r = await notify.maybeNotify(badResult(), T0);
      assertEqual(r.channels.email.reason, 'error', '邮件这条路失败');
      assertEqual(r.channels.webhook.reason, 'sent', 'Webhook 这条路成功');
      assertEqual(hook.hits.length, 1, 'Webhook 收到 1 次');

      // 6 小时后同一批：Webhook 已在 12 小时冷却内 ⇒ 不重发；邮件退避期（30 分钟）已过 ⇒ 继续重试
      r = await notify.maybeNotify(badResult(), T0 + 6 * 3600 * 1000);
      assertEqual(r.channels.webhook.reason, 'cooldown', '同一批异常不得每 6 小时刷一次群');
      assertEqual(hook.hits.length, 1, 'Webhook 不该再收到请求');
      assertEqual(r.channels.email.reason, 'error', '邮件仍应重试（失败不推进签名）');
    });

    /* ── 方向二：Webhook 失败、邮件成功 ── */
    hook.hits.length = 0;
    let failMode = true;
    const hook2 = await serveHook(() => (failMode ? { status: 500, body: 'boom' } : { status: 200, body: '{"errcode":0}' }));
    try {
      await withInstance('indep2', { email: true, hook: true, hookUrl: hook2.url }, async ({ notify, mails }) => {
        let r = await notify.maybeNotify(badResult(), T0);
        assertEqual(r.channels.email.reason, 'sent', '邮件成功');
        assertEqual(r.channels.webhook.reason, 'error', 'Webhook 失败');
        assertEqual(mails.length, 1, '邮件只发一封');
        assertEqual(hook2.hits.length, 1, 'Webhook 试过一次');

        // 同一批、6 小时后：邮件进冷却（签名已推进）；Webhook 的失败退避已过 ⇒ 必须重试
        failMode = false;
        r = await notify.maybeNotify(badResult(), T0 + 6 * 3600 * 1000);
        assertEqual(r.channels.email.reason, 'cooldown', '邮件成功过，不该再发');
        assertEqual(hook2.hits.length, 2, 'Webhook 上一轮没发出去 ⇒ 这一轮必须重试（否则这条告警永远补不上）');
        assertEqual(r.channels.webhook.reason, 'sent', '重试应当成功');
      });
    } finally {
      await hook2.close();
    }
  } finally {
    await hook.close();
  }
});

/* ============================ ⑤ 什么时候不该发 ============================ */

test('R113-06 · 只有「真异常」才推：bad=0 与 unknown/error 都不推', async () => {
  const hook = await serveHook();
  try {
    await withInstance('gate', { hook: true, hookUrl: hook.url }, async ({ notify }) => {
      let r = await notify.maybeNotify(null, T0);
      assertEqual(r.reason, 'no-bad', '没有结果时不得推');
      r = await notify.maybeNotify(badResult({ bad: 0, ok: 3, findings: [] }), T0);
      assertEqual(r.reason, 'no-bad', 'bad=0 不得推（这条挡的是「每轮发一条问安」）');
      r = await notify.maybeNotify(badResult({
        bad: 0, ok: 2,
        findings: [{ bucket: 'b1', key: 'x', verdict: 'error', detail: '无法确认（403）' }],
      }), T0);
      assertEqual(r.sent, false, '403 / 5xx 是「没查清」，不是「坏了」—— 推出去就是一次假警报');
      assertEqual(hook.hits.length, 0, '以上三种一个字节都不该投递');

      /**
       * ⚠️ 真正困难的是**混合**场景：`bad > 0`（确实有一条坏了）而明细里同时有
       * 「没查清」的对象。此时不能靠 `bad === 0` 那道早退挡住，必须靠
       * `BUMP_VERDICTS` 的筛选 —— 把 403 也列进「异常明细」，等于在一封真警报里
       * 混进一条「无法确认」，收件人会以为两个文件都出事了。
       */
      r = await notify.maybeNotify(badResult({
        bad: 1, ok: 1, skipped: 1,
        findings: [
          { bucket: 'b1', key: 'docs/a.txt', verdict: 'missing', detail: '云端已无此对象' },
          { bucket: 'b1', key: 'docs/unknown.txt', verdict: 'error', detail: '无法确认（403）' },
        ],
      }), T0);
      assertEqual(r.sent, true, '有一条真异常就该推');
      const pushed = hook.hits[0].json;
      assert(pushed.text.indexOf('docs/a.txt') > 0, '真异常要列出来');
      assert(pushed.text.indexOf('docs/unknown.txt') < 0,
        '「没查清」的对象不得出现在异常明细里 —— 那会把一次 403 抖动写成「文件出事了」');
      assertEqual(pushed.findings.length, 1, '结构化明细同样只带真异常');
      assertEqual(pushed.findings[0].verdict, 'missing', '带出去的应是 missing 那条');
    });
  } finally {
    await hook.close();
  }
});

/* ============================ ⑥ 测试推送 ============================ */

test('R113-07 · 测试推送真的发出、且不污染真实告警的冷却', async () => {
  const hook = await serveHook();
  try {
    await withInstance('test-send', { hook: true, hookUrl: hook.url }, async ({ notify }) => {
      const r = await notify.sendTest();
      assertEqual(r.ok, true, '测试推送应成功');
      assertEqual(r.vendor, null, '本机桩是通用格式');
      assertEqual(hook.hits.length, 1, '对端应收到一次');
      assert(hook.hits[0].json.text.indexOf('通道测试') > 0, '测试正文要写明「这是测试」，别让群里的人以为云端出事了');
      assert(hook.hits[0].json.text.indexOf('不是告警') > 0, '要明确说这不是告警');

      const st = notify.status();
      assertEqual(st.webhook.lastSentAt, '', '测试推送**不得**记成「上次告警」');
      assertEqual(st.webhook.lastError, '', '成功不应留错误');

      // 测试之后，真实告警仍应照常发出（若测试推进了签名 / 冷却，这里会是 cooldown）
      const bad = await notify.maybeNotify(badResult(), T0);
      assertEqual(bad.channels.webhook.reason, 'sent', '测试推送不得把真实告警静音');
      assertEqual(hook.hits.length, 2, '真实告警应再发一次');
    });
  } finally {
    await hook.close();
  }
});

/* ============================ ⑦ 路由 ============================ */

/** 只挂 integrity 路由的 app（`req.authUser` 由这里注入，模拟登录态） */
async function serveIntegrity(role) {
  const m = fresh(async () => ({ ok: true }));
  const ctx = require(SERVER('routes/_context.js'));
  const app = ctx.express();
  app.use(ctx.express.json({ limit: '1mb' }));
  app.use((req, res, next) => { req.authUser = role === null ? null : { id: 'u1', role: role || 'admin' }; next(); });
  app.use(require(SERVER('routes/integrity.js')));
  app.use((err, req, res, next) => {
    res.status((err && err.status) || 500).json({ error: (err && err.message) || 'ERR' });
  });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  return { port: srv.address().port, configStore: m.configStore, close: () => new Promise((r) => srv.close(r)) };
}

test('R113-08 · PUT /integrity/notify：坏地址 400、开开关没地址 400、只改邮件不清空 Webhook、响应不含凭据', async () => {
  const dir = makeTempDir('r113-route-');
  const prevDir = process.env.S3_DATA_DIR;
  process.env.S3_DATA_DIR = dir.dir;
  let api = null;
  try {
    api = await serveIntegrity('admin');
    await api.configStore.addUser({ username: 'root', password: 'RootPass123', role: 'root' });
    api.configStore.flushPending();
    await wait(120);
    api.configStore.getMasterKey();

    // 坏协议 / 坏地址 → 400（且此时磁盘上没有任何 Webhook 配置）
    let r = await request(api.port, 'PUT', '/integrity/notify', {
      body: { enabled: false, email: '', webhookEnabled: true, webhookUrl: 'ftp://example.com/hook' },
    });
    assertEqual(r.status, 400, '非 http(s) 协议必须当场拒绝');

    r = await request(api.port, 'PUT', '/integrity/notify', {
      body: { enabled: false, email: '', webhookEnabled: true, webhookUrl: '' },
    });
    assertEqual(r.status, 400, '打开 Webhook 开关却不给地址，等于让管理员以为已经生效');

    // 带凭据的地址：存下来，但**响应里不得出现凭据**
    const secret = 'SECRET-KEY-123456';
    r = await request(api.port, 'PUT', '/integrity/notify', {
      body: {
        enabled: false, email: '',
        webhookEnabled: true, webhookUrl: `https://example.com/hook?key=${secret}`,
      },
    });
    assertEqual(r.status, 200, '合法 https 地址应保存成功');
    assertEqual(r.json.notify.webhook.hasUrl, true, '回包要能看出「已配了地址」');
    assert(JSON.stringify(r.json).indexOf(secret) < 0,
      '响应里不得出现 Webhook 地址原值（它是凭据，前端也不需要它）');
    assert(String(r.json.notify.webhook.url).indexOf('?') < 0, '回给前端的只能是脱敏写法');

    // 只改邮件：Webhook 必须原样保留
    r = await request(api.port, 'PUT', '/integrity/notify', {
      body: { enabled: true, email: 'ops@example.com' },
    });
    assertEqual(r.status, 200, '只改邮件应成功');
    assertEqual(r.json.notify.webhook.enabled, true, '只改邮件不得关掉 Webhook');
    assertEqual(r.json.notify.webhook.hasUrl, true, '只改邮件不得清空 Webhook 地址');

    // GET /integrity 也要带上这两段（卡片只发一个请求就能渲染）
    const g = await request(api.port, 'GET', '/integrity');
    assertEqual(g.status, 200, 'GET /integrity 应可用');
    assertEqual(g.json.notify.webhook.enabled, true, '状态里要带 Webhook 设置');
    assert(JSON.stringify(g.json).indexOf(secret) < 0, 'GET 同样不得回传凭据');

    // 非管理员：403
    const api2 = await serveIntegrity('user');
    try {
      const r2 = await request(api2.port, 'PUT', '/integrity/notify', {
        body: { enabled: false, email: '', webhookEnabled: true, webhookUrl: 'https://example.com/h' },
      });
      assertEqual(r2.status, 403, '非管理员不得改通知设置');
    } finally { await api2.close(); }
  } finally {
    if (api) await api.close();
    process.env.S3_DATA_DIR = prevDir;
    await cleanupTempDir(dir.dir, { label: 'r113-route-' });
  }
});

test('R113-09 · POST /integrity/notify/test：空地址 400、对端失败 502、成功 200 并回脱敏目标', async () => {
  const hook = await serveHook((req) => (req.url === '/fail' ? { status: 500, body: 'boom' } : { status: 200, body: '{"ok":true}' }));
  const dir = makeTempDir('r113-route2-');
  const prevDir = process.env.S3_DATA_DIR;
  process.env.S3_DATA_DIR = dir.dir;
  let api = null;
  try {
    api = await serveIntegrity('admin');
    await api.configStore.addUser({ username: 'root', password: 'RootPass123', role: 'root' });
    api.configStore.flushPending();
    await wait(120);
    api.configStore.getMasterKey();

    let r = await request(api.port, 'POST', '/integrity/notify/test', { body: {} });
    assertEqual(r.status, 400, '一条都没配时应明确说「先填地址」，而不是静默什么都不做');

    r = await request(api.port, 'POST', '/integrity/notify/test', { body: { url: hook.failUrl } });
    assertEqual(r.status, 502, '对端 500 必须如实回失败（前端据此弹错误，而不是「已发送」）');
    assert(String(r.json.error || '').indexOf('500') > 0, '错误里要带状态码：' + r.json.error);

    r = await request(api.port, 'POST', '/integrity/notify/test', { body: { url: hook.url } });
    assertEqual(r.status, 200, '对端 200 应成功');
    assertEqual(r.json.ok, true, '成功标记');
    assertEqual(hook.hits.length, 2, '两次都真的打到对端（失败那次也算一次）');
    assert(String(r.json.target || '').indexOf('127.0.0.1') > 0, '回包应带脱敏后的目标，便于确认「发到哪儿了」');

    // 表单里还没保存的地址也能测（与 POST /smtp/test 同款语义）：测完**不落盘**
    assertEqual(api.configStore.getIntegrityNotify().webhook.url, '',
      '测试推送不得把地址写进配置（它只验证，不保存 —— 先测后存是这张卡片的设计）');
  } finally {
    if (api) await api.close();
    process.env.S3_DATA_DIR = prevDir;
    await cleanupTempDir(dir.dir, { label: 'r113-route2-' });
    await hook.close();
  }
});

/* ============================ ⑧ 超时 ============================ */

test('R113-11 · 超时是**真**的：对端拖着不回就报错，而不是无限等待', async () => {
  /**
   * 一个「收了请求但 1 秒后才回」的对端。
   *
   * 这里刻意不用 8 秒的默认值（太慢），而是显式传 `timeoutMs` —— 参数化本身就是
   * 判据的一部分：写死超时的实现无法被这条用例驱动。
   */
  const slow = http.createServer((req, res) => {
    req.resume();
    setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }, 1000);
  });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  const port = slow.address().port;
  const w = require(SERVER('webhook.js'));
  try {
    const t0 = Date.now();
    let err = null;
    try {
      await w.postJson(`http://127.0.0.1:${port}/hook`, { a: 1 }, { timeoutMs: 150 });
    } catch (e) { err = e; }
    const spent = Date.now() - t0;
    assert(err, '对端拖着不回时必须报超时 —— 否则「巡检发通知」会挂在一次出站请求上');
    assert(/超时/.test(err.message), '错误文案要写明是超时：' + err.message);
    assert(spent < 900, `应在超时窗口附近就放弃（实际 ${spent}ms）；等到对端自己回就说明超时没生效`);
  } finally {
    await new Promise((r) => slow.close(r));
  }
});

/* ============================ ⑨ 静态不变量 ============================ */

test('R113-10 · 静态：地址只经 redactUrl 进日志；不存在跳过证书校验的开关；超时两道都在', () => {
  const hookSrc = readSrc('server', 'webhook.js');
  const notifySrc = readSrc('server', 'integrity-notify.js');

  assert(hookSrc.indexOf('rejectUnauthorized') < 0,
    '不得提供「跳过证书校验」的口径：关掉校验等于把正文（含桶名与文件名）交给链路上的任何人');
  assert(/req\.setTimeout\(timeoutMs/.test(hookSrc),
    '必须保留「无活动」超时，否则对端不响应时这条链会挂到 undici / socket 的默认兜底');
  assert(/deadline = setTimeout\(/.test(hookSrc),
    '必须另有「总时长」硬截止：只挡无活动时，对端一点点吐字节就永远不会触发超时');

  /**
   * 日志里出现的地址**只能**是脱敏形式。
   * 判据落在「addLog 的 detail 表达式里必须调用 redactUrl」上，而不是
   * 「文件里出现过 redactUrl 这个词」—— 后者只要有一处注释提到就满足了（假绿）。
   */
  /**
   * ⚠️ 窗口必须认出 `okDetail:` / `failDetail:` 这两种驼峰写法。
   * 第一版只筛 `detail:`（小写 d），于是两条真正拼地址的模板**根本没被检查**，
   * 而 `R113-09a`（把 redactUrl 换成原值）实测 `fail=0` —— 判据的窗口漏掉了
   * 它要守的那一行，是本项目反复踩的同一类假绿。
   */
  const logLines = notifySrc.split('\n').filter((l) => /[Dd]etail:/.test(l));
  assert(logLines.length >= 4, `应至少有 4 条日志详情（实际 ${logLines.length}）—— 解析口径可能已失效`);
  const addrLines = logLines.filter((l) => /webhook/i.test(l));
  assert(addrLines.length >= 2,
    `拼 Webhook 地址的日志模板应至少 2 条（成功 / 失败各一），实际 ${addrLines.length} —— 窗口失效`);
  for (const l of addrLines) {
    assert(l.indexOf('redactUrl') >= 0,
      '含 Webhook 地址的日志详情必须经 redactUrl 脱敏：' + l.trim());
  }

  // 地址校验必须复用 endpoint-guard（安全策略只有一个实现点）
  assert(/require\('\.\/endpoint-guard'\)/.test(hookSrc),
    '必须复用 endpoint-guard 的 SSRF 判据，不得在这里另写一份宽松版');
  assert(/guard\.assertSafeEndpoint\(/.test(hookSrc), '必须真的调用它（require 了却不用等于没接）');
});
