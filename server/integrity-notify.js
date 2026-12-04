'use strict';

/**
 * 完整性巡检的**异常通知**（R103 邮件 / R113 Webhook）
 * ============================================================================
 *
 * ## 它解决什么
 *
 * 巡检（`integrity.js`）只在**有人打开系统设置页**时才被看见。而它要防的恰恰是
 * 「没人看的那段时间里云端被人动了」—— 结果写进内存、写进操作日志，然后就安静地
 * 躺在那儿，直到下一次有人恰好点开卡片。周期是 6 小时，但「发现」与「被告知」
 * 之间原本可以相隔几天。
 *
 * 所以：**发现真异常时往外发一条通知**。渠道两条，各自独立开关：
 *   - 邮件：走「发信设置（SMTP）」，收件地址由管理员固定填一个（R103）；
 *   - Webhook：POST 一个 JSON 到管理员填的地址（R113）—— 群机器人的通行做法，
 *     企业微信 / 钉钉 / 飞书 / Slack 都自带，不依赖任何 SMTP 服务器。
 *
 * ## 两条渠道为什么**各自**保存状态
 *
 * 「同一批异常不重复轰炸」这件事必须按渠道分别判断，否则会出现一个很隐蔽的
 * 组合故障：邮件发成功了、Webhook 因为地址临时 502 失败了 —— 若共用一份签名，
 * 签名已被邮件推进，下一轮 Webhook 会以为「这批已经通知过了」，于是那条告警
 * **永远补不上**。反过来同样成立（Webhook 成功、SMTP 挂着时，邮件也不该被静音）。
 *
 * 因此：`lastSignature / lastSentAt / lastFailAt / lastError` 是**每渠道一份**，
 * 只有该渠道真的投递成功才推进自己的签名。这个结构是本模块的核心不变量。
 *
 * ## 什么算「异常」（谁有资格触发通知）
 *
 * 只有 `missing` / `size` / `modified` 三种 —— 也就是 `result.bad` 统计的那三种。
 * 刻意**不含**：
 *   - `unknown` / `error`（HEAD 403、5xx、网络不通）：那是「没查清」，不是「坏了」。
 *     把它们算进通知，等于让一次对象存储抖动换来一封「你的数据被篡改了」的惊吓信；
 *   - `ambiguous`（同名桶）与整轮跳过（锁定态 / 元数据损坏）：那是**本系统自己**
 *     的状态问题，运维看界面就能发现，且它的正确处置是「改桶名 / 去解锁」，
 *     不是「去云端抢救数据」。
 * 一句话：**通知的内容必须是「你该去看云端了」，不能是「本系统有点不对劲」。**
 *
 * ## 为什么需要冷却与签名（不能每轮都发）
 *
 * 一轮巡检 6 小时，一天 4 轮。如果一个坏对象一直没人处理，按「有异常就发」算，
 * 收件箱（或群消息）一天会收到 4 条一模一样的 —— 一周之后这个地址就会被规则
 * 丢进垃圾箱，于是**真正新增的异常也被一起忽略**。这是告警系统最经典的死法。
 *
 * 因此判据是「**签名变了** 或 **距上次发送超过冷却期**」：
 *   - 签名 = 本轮所有异常对象的 `结论|桶|键` 排序后拼接。新增一个坏对象、
 *     或某个对象从 `missing` 变成 `size`，签名都会变 ⇒ **立刻发**；
 *   - 签名不变（还是那批老问题）⇒ 每 `COOLDOWN_MS`（默认 12 小时 = 两轮）
 *     **复述一次**，兼顾「别刷屏」与「别忘了它还坏着」。
 *
 * ## 失败怎么办
 *
 * **绝不影响巡检结论**：`maybeNotify()` 自己吞掉所有异常，永不 reject ——
 * 巡检的价值在于「查出来了」，通知只是渠道。发信失败 →
 *   ① 记该渠道的 `lastError` 与操作日志（界面能看到「上次通知失败：…」）；
 *   ② **不推进**该渠道的签名 / `lastSentAt`，下一轮继续重试；
 *   ③ 失败本身有 `FAIL_COOLDOWN_MS`（默认 30 分钟）的退避，避免 SMTP 挂掉
 *      （或 Webhook 对端 502）时每轮都去连一次（那会让巡检耗时被超时拖长）。
 *
 * ⚠️ 通知状态**只在内存里**（与巡检的游标 / 最近结果同款）。进程重启后签名丢失，
 * 于是重启后的第一轮若仍有异常，会**再发一条**。这是刻意接受的一侧偏差：
 * 漏报比重复报贵得多，且重启不是高频事件。
 *
 * ## 隐私边界
 *
 * 通知正文里有**桶名与对象键**（也就是文件名）—— 这些是管理员本来就看得到的信息，
 * 但邮件会经 SMTP 服务器转发、Webhook 会发到第三方群组。未启用 TLS 的 SMTP
 * （明文 25 端口）意味着这些文件名在链路上是明文；Webhook 更是直接把内容交给
 * 对端组织。卡片里的提示与 `Develop_Document.md` 都写明了这一点；
 * 不想承担这个风险的管理员不开启即可（两条渠道默认都关闭）。
 *
 * ⚠️ Webhook 地址**本身是凭据**（`?key=` / `?access_token=` / 路径末段），
 * 因此它从不进日志、也不原样下发给前端 —— 见 `webhook.redactUrl()`。
 */

