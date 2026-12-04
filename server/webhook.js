'use strict';

/**
 * Webhook 投递（R113）
 * ============================================================================
 *
 * ## 它解决什么
 *
 * 巡检异常通知（`integrity-notify.js`）原本只有邮件一条渠道。邮件的问题不是
 * 「不好用」，而是**它要求一台 SMTP 服务器**：小规模自建实例常常没配发信设置，
 * 于是「发现了云端被改」这件事只能留在界面里等人打开。而这类部署通常已经有
 * 群机器人（企业微信 / 钉钉 / 飞书 / Slack）—— 一条 HTTP POST 就够了。
 *
 * ## 为什么单独一个模块（而不是塞进 integrity-notify.js）
 *
 * 这里有两件与巡检无关的事情：**可配置出站地址的安全校验** 与 **HTTP 投递**。
 * 把它们放在通知编排里，会让「什么时候该发」与「怎么发出去」共用一屏代码，
 * 而这两件事的失败方式完全不同（后者会挂 8 秒）。分开之后，投递可以单独测，
 * 将来别的告警（备份失败、证书到期）也能直接复用。
 *
 * ## 安全边界（本模块最硬的部分）
 *
 * ① **地址是管理员填的、由服务端去访问的** —— 这正是 SSRF 的形状。故一律过
 *    `endpoint-guard.assertSafeEndpoint()`：只允许 http/https、拒绝云元数据主机、
 *    拒绝回环与私网字面量（各有环境变量开关）、非回环强制 https。**刻意不在这里
 *    重写一套判据** —— 安全策略只能有一个实现点，两份必然分叉（`endpoint-guard`
 *    是既有的那一份，`R27-25` 的尾点绕过就是靠它修的）。
 * ② **地址本身就是凭据**：企业微信的 `?key=`、钉钉的 `?access_token=`、飞书的
 *    `/hook/<uuid>` 都是「拿到就能往群里发消息」的东西。因此：
 *    - 绝不把原地址写进操作日志 / 状态接口 —— 一律经 `redactUrl()` 只留
 *      `协议 + 主机 + 第一段路径`；
 *    - 拒绝 URL 内嵌 `user:pass@`（那会同时出现在日志、错误消息与界面里）。
 * ③ **不跟随跳转**：3xx 一律按失败处理。跟随跳转等于让对端把请求（含正文里的
 *    桶名与文件名）转去另一个地址，而那个地址**没有**过第①条校验。
 *
 * ## 「HTTP 200 但服务端说失败」
 *
 * 企业微信 / 钉钉 / 飞书在**参数错误时也返回 200**，真正的结论在响应体里：
 * `{"errcode":93000,"errmsg":"invalid webhook url"}`。只看状态码会把「地址填错了」
 * 记成「已通知」，而管理员永远等不到那条消息 —— 已在 `judgeResponse()` 里处理。
 * 判据只认 **数值型** 的 `errcode` / `code` 非 0（避免把 `{"code":"ok"}` 这类
 * 正常回执误判成失败）。
 *
 * ## 超时
 *
 * 建连 + 响应 + 读完响应体共用一个硬截止（默认 8 秒）。`req.setTimeout()` 只覆盖
 * 「无活动」，对端一点点往外吐字节时它永远不会触发 —— 所以另加一个 `setTimeout`
 * 兜底并在结束时清掉（`R81` 的同族教训：**只挡住响应头**不算超时）。
 */

const http = require('node:http');
const https = require('node:https');

const guard = require('./endpoint-guard');

/** 地址长度上限（超过这个长度不可能是正常人填的地址，且会撑大日志与界面） */
const MAX_URL_LEN = 2048;
/** 单次投递的总超时（建连 + 响应 + 读体） */
const DEFAULT_TIMEOUT_MS = 8000;
/** 响应体最多读多少字节（对端可能返回一个巨大的 HTML，不能全读进内存） */
const MAX_RESPONSE_BYTES = 16 * 1024;

