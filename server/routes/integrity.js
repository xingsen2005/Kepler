/**
 * 路由：完整性巡检（R99 / R103）
 *
 * 三条接口，**都仅管理员**：
 *  - `GET /integrity`          —— 读最近一次巡检结果（不发起任何云端请求）
 *  - `POST /integrity/run`     —— 立刻跑一轮（会真的对云端发 HEAD）
 *  - `PUT /integrity/notify`   —— 保存「发现异常时发邮件通知」的开关与收件地址（R103）
 *
 * ## 为什么「立即巡检」是 POST 而不是 GET
 *
 * 它**不是只读的**：会按候选集对云端逐个发 HEAD，消耗的是真实的请求配额与带宽，
 * 且并发上限、每轮条数都是服务端维护的共享状态（游标会被推进）。用 GET 的话，
 * 浏览器预取、代理重放、用户连按刷新都会各触发一轮，与「只读查询」的心智不符。
 *
 * ## 为什么没有「启用 / 停用」开关
 *
 * 开关就在环境变量 `INTEGRITY_SWEEP_MS`（0 = 关闭）里 —— 它是**部署级**的取舍
 * （有的实例把对象存储当备份盘，不希望后台有任何额外请求），而不是一个日常
 * 会来回拨的按钮。做成界面开关会多出一份"当前是否启用"的落盘状态，而定时器
 * 读的却是环境变量，两者迟早不一致。
 *
 * 注意与 R103 的「异常通知」分开：那个开关管的是**要不要发邮件**，不是
 * 「要不要巡检」。巡检关掉时通知自然一封都不会发（没有结果可通知），
 * 但通知开关本身仍是独立的一段落盘配置。
 *
 * ## 权限为什么不是「比管理员更高一档」
 *
 * 巡检只读、不改任何数据、不碰密钥（连解密都不做），结果里也只有「哪个对象异常」。
 * 管理员本来就掌握全部桶与对象，因此不需要像密钥轮转那样收窄到根用户。
 * 异常通知同理：它只是把管理员已经能看到的结论发到管理员自己填的地址上。
 */
const { express, configStore } = require('./_context');
const { requireAdmin, apiHandler } = require('./_shared');
const { badRequest } = require('../s3');
const { parseEmailInput } = require('../limits');
const integrity = require('../integrity');
// R113：Webhook 地址的校验在 `webhook.js`（与 `endpoint-guard` 一起构成唯一实现点），
// 「测试推送」在 `integrity-notify.js`（与巡检拿同一个模块实例，故不会另造一份内存态）。
const webhook = require('../webhook');
const notify = require('../integrity-notify');

const router = express.Router();

/**
 * 读巡检状态（仅管理员）。
 *
 * 刻意**不在这里顺手跑一轮**：这个接口会被系统设置页反复调用（切角色、切卡片、
 * 手动刷新），而每次巡检都是真实的云端请求。想立刻体检就走下面那条 POST。
 */
router.get('/integrity', requireAdmin, apiHandler(async (req, res) => {
  res.json(Object.assign({ ok: true }, integrity.state()));
}));

/**
 * 立刻跑一轮（仅管理员）。
 *
 * `integrity.runOnce()` 内部对「定时器正在跑」做了合流：两个请求同时点只会
 * 有一次真实巡检（另一次直接拿到同一个 Promise），不会把云端请求翻倍。
 */
router.post('/integrity/run', requireAdmin, apiHandler(async (req, res) => {
  const s = await integrity.runOnce();
  res.json(Object.assign({ ok: true }, s));
}));

/**
 * 保存异常通知设置（仅管理员，R103 / R113）。
 *
 * ## 为什么是 PUT 而不是 POST
 *
 * 这是**幂等的整段替换**：同一份入参提交几次结果都一样，而投递是它的副作用
 * （由巡检在后台触发，不在这个请求里发生）。用 POST 会让人以为「点一次多发一封」。
 *
 * ## 两条渠道的入参形状
 *
 * 邮件沿用 R103 的平铺布尔（`enabled` / `email`）；Webhook 用 `webhookEnabled` /
 * `webhookUrl`，且**缺省即不改动** —— 这条很关键：旧调用（或只改邮件的那次提交）
 * 不会把已配好的 Webhook 地址清空。Webhook 地址**不回传原值**（它是凭据，见
 * `webhook.js` 文件头），故前端拿不到「已保存的地址」，只能靠「留空 = 不改」操作。
 *
 * ## 校验顺序有讲究
 *
 * ① `enabled` 按**真值**归一（`'false'` 这种字符串不能当 true，否则前端少发一个
 *    布尔就会自己打开通知）；
 * ② 地址**无论开关是否打开都要校验**（只要给了非空值）—— 否则「先填错、以后再开」
 *    这条路径会把一个坏地址静默存下来，等到真出异常那天才发现发不出去；
 * ③ 打开开关却**没填地址** ⇒ 直接 400，不做「先存着」的宽容：那等于让管理员以为
 *    通知已生效，而实际一条都不会发；
 * ④ 判据用的是「**保存之后**的状态」（旧值 + 本次改动），不是本次入参 —— 否则
 *    「只改开关、地址还在磁盘上」这种完全正常的调用会被第③条误杀。
 *
 * ## 保存成功但发不出去时**不报错**
 *
 * SMTP 是另一张卡片配的。这里若因为「SMTP 没配」而拒绝保存，管理员就被逼着按
 * 特定顺序填两张表（而且他可能是先配通知、后配 SMTP）。正确做法是**如实保存**，
 * 并在响应里带 `warning` 说明「暂时发不出去」—— 界面把这句话显示出来即可。
 */