const configStore = require('./config-store');
const smtp = require('./smtp');
const webhook = require('./webhook');
const statsStore = require('./stats-store');

/** 同一批异常的重述间隔（12 小时 = 默认周期 6 小时的两轮） */
const COOLDOWN_MS = 12 * 60 * 60 * 1000;
/** 发信失败后的退避间隔：SMTP 挂着（或对端 502）时别每轮都去连 */
const FAIL_COOLDOWN_MS = 30 * 60 * 1000;
/** 正文里最多列多少条明细（更多就写「等」—— 通知不是清单，清单在界面里） */
const MAX_LINES = 10;

/** 有资格触发通知的三种结论（与 `result.bad` 的口径**必须一致**） */
const BUMP_VERDICTS = ['missing', 'size', 'modified'];

/** 结论 → 中文（通知用；界面那份在 `public/js/syssettings.js`） */
const VERDICT_CN = { missing: '已丢失', size: '长度不符', modified: '被改写' };

/**
 * 每个渠道一份的内存态（见文件头「两条渠道为什么各自保存状态」）。
 *
 * `sending` 也按渠道分开：邮件发信最长 15 秒，期间 Webhook 不该被它挡住。
 */
function newChannelState() {
  return {
    lastSignature: '',
    lastSentAt: 0,
    lastFailAt: 0,
    lastError: '',
    lastReason: 'never', // 上一次「为什么发 / 为什么没发」，供界面解释
    sending: false,
  };
}

const state = { email: newChannelState(), webhook: newChannelState() };

/** 毫秒时间戳 → ISO 串（0 → 空串，界面据此显示「未发送过」） */
function iso(ms) {
  return ms ? new Date(ms).toISOString() : '';
}

/**
 * 读设置 + 两条渠道是否「接得上」。
 *
 * 锁定态下 `configStore.load()` 会抛 `KEYRING_LOCKED` —— 这时**不猜**，
 * 一律当作「未配置」（巡检本身在锁定态也是整轮跳过，见 `integrity.js`）。
 */
function settings() {
  let n = { enabled: false, email: '', webhook: { enabled: false, url: '' } };
  let smtpConfigured = false;
  try {
    n = configStore.getIntegrityNotify();
    smtpConfigured = configStore.smtpConfigured(configStore.getSmtp());
  } catch (e) {
    // 锁定 / 配置读不出来：保持默认（关闭）。发不发的判断不是这一层该报的错。
  }
  const w = (n && n.webhook) || {};
  return {
    email: {
      enabled: Boolean(n && n.enabled),
      address: (n && n.email) || '',
      smtpConfigured,
    },
    webhook: {
      enabled: Boolean(w.enabled),
      url: w.url || '',
    },
    siteName: (() => {
      try {
        const s = configStore.getSite();
        return (s && s.siteName) || 'Kepler';
      } catch (e) { return 'Kepler'; }
    })(),
  };
}

/**
 * 对外状态（`integrity.state()` 会把它并进去，界面直接渲染）。
 *
 * ⚠️ 邮件那几项**必须留在顶层**（`enabled` / `email` / `smtpConfigured` /
 * `lastSentAt` / `lastError` / `lastReason`）：它们是 R103 起就有的契约，
 * 前端与既有护栏都按这个形状读。Webhook 另起一个子对象，不挤占这些名字。
 */
function status() {
  const st = settings();
  const e = state.email;
  const w = state.webhook;
  return {
    enabled: st.email.enabled,
    email: st.email.address,
    smtpConfigured: st.email.smtpConfigured,
    lastSentAt: iso(e.lastSentAt),
    lastError: e.lastError,
    lastReason: e.lastReason,
    webhook: {
      enabled: st.webhook.enabled,
      hasUrl: Boolean(st.webhook.url),
      /**
       * 脱敏后的地址（`协议 + 主机 + 第一段路径`）：界面据此显示「配的是哪一家」，
       * 又不会把 `?key=` 这种凭据交给浏览器。**绝不**在这里返回原地址。
       */
      url: webhook.redactUrl(st.webhook.url),
      lastSentAt: iso(w.lastSentAt),
      lastError: w.lastError,
      lastReason: w.lastReason,
    },
  };
}