/** @returns {Error} status=400 的入参错误（与路由层 `badRequest` 同口径） */
function urlError(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

/**
 * 校验并返回原样的 Webhook 地址；空串返回 `''`（调用方据此判断「这一路没配」）。
 *
 * 错误文案里刻意**不含**原地址：地址带凭据，而这句话会进界面、进日志、进
 * 反向对照的输出。
 *
 * @param {string} raw
 * @returns {string}
 * @throws {Error} status=400
 */
function assertSafeUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (/[\r\n]/.test(s)) throw urlError('Webhook 地址不能包含换行符');
  if (s.length > MAX_URL_LEN) throw urlError(`Webhook 地址不能超过 ${MAX_URL_LEN} 个字符`);

  let u;
  try {
    u = new URL(s);
  } catch (e) {
    throw urlError('Webhook 地址格式不正确，应为形如 https://example.com/hook 的完整地址');
  }
  /**
   * 内嵌凭据：`https://user:pass@host/…`。
   *
   * Node 的 `http.request` 会把 userinfo 转成 `Authorization: Basic` 发出去，
   * 而错误消息里也常带完整地址 —— 一条被贴进工单的报错就等于一次凭据泄露。
   * 需要认证的 Webhook 请用 query 参数（各机器人的通行做法）。
   */
  if (u.username || u.password) {
    throw urlError('Webhook 地址不能内嵌用户名 / 密码（这类凭据会出现在日志与报错里）');
  }

  try {
    guard.assertSafeEndpoint(s);
  } catch (e) {
    /**
     * 复用 `endpoint-guard` 的判据，只把名词换掉。
     * 直接抛原文会让管理员看到「服务端点」—— 那是对象存储那张卡片的说法。
     * 先替换整句搭配、再兜底替换名词：否则会得到「禁止作为Webhook 地址」这种
     * 中英混杂且缺空格的句子（排查时会以为是别的系统在报错）。
     */
    const pairs = [
      ['（如确需本地对象存储调试，请设置环境变量 ALLOW_LOOPBACK_ENDPOINT=1）',
        '（如确需指向本机，例如同机的转发程序，请设置环境变量 ALLOW_LOOPBACK_ENDPOINT=1）'],
      ['（如确需内网对象存储，请设置环境变量 ALLOW_PRIVATE_ENDPOINT=1）',
        '（如确需指向内网地址，请设置环境变量 ALLOW_PRIVATE_ENDPOINT=1）'],
      ['作为服务端点', '作为 Webhook 地址'],
      ['服务端点', 'Webhook 地址'],
    ];
    let msg = String((e && e.message) || '');
    for (const [from, to] of pairs) msg = msg.split(from).join(to);
    throw urlError(msg || 'Webhook 地址不合法');
  }
  return s;
}

/**
 * 用于日志与界面的**脱敏**写法：`协议 + 主机 + 第一段路径`，其余一律省略。
 *
 * 三家的凭据位置各不相同（企业微信在 query、飞书在路径末段），所以 query 与
 * 第二段之后**都不能留**。剩下的部分足够回答「配的是哪一家的哪个入口」。
 */
function redactUrl(raw) {
  const s = String(raw == null ? '' : raw);
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return '(无法解析的地址)';
  }
  const segs = u.pathname.split('/').filter(Boolean);
  const head = segs.length ? `/${segs[0]}${segs.length > 1 ? '/…' : ''}` : '/';
  return `${u.protocol}//${u.host}${head}`;
}

/**
 * 按 UTF-8 **字节**截断（企业微信的 text 上限是 2048 字节，不是 2048 字符）。
 *
 * 按码点迭代而不是 `slice()`：后者会把代理对（emoji）劈成两半，产生一个
 * 无效字符序列 —— 对端收到的 JSON 解析失败，报错还指向「格式不正」。
 */
function truncateUtf8(text, maxBytes) {
  const s = String(text == null ? '' : text);
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const tail = '…（内容过长已截断，完整明细见系统设置 → 完整性巡检）';
  const budget = maxBytes - Buffer.byteLength(tail, 'utf8');
  let out = '';
  let used = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (used + n > budget) break;
    out += ch;
    used += n;
  }
  return out + tail;
}