router.put('/integrity/notify', requireAdmin, apiHandler(async (req, res) => {
  const b = (req.body && typeof req.body === 'object') ? req.body : {};
  const enabled = b.enabled === true;
  const raw = b.email == null ? '' : String(b.email);

  let email = '';
  if (raw.trim()) {
    const r = parseEmailInput(raw, '通知邮箱');
    if (!r.ok) throw badRequest(r.error);
    email = r.value;
  }
  if (enabled && !email) throw badRequest('已开启异常通知，请填写接收通知的邮箱地址');

  /** Webhook：`undefined` = 本次不动它；空串 = 明确清空 */
  const webhookEnabled = b.webhookEnabled === undefined ? undefined : b.webhookEnabled === true;
  let webhookUrl;
  if (b.webhookUrl !== undefined) {
    const wRaw = b.webhookUrl == null ? '' : String(b.webhookUrl);
    webhookUrl = wRaw.trim() ? webhook.assertSafeUrl(wRaw) : '';
  }

  const cur = configStore.getIntegrityNotify();
  const finalWebhookEnabled = webhookEnabled === undefined ? cur.webhook.enabled : webhookEnabled;
  const finalWebhookUrl = webhookUrl === undefined ? cur.webhook.url : webhookUrl;
  if (finalWebhookEnabled && !finalWebhookUrl) {
    throw badRequest('已开启 Webhook 通知，请填写接收地址（企业微信 / 钉钉 / 飞书 / Slack 的群机器人地址均可）');
  }

  configStore.saveIntegrityNotify({ enabled, email, webhook: { enabled: webhookEnabled, url: webhookUrl } });
  const n = integrity.state().notify;
  /**
   * 只提示「最可能挡住投递」的那一条。
   *
   * 两条都关着不算问题，不提示（否则每次保存都弹一句，久了就没人看）。
   * Webhook 没地址的情形已由上面 400 拦掉，不会走到这里。
   */
  const warning = (enabled && !n.smtpConfigured)
    ? '邮件通知已开启，但「发信设置（SMTP）」还没配置好，暂时发不出去 —— 请先在系统设置里填好发信服务器。'
    : '';
  res.json({ ok: true, notify: n, warning });
}));

/**
 * 发一条 **Webhook 测试**（仅管理员，R113）。
 *
 * 为什么需要它：Webhook 地址填错时的症状是「群里什么都没有」，而这条链路的失败点
 * 全在服务端的出站请求里（DNS / TLS / 对端 200 却 `errcode`≠0 / 超时），管理员在
 * 浏览器里**看不到任何线索**。这与「发信设置」那张卡片的 `POST /smtp/test`
 * 是同一个理由 —— 复用它那套「可带未保存字段、不受开关限制」的语义。
 *
 * 三点刻意的不同（与真实告警相比）：
 *   - 不受 `enabled` 限制：要求「先开启才能验证」等于把验证窗口关掉；
 *   - 不碰冷却 / 签名 / `lastSentAt`：一次测试不该让下一轮真实告警被静音；
 *   - 正文明确写着「这不是告警」，免得群里的人以为云端出事了。
 *
 * 请求体可带 `url`（表单里刚改、还没保存的地址）；不带则用已保存的那个。
 * 失败走 `502`（而不是 200 + `ok:false`）：前端据此走错误提示，与「保存成功
 * 但暂时发不出去」那种 warning 语义区分开。
 */
router.post('/integrity/notify/test', requireAdmin, apiHandler(async (req, res) => {
  const b = (req.body && typeof req.body === 'object') ? req.body : {};
  const r = await notify.sendTest({ url: b.url == null ? '' : String(b.url) });
  res.json(Object.assign({ ok: true }, r));
}));

module.exports = router;