/** 本轮「真异常」的签名：排序后拼接，变化即代表异常集合变了 */
function signatureOf(findings) {
  return (Array.isArray(findings) ? findings : [])
    .filter((f) => f && BUMP_VERDICTS.indexOf(f.verdict) >= 0)
    .map((f) => `${f.verdict}|${f.bucket || ''}|${f.key || ''}`)
    .sort()
    .join('\n');
}

/** 本轮真异常的明细（两条渠道共用同一份筛选口径） */
function findingsOf(result) {
  return (Array.isArray(result.findings) ? result.findings : [])
    .filter((f) => f && BUMP_VERDICTS.indexOf(f.verdict) >= 0);
}

/** 正文里的一行明细（桶名 / 键可能含任意字符，这里只做单行化，不做转义） */
function lineOf(f, i) {
  const where = `${f.bucket || ''} / ${f.key || ''}`;
  const verdict = VERDICT_CN[f.verdict] || f.verdict || '异常';
  const detail = String(f.detail || '').replace(/[\r\n]+/g, ' ');
  return `${i + 1}. ${where}（${verdict}）${detail ? '：' + detail : ''}`;
}

/** 组装纯文本正文（不拼 HTML：SMTP 那侧只发纯文本，Webhook 各家 text 通道也只收纯文本） */
function buildText(result, siteName) {
  const findings = findingsOf(result);
  const shown = findings.slice(0, MAX_LINES);
  const more = findings.length > shown.length
    ? `（仅列前 ${MAX_LINES} 条，完整明细见「系统设置 → 完整性巡检」与操作日志）`
    : '';
  const when = result.at || new Date().toISOString();
  return [
    `${siteName} 的完整性巡检发现 ${result.bad} 个异常对象。`,
    '',
    `巡检时间：${when}`,
    `本轮扫描：${result.scanned} 个对象（正常 ${result.ok}，异常 ${result.bad}，跳过 ${result.skipped}）`,
    '',
    '异常明细：',
    ...shown.map(lineOf),
    ...(more ? [more] : []),
    '',
    '这条通知说明：云端那份密文与本地元数据对不上（被删除 / 长度变了 / 写完之后又被写过）。',
    '请尽快到对象存储控制台核对这几个对象，并确认是否有同步工具、生命周期规则或勒索软件在改动它们。',
    '巡检本身是只读的，它不会修改云端任何对象，也不会替你恢复。',
    '',
    `—— ${siteName} 自动发出的巡检通知，请勿直接回复。`,
    '',
  ].join('\n');
}

/**
 * Webhook 用的正文：**比邮件短**。
 *
 * 群消息是要在手机上被扫一眼的，不是给人归档的。所以只留「谁、多少、哪几条、
 * 该干什么」，去掉邮件的寒暄与签名段（企业微信的 text 上限本来就只有 2048 字节，
 * 邮件那份正文很容易超）。明细条数仍受 `MAX_LINES` 限制。
 */
function buildWebhookText(result, siteName) {
  const findings = findingsOf(result);
  const shown = findings.slice(0, MAX_LINES);
  const more = findings.length > shown.length
    ? [`…另有 ${findings.length - shown.length} 条，完整明细见「系统设置 → 完整性巡检」`]
    : [];
  const when = result.at || new Date().toISOString();
  return [
    `【${siteName}】完整性巡检发现 ${result.bad} 个异常对象`,
    `时间：${when}`,
    `扫描 ${result.scanned} 个（正常 ${result.ok} / 异常 ${result.bad} / 跳过 ${result.skipped}）`,
    '',
    ...shown.map(lineOf),
    ...more,
    '',
    '云端密文与本地元数据对不上（被删除 / 长度变了 / 写完之后又被写过）。',
    '请到对象存储控制台核对；巡检只读，不会修改或替你恢复云端对象。',
  ].join('\n');
}

/** 测试推送用的正文（不含任何巡检结论 —— 它证明的是「这条路通」，不是「有问题」） */
function buildTestText(siteName) {
  return [
    `【${siteName}】完整性巡检通知 · 通道测试`,
    `时间：${new Date().toISOString()}`,
    '',
    '这条消息说明「Webhook 通知」这条路是通的：地址可访问、对端接受了报文。',
    '它不是告警 —— 真正的告警只在巡检查出「已丢失 / 长度不符 / 被改写」时发出。',
  ].join('\n');
}