/**
 * 群机器人的报文形状（按地址识别，**不要求管理员再选一次格式**）。
 *
 * 为什么按主机名硬编码而不是让用户选：这三家的地址是固定域名，管理员从机器人
 * 设置页复制的就是它；多一个「格式」下拉框，就多一种「地址与格式配错」的失败
 * 形态，而配错时的报错（400 / errcode）完全看不出是这个原因。
 *
 * 都不匹配 ⇒ 通用结构化 JSON（`event` + 计数 + 明细），便于自建接收端消费。
 */
const VENDORS = [
  {
    key: 'wecom',
    label: '企业微信群机器人',
    // 路径是 `/cgi-bin/webhook/send`：用 `includes` 而不是前缀比较
    match: (u) => u.hostname === 'qyapi.weixin.qq.com' && u.pathname.includes('/webhook/send'),
    limit: 2048, // 官方：text.content 最长 2048 字节
    build: (text) => ({ msgtype: 'text', text: { content: text } }),
  },
  {
    key: 'dingtalk',
    label: '钉钉群机器人',
    match: (u) => u.hostname === 'oapi.dingtalk.com' && u.pathname.includes('/robot/send'),
    limit: 18000,
    build: (text) => ({ msgtype: 'text', text: { content: text } }),
  },
  {
    key: 'feishu',
    label: '飞书群机器人',
    match: (u) => /(^|\.)open\.feishu\.cn$/.test(u.hostname) || /(^|\.)open\.larksuite\.com$/.test(u.hostname),
    limit: 18000,
    build: (text) => ({ msg_type: 'text', content: { text } }),
  },
  {
    key: 'slack',
    label: 'Slack Incoming Webhook',
    match: (u) => u.hostname === 'hooks.slack.com',
    limit: 3000,
    build: (text) => ({ text }),
  },
];

/** 识别地址属于哪一家（识别不出返回 `null`） */
function vendorOf(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch (e) {
    return null;
  }
  return VENDORS.find((v) => v.match(u)) || null;
}

/**
 * 组装报文。
 *
 * @param {string} raw 目标地址（决定形状与长度上限）
 * @param {string} text 纯文本正文（各家的 text 通道都接受多行文本）
 * @param {object} [extra] 通用格式才用到的结构化字段
 * @returns {{vendor:string|null, payload:object}}
 */
function buildPayload(raw, text, extra) {
  const v = vendorOf(raw);
  if (v) {
    return { vendor: v.key, payload: v.build(truncateUtf8(text, v.limit)) };
  }
  const e = extra || {};
  return {
    vendor: null,
    payload: {
      event: 'kepler.integrity.alert',
      site: e.site || 'Kepler',
      at: e.at || '',
      bad: Number(e.bad) || 0,
      scanned: Number(e.scanned) || 0,
      text: truncateUtf8(text, 18000),
      findings: Array.isArray(e.findings) ? e.findings.slice(0, 50) : [],
    },
  };
}

/** 响应体截一段进错误消息（对端常常在 body 里写清原因，只说「HTTP 400」等于没说） */
function snippet(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s ? `：${s.slice(0, 200)}` : '';
}

/**
 * 判定一次投递是否**真的**成功。
 *
 * @param {number} status HTTP 状态码
 * @param {string} text 响应体
 * @returns {{ok:boolean, message?:string, errcode?:number}}
 */
function judgeResponse(status, text) {
  if (status < 200 || status >= 300) {
    return { ok: false, message: `HTTP ${status}${snippet(text)}` };
  }
  let j = null;
  try {
    j = JSON.parse(text);
  } catch (e) {
    return { ok: true }; // 非 JSON 回执（Slack 的 "ok"、自建端点的空体）按状态码算
  }
  if (!j || typeof j !== 'object') return { ok: true };
  /**
   * 三家机器人的业务错误码。只认 **数值型** 且非 0：
   * 有的自建端点会回 `{"code":"ok"}`，把字符串也当错误码就成了误报。
   */
  const raw = j.errcode !== undefined ? j.errcode : j.code;
  if (typeof raw === 'number' && raw !== 0) {
    const why = j.errmsg || j.msg || JSON.stringify(j);
    return { ok: false, message: `HTTP ${status} 但对方判定失败（errcode=${raw}）：${why}`, errcode: raw };
  }
  return { ok: true };
}

/**
 * 投递一次 JSON POST。
 *
 * 成功（含「200 且业务码为 0」）→ resolve `{status, vendor, body}`；
 * 其余一切 → reject（错误对象带 `status` / `code`，供调用方原样显示）。
 *
 * @param {string} url 已过 `assertSafeUrl()`
 * @param {object} payload
 * @param {{timeoutMs?:number}} [opts]
 * @returns {Promise<{status:number, body:string}>}
 */
function postJson(url, payload, opts) {
  const o = opts || {};
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(urlError('Webhook 地址格式不正确'));
      return;
    }
    const body = Buffer.from(JSON.stringify(payload == null ? {} : payload), 'utf8');
    const mod = u.protocol === 'http:' ? http : https;

    let settled = false;
    /** 总时长硬截止的句柄（在 `req` 建好之后才赋值，`fail()` 只会在那之后被调用） */
    let deadline = null;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      reject(err);
    };

    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname.replace(/^\[/, '').replace(/\]$/, ''),
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'User-Agent': 'Kepler-IntegrityNotify/1',
        Accept: 'application/json, text/plain, */*',
      },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (d) => {
        if (size >= MAX_RESPONSE_BYTES) return;
        const keep = d.slice(0, MAX_RESPONSE_BYTES - size);
        chunks.push(keep);
        size += keep.length;
      });
      res.on('error', (e) => finish(e));
      res.on('end', () => {
        if (settled) return;
        const text = Buffer.concat(chunks).toString('utf8');
        const verdict = judgeResponse(res.statusCode || 0, text);
        if (!verdict.ok) {
          const err = new Error(verdict.message);
          /**
           * ⚠️ 刻意**不**写成 `err.status = res.statusCode`：本项目的 `.status` 是
           * 「本地 HTTP 语义」的专用字段（401 表示「会话过期」，前端据此强制登出）。
           * 对端回 401 是「它的鉴权失败」，与我们的会话毫无关系 —— 借用这个字段
           * 迟早会被某一层当成「登录态失效」处理。上游状态另起 `upstreamStatus`，
           * 只用于诊断；真正回给浏览器的状态由调用方决定（`sendTest` 固定 502）。
           */
          err.upstreamStatus = res.statusCode;
          err.body = text;
          finish(err);
          return;
        }
        settled = true;
        if (deadline) clearTimeout(deadline);
        resolve({ status: res.statusCode || 0, body: text });
      });
    });

    /**
     * 两道超时：`setTimeout` 覆盖「无活动」，`deadline` 覆盖「对端慢慢吐字节」。
     * 后者用 `destroy()` —— 它会触发 `error`，由同一个 `finish()` 收口，
     * 避免两条失败路径各写一遍状态。
     */
    req.setTimeout(timeoutMs, () => {
      const err = new Error(`Webhook 请求超时（${timeoutMs}ms 无响应）`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    deadline = setTimeout(() => {
      const err = new Error(`Webhook 请求超时（总时长超过 ${timeoutMs}ms）`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    }, timeoutMs);
    if (deadline.unref) deadline.unref();

    req.on('error', (e) => {
      /**
       * 自签名证书 / 中间人代理的证书链错误最容易被误读成「地址不对」。
       * 这里补一句方向：本模块**不提供**跳过证书校验的开关，把对端证书修好
       * 才是正确处置（关掉校验等于把正文交给任何人）。
       */
      const code = String((e && e.code) || '');
      if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code) || /certificate/i.test(String(e && e.message))) {
        const err = new Error(`TLS 证书校验失败（${code || (e && e.message) || '未知'}）：请给对端换上受信任的证书，本系统不支持跳过校验`);
        err.code = code;
        finish(err);
        return;
      }
      finish(e);
    });

    req.end(body);
  });
}

module.exports = {
  MAX_URL_LEN,
  DEFAULT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  VENDORS,
  assertSafeUrl,
  redactUrl,
  truncateUtf8,
  vendorOf,
  buildPayload,
  judgeResponse,
  postJson,
};