/**
 * 跑一条渠道的完整判定（开关 → 是否接得上 → 冷却 → 投递）。
 *
 * 抽出来的理由是两条渠道除了「怎么发」以外**必须逐字同构**：少一处冷却判断，
 * 就多一条「每 6 小时刷一次群」的路径。差异全部由 `gate` 提供。
 *
 * @param {'email'|'webhook'} key
 * @param {number} now
 * @param {{enabled:boolean, blocked:string, signature:string, send:Function,
 *          okDetail:Function, failDetail:Function}} gate
 * @returns {Promise<{sent:boolean, reason:string, error?:string}>}
 */
async function runChannel(key, now, gate) {
  const s = state[key];
  if (!gate.enabled) {
    s.lastReason = 'disabled';
    return { sent: false, reason: 'disabled' };
  }
  if (gate.blocked) {
    /**
     * 「还没接上」（没填地址 / SMTP 没配）**不算错误**：记一次 reason 让界面
     * 能说清楚，但绝不逐轮写 warn 日志（那会把操作日志刷满）。
     */
    s.lastReason = gate.blocked;
    return { sent: false, reason: gate.blocked };
  }
  if (s.sending) return { sent: false, reason: 'busy' };

  const sig = gate.signature;
  const sameBatch = sig !== '' && sig === s.lastSignature;
  if (sameBatch && s.lastSentAt && (now - s.lastSentAt) < COOLDOWN_MS) {
    s.lastReason = 'cooldown';
    return { sent: false, reason: 'cooldown' };
  }
  if (s.lastFailAt && (now - s.lastFailAt) < FAIL_COOLDOWN_MS) {
    s.lastReason = 'fail-backoff';
    return { sent: false, reason: 'fail-backoff' };
  }

  s.sending = true;
  try {
    await gate.send();
    /**
     * ⚠️ 顺序：**先发成功，再推进签名**。反过来（先推进）一旦投递抛错，
     * 这批异常就会因为「签名已记住」而被永久跳过 —— 一次 SMTP 抖动换来
     * 「这次的告警永远不会再发」。
     */
    s.lastSignature = sig;
    s.lastSentAt = now;
    s.lastFailAt = 0;
    s.lastError = '';
    s.lastReason = sameBatch ? 'cooldown-elapsed' : 'sent';
    statsStore.addLog({ action: 'integrity.notify', level: 'warn', detail: gate.okDetail(sameBatch) });
    return { sent: true, reason: s.lastReason };
  } catch (e) {
    s.lastFailAt = now;
    s.lastError = (e && (e.message || e.code)) || '未知错误';
    s.lastReason = 'error';
    statsStore.addLog({ action: 'integrity.notify', level: 'warn', detail: gate.failDetail(s.lastError) });
    return { sent: false, reason: 'error', error: s.lastError };
  } finally {
    s.sending = false;
  }
}

/**
 * 决定「这一轮要不要发」，要发就往每条已启用的渠道各发一条。
 *
 * 返回值的 **`sent` / `reason` / `error` 指的是「主渠道」**：邮件启用时是邮件，
 * 否则是 Webhook（R103 起的契约是这三个字段只描述邮件，R113 只是把「都没有」
 * 的情况也归到同一条出口）。逐渠道的结论在 `channels` 里。
 *
 * @param {object} result `integrity.runOnce()` 的本轮结果
 * @param {number} [now] 注入时间（测试用）
 * @returns {Promise<{sent:boolean, reason:string, error?:string, channels?:object}>} **永不 reject**
 */
async function maybeNotify(result, now = Date.now()) {
  try {
    if (!result || !(Number(result.bad) > 0)) return { sent: false, reason: 'no-bad' };
    const st = settings();
    if (!st.email.enabled && !st.webhook.enabled) {
      state.email.lastReason = 'disabled';
      state.webhook.lastReason = 'disabled';
      return { sent: false, reason: 'disabled' };
    }
    const sig = signatureOf(result.findings);

    /**
     * 两条渠道**并发**投递：邮件建连最长 15 秒、Webhook 最长 8 秒，串行会让
     * 「立即巡检」这一轮的收尾多等一整个超时。`runChannel` 内部各自吞掉异常，
     * 所以这里不会出现未处理的 rejection。
     */
    const [emailR, hookR] = await Promise.all([
      runChannel('email', now, {
        enabled: st.email.enabled,
        blocked: !st.email.address ? 'no-email' : (st.email.smtpConfigured ? '' : 'smtp-not-configured'),
        signature: sig,
        send: async () => {
          const cfg = configStore.smtpSendConfig();
          await smtp.sendMail({
            host: cfg.host, port: cfg.port, secure: cfg.secure,
            user: cfg.user, password: cfg.password,
            from: cfg.from,
            fromName: cfg.fromName || st.siteName,
            to: st.email.address,
            subject: `[${st.siteName}] 完整性巡检发现 ${result.bad} 个异常对象`,
            text: buildText(result, st.siteName),
          });
        },
        okDetail: (same) => `完整性巡检异常通知已发送至 ${st.email.address}`
          + `（本轮 ${result.bad} 个异常对象${same ? '，冷却到期复述' : ''}）`,
        failDetail: (err) => `完整性巡检异常通知（邮件）发送失败：${err}`,
      }),
      runChannel('webhook', now, {
        enabled: st.webhook.enabled,
        blocked: st.webhook.url ? '' : 'no-url',
        signature: sig,
        send: async () => {
          const built = webhook.buildPayload(st.webhook.url, buildWebhookText(result, st.siteName), {
            site: st.siteName,
            at: result.at || new Date().toISOString(),
            bad: result.bad,
            scanned: result.scanned,
            findings: findingsOf(result),
          });
          await webhook.postJson(st.webhook.url, built.payload);
        },
        okDetail: (same) => `完整性巡检异常通知已推送至 Webhook（${webhook.redactUrl(st.webhook.url)}，`
          + `本轮 ${result.bad} 个异常对象${same ? '，冷却到期复述' : ''}）`,
        failDetail: (err) => `完整性巡检异常通知（Webhook ${webhook.redactUrl(st.webhook.url)}）推送失败：${err}`,
      }),
    ]);

    const primary = st.email.enabled ? emailR : hookR;
    return {
      sent: emailR.sent || hookR.sent,
      reason: primary.reason,
      error: primary.error,
      channels: { email: emailR, webhook: hookR },
    };
  } catch (e) {
    // 兜底：连 settings() / addLog 都炸了也不能影响巡检
    state.email.lastReason = 'error';
    state.email.lastError = (e && (e.message || e.code)) || '未知错误';
    return { sent: false, reason: 'error', error: state.email.lastError };
  }
}

/** @returns {Error} status=400（与路由层 `badRequest` 同口径） */
function inputError(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

/**
 * 发一条**测试**通知（管理员点按钮触发）。
 *
 * 三条与真实告警刻意不同：
 *   ① **不受 `enabled` 限制** —— 要求「先开启才能验证」等于把验证窗口关掉
 *      （与 `POST /smtp/test` 同一条理由）；
 *   ② **不碰冷却 / 签名 / lastSentAt** —— 一次测试不该让下一轮真实告警被静音；
 *   ③ 正文明确写着「这不是告警」，避免群里的人误以为云端出事了。
 *
 * 失败**抛错**（`status=502`）而不是返回 `ok:false`：前端据此走错误提示，
 * 与「保存成功但发不出去」那种 warning 语义区分开。
 *
 * @param {{url?:string}} [opts] 可带尚未保存的地址（表单里刚改、还没点保存）
 */
async function sendTest(opts) {
  const o = opts || {};
  const st = settings();
  const raw = String(o.url || '').trim() || st.webhook.url;
  if (!raw) throw inputError('请先填写 Webhook 地址');
  const url = webhook.assertSafeUrl(raw);
  const built = webhook.buildPayload(url, buildTestText(st.siteName), { site: st.siteName });
  try {
    await webhook.postJson(url, built.payload);
  } catch (e) {
    const err = new Error(`Webhook 推送失败：${(e && (e.message || e.code)) || '未知错误'}`);
    err.status = 502;
    throw err;
  }
  statsStore.addLog({
    action: 'integrity.notify.test', level: 'info',
    detail: `Webhook 测试推送成功（${webhook.redactUrl(url)}${built.vendor ? '，' + built.vendor : ''}）`,
  });
  return { ok: true, vendor: built.vendor, target: webhook.redactUrl(url) };
}

/** 仅供测试：清掉内存态（签名 / 冷却 / 错误） */
function _resetForTest() {
  state.email = newChannelState();
  state.webhook = newChannelState();
}

module.exports = {
  COOLDOWN_MS, FAIL_COOLDOWN_MS, MAX_LINES, BUMP_VERDICTS,
  settings, status, signatureOf, buildText, buildWebhookText,
  maybeNotify, sendTest, _resetForTest,
};
