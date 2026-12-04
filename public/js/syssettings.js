/** 系统设置 —— 文件加密（隐私保护）：加密方式 / 魔数 / 查看密码 / 用户管理（管理员） */
import { API } from './api.js';
import { toast, escapeHtml, confirmDialog, openModal, openAgreementDialog, fmtTime, fmtSize, updateNotice, USER_PREVIEW_LIMIT, filterUsersByName, previewMoreState, uploadPlanNotice, FILE_CONCURRENCY_MIN, FILE_CONCURRENCY_MAX, isStaffRole, isRootRole, roleLabel } from './util.js';
import { openListDialog } from './listdialog.js';
// R37：「限速」列（四张列表卡片共用的唯一实现点）
import { openSpeedLimitDialog, speedCellHtml } from './speedlimit.js';
import { App } from './main.js';
import { registerWindowsHello, webauthnReadiness } from './webauthn.js';
import { loadPayment, resetPaymentView } from './paysettings.js';
// R38：备份配置卡片（实时码 + 导出 / 导入）
import { refresh as refreshBackup, reset as resetBackup } from './backupcfg.js';
// R73：卡片锚点导航栏（独立模块，便于单独加载与真实执行验证）
import { buildAnchorBar, syncAnchorActive, onAnchorScroll } from './anchornav.js';

let wired = false;
let current = null; // 服务端当前生效设置
/** R53：SMTP 默认端口 —— 与 `server/limits.js` 的 `SMTP_PORT_DEFAULT` 保持一致 */
const SMTP_PORT_DEFAULT = 465;
/**
 * R54：站点设置的三个默认值 —— 与 `server/limits.js` 的
 * `SITE_NAME_DEFAULT` / `REGISTRATION_DEFAULT` / `DEFAULT_ROLE_FALLBACK` 保持一致。
 *
 * 前端留一份是为了「表单复位」与 `placeholder` 不需要先发一次请求；
 * 真正的取值仍以服务端下发为准（`renderSite()` 会覆盖它们）。
 */
const SITE_NAME_DEFAULT = 'Kepler 对象存储管理系统';
const SITE_REGISTRATION_DEFAULT = 'closed';
const SITE_ROLE_DEFAULT = 'user';

const MODE_LABEL = { none: '不加密', crypto: 'crypto（AES-256-GCM）', magic: '文件头魔数（轻量混淆）' };

/** 渲染期角色判断（真正的强制校验在服务端；此处仅避免发起注定 403 的请求与闪现错误） */
function isAdmin() {
  return isStaffRole(App.state.user && App.state.user.role);
}

/**
 * R97：是否根用户 —— 决定「密钥轮转」卡片渲不渲染。
 *
 * 单独一层而不是复用 `isAdmin()`：管理员能看到整个设置页，但改「解锁因子」影响的是
 * 全实例的解密能力，属于根用户。服务端 `/api/key/rotate-login` 挂的是 `requireRoot`，
 * 这里只是**不渲染一个注定 403 的入口**。
 */
function isRootUser() {
  return isRootRole(App.state.user && App.state.user.role);
}

/**
 * 仅管理员可见的卡片。
 *
 * **用户管理卡片（`sysset-user-card`）也在其中** —— 普通用户根本不应该看到它，
 * 其自助资料编辑改由右上角账户菜单的「编辑资料」承载（R98 起是**独立页面** `#profile`）。
 *
 * 这样设计的关键收益：**同一张卡片不再需要同时服务两种角色**。
 * 此前它要在「用户管理 / 我的资料」之间来回切换，只要有一个分支漏改，
 * 换账号时就会残留上一个角色的 DOM（越权显示用户列表）。整卡按角色显隐之后，
 * 角色切换只是"显示 / 隐藏一个整块"，不存在需要还原的中间状态。
 */
const ADMIN_ONLY_CARDS = ['sysset-site-card', 'sysset-user-card', 'sysset-restore-card', 'sysset-smtp-card', 'sysset-agreement-card', 'sysset-concurrency-card', 'sysset-lb-card', 'sysset-enc-card', 'sysset-excludes-card', 'sysset-webdav-card', 'sysset-captcha-card', 'sysset-payment-card', 'sysset-backup-card', 'sysset-integrity-card',
  // R97：密钥轮转是**比管理员更高一档**的卡片 —— 先随管理员一并显示，
  // 再由 `refresh()` 按 `isRootUser()` 收窄（见那里的注释）。
  'sysset-key-card'];

/** 隐藏仅管理员可见的卡片（非管理员直接不渲染其内容） */
function setAdminCardVisible(cardId, visible) {
  const el = document.getElementById(cardId);
  if (el) el.hidden = !visible;
  // 隐藏时顺带清空动态内容，避免 DOM 里仍留着上一角色的用户列表
  if (!visible && cardId === 'sysset-user-card') clearUserDom();
}

/** 当前是否应显示用户管理卡片（唯一判据，避免多处判断不一致） */
function canManageUsers() {
  return isAdmin();
}

export function refresh() {
  wire();
  const sec = document.getElementById('systemsettings');
  if (!sec) return;
  const admin = isAdmin();

  // 非管理员：整块隐藏全部管理类卡片（含用户管理），只保留「关于」。
  // 普通用户要改自己的资料 → 右上角账户菜单「编辑资料」。
  if (!admin) {
    ADMIN_ONLY_CARDS.forEach((id) => setAdminCardVisible(id, false));
    resetPaymentView(); // 整卡隐藏时一并复位，避免残留上一个账号的凭证表单
    let tip = sec.querySelector('.sysset-nonadmin');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'sysset-nonadmin lk-empty';
      tip.textContent = '普通用户仅可管理由管理员分配的存储桶。用户管理、文件加密、上传排除、WebDAV 服务、登录验证、支付设置等功能是否可操作由管理员决定。';
      sec.appendChild(tip);
    }
    // 普通用户只剩「关于」一张卡 —— buildAnchorBar 会据此把整条导航收起
    buildAnchorBar();
    return;
  }

  // 管理员：清除只读提示并正常加载全部卡片
  const oldTip = sec.querySelector('.sysset-nonadmin');
  if (oldTip) oldTip.remove();
  ADMIN_ONLY_CARDS.forEach((id) => setAdminCardVisible(id, true));
  /**
   * R97：密钥轮转**再收窄一档** —— 仅根用户。
   *
   * 先按管理员显示（上一行把清单全部打开），再单独关掉这一张：这样"新增一张
   * 管理员卡片"的默认行为不变，而"只给根用户"这件事只在这一处表达。
   */
  const rootUser = isRootUser();
  setAdminCardVisible('sysset-key-card', rootUser);
  if (rootUser) loadKeyStatus();

  loadUsers();
  // R53：发信设置（SMTP）
  loadSmtp();
  // R54：站点设置（站点名称 / 公开注册 / 新用户身份）
  loadSite();
  // R68：协议设置（两份协议正文；三页是否显示提示在站点设置里）
  loadAgreement();
  // R65：订单取回（取回次数上限 / 连续输错上限）
  loadRestore();
  // R48：线程并发（值随 /config 下发，这里只负责把当前值渲染进表单并刷新推导预览）
  renderConcurrency();
  loadLoadBalance();
  // R99：完整性巡检（仅管理员）。**只读状态**，不触发任何云端请求 —— 想立刻体检要点卡片上的「立即巡检」。
  loadIntegrity();
  API.encSettings().then((s) => {
    current = s;
    render(s);
  }).catch((e) => {
    const box = document.getElementById('sysset-enc-body');
    if (box) box.innerHTML = `<div class="lk-empty">加密设置加载失败：${escapeHtml(e.message)}</div>`;
  });
  loadExcludes();
  loadWebdav();
  loadCaptcha();
  loadPayment();
  // R38：备份配置（实时码 / 导出 / 导入）。卡片非管理员整卡隐藏，
  // 故放在管理员分支里 —— 普通用户不会为它发一个注定 403 的请求。
  refreshBackup();

  // R73：卡片显隐尘埃落定之后再生成锚点 —— 早一步会把隐藏中的卡片也列进去
  buildAnchorBar();
  syncAnchorActive();
}

function wire() {
  if (wired) return;
  wired = true;
  // R97：密钥轮转（仅根用户可见，但事件绑在按钮上，与角色无关 —— 隐藏的按钮收不到点击）
  const keyRotateBtn = document.getElementById('btn-key-rotate');
  if (keyRotateBtn) keyRotateBtn.onclick = openRotateKeyDialog;
  const keyMigrateBtn = document.getElementById('btn-key-migrate');
  if (keyMigrateBtn) keyMigrateBtn.onclick = openMigrateKeyDialog;
  // R73：锚点高亮跟随滚动。绑在 `#systemsettings` 上而不是 window ——
  // 它自己才是滚动容器（.card-view），绑 window 收不到这个容器的滚动。
  const secEl = document.getElementById('systemsettings');
  if (secEl) secEl.addEventListener('scroll', onAnchorScroll, { passive: true });
  const save = document.getElementById('btn-enc-save');
  if (save) save.onclick = saveSettings;
  const saveEx = document.getElementById('btn-excludes-save');
  if (saveEx) saveEx.onclick = saveExcludes;
  document.querySelectorAll('input[name="enc-mode"]').forEach((r) => {
    r.addEventListener('change', toggleBlocks);
  });
  const magic = document.getElementById('enc-magic');
  if (magic) magic.addEventListener('input', previewMagic);
  // WebDAV
  const wEnabled = document.getElementById('webdav-enabled');
  if (wEnabled) wEnabled.addEventListener('change', () => toggleWebdav(wEnabled.checked));
  const wAdd = document.getElementById('btn-webdav-add');
  if (wAdd) wAdd.onclick = () => showAccountForm(null);
  const wCopy = document.getElementById('btn-webdav-copy-url');
  if (wCopy) wCopy.onclick = copyWebdavUrl;
  // 用户管理
  const btnUserAdd = document.getElementById('btn-user-add');
  if (btnUserAdd) btnUserAdd.onclick = () => showUserForm(null);
  const btnUserAll = document.getElementById('btn-user-all');
  if (btnUserAll) btnUserAll.onclick = showAllUsers;
  // 线程并发（仅管理员）：保存 + 实时预览
  const btnConcSave = document.getElementById('btn-conc-save');
  if (btnConcSave) btnConcSave.onclick = saveConcurrency;
  const concFiles = document.getElementById('conc-files');
  if (concFiles) concFiles.addEventListener('input', updateConcPreview);
  // 负载均衡（仅管理员）：刷新用量
  const lbRefresh = document.getElementById('btn-lb-refresh');
  if (lbRefresh) lbRefresh.onclick = () => loadLoadBalance();
  // R99：完整性巡检（仅管理员）——「立即巡检」会真的对云端发 HEAD，因此是一个显式动作
  const integrityRun = document.getElementById('btn-integrity-run');
  if (integrityRun) integrityRun.onclick = () => runIntegrity();
  // R103：异常通知（仅管理员）—— 勾选后才允许填地址，避免「填了地址却没生效」的错觉
  const integrityNotifyOn = document.getElementById('integrity-notify-on');
  const integrityNotifyEmail = document.getElementById('integrity-notify-email');
  if (integrityNotifyOn && integrityNotifyEmail) {
    const sync = () => {
      integrityNotifyEmail.disabled = !integrityNotifyOn.checked;
      if (integrityNotifyOn.checked) integrityNotifyEmail.focus();
    };
    integrityNotifyOn.addEventListener('change', sync);
    sync();
  }
  // R113：Webhook 渠道同款联动（两条渠道各自有开关）
  const integrityHookOn = document.getElementById('integrity-notify-webhook-on');
  const integrityHookUrl = document.getElementById('integrity-notify-webhook-url');
  if (integrityHookOn && integrityHookUrl) {
    const sync = () => {
      integrityHookUrl.disabled = !integrityHookOn.checked;
      if (integrityHookOn.checked) integrityHookUrl.focus();
    };
    integrityHookOn.addEventListener('change', sync);
    sync();
  }
  const integrityNotifySave = document.getElementById('btn-integrity-notify-save');
  if (integrityNotifySave) integrityNotifySave.onclick = () => saveIntegrityNotify();
  const integrityNotifyTest = document.getElementById('btn-integrity-notify-test');
  if (integrityNotifyTest) integrityNotifyTest.onclick = () => testIntegrityWebhook();
  // 关于卡片：检查更新（**所有登录用户**可见 —— 关于卡片不属 ADMIN_ONLY_CARDS）
  const btnUpdate = document.getElementById('btn-check-update');
  if (btnUpdate) btnUpdate.onclick = checkUpdate;
  // 验证码服务
  const capEnabled = document.getElementById('captcha-enabled');
  if (capEnabled) capEnabled.addEventListener('change', () => {
    const t = document.getElementById('captcha-enabled-text');
    if (t) t.textContent = capEnabled.checked ? '启用' : '停用';
  });
  const capSave = document.getElementById('btn-captcha-save');
  if (capSave) capSave.onclick = saveCaptchaSettings;
  // 发信设置（R53）：保存 + 发送测试邮件
  const smtpSave = document.getElementById('btn-smtp-save');
  if (smtpSave) smtpSave.onclick = saveSmtpSettings;
  const smtpTest = document.getElementById('btn-smtp-test');
  if (smtpTest) smtpTest.onclick = sendSmtpTestMail;
  const smtpEnabled = document.getElementById('smtp-enabled');
  if (smtpEnabled) smtpEnabled.addEventListener('change', () => {
    const t = document.getElementById('smtp-enabled-text');
    if (t) t.textContent = smtpEnabled.checked ? '启用' : '停用';
  });
  // 改端口时顺带把「加密方式」切到该端口的常规组合（见 syncSmtpSecure）
  const smtpPortEl = document.getElementById('smtp-port');
  if (smtpPortEl) smtpPortEl.addEventListener('input', syncSmtpSecure);
  // 站点设置（R54）：保存（卡片没有开关，因此只有一个按钮要接）
  const siteSave = document.getElementById('btn-site-save');
  if (siteSave) siteSave.onclick = saveSiteSettings;
  // R65：订单取回（无开关，只有两个数字 + 保存）
  const retSave = document.getElementById('btn-restore-save');
  if (retSave) retSave.onclick = saveRestoreSettings;
  // R68：协议设置（保存 + 预览）。预览打的是**编辑框里的当前内容**，不必先保存。
  const agSave = document.getElementById('btn-agreement-save');
  if (agSave) agSave.onclick = saveAgreementSettings;
  const agPreview = document.getElementById('btn-agreement-preview');
  if (agPreview) agPreview.onclick = previewAgreement;
  // 两份正文的字符数计数（输入即更新，避免保存后才发现超了上限）
  ['agreement-terms', 'agreement-privacy'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', () => updateAgreementStat(id));
  });
  // 分段选择（服务商 / 失败策略 / 加密方式 / 注册模式 / 新用户身份）
  ['captcha-provider', 'captcha-onerror', 'smtp-secure', 'site-registration', 'site-role'].forEach((id) => {
    const wrap = document.getElementById(id);
    if (!wrap) return;
    wrap.querySelectorAll('.chip').forEach((b) => {
      b.addEventListener('click', () => {
        wrap.querySelectorAll('.chip').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
      });
    });
  });
}

/**
 * R34：「关于」卡片 → 「检查更新」。
 *
 * 两句文案由 `updateNotice()`（util.js，纯函数、可被测试断言）决定；
 * 这里只负责「禁用按钮 → 请求 → 渲染 → 恢复按钮」的交互，且 `finally` 里**必然**
 * 恢复按钮 —— 否则一次网络失败就会把按钮永久禁用，用户再也点不动。
 */
async function checkUpdate() {
  const btn = document.getElementById('btn-check-update');
  const out = document.getElementById('update-result');
  if (btn) btn.disabled = true;
  if (out) {
    out.classList.remove('ok', 'warn');
    out.textContent = '正在检查…';
  }
  try {
    const r = await API.checkUpdate();
    if (out) {
      out.textContent = updateNotice(r);
      out.classList.add(r && r.hasUpdate ? 'warn' : 'ok');
    }
  } catch (e) {
    if (out) {
      out.textContent = '检查更新失败：' + ((e && e.message) || '未知错误');
      out.classList.add('warn');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function toggleBlocks() {
  const mode = document.querySelector('input[name="enc-mode"]:checked');
  const v = mode ? mode.value : 'none';
  const magicBlock = document.getElementById('enc-magic-block');
  const cryptoBlock = document.getElementById('enc-crypto-block');
  if (magicBlock) magicBlock.hidden = v !== 'magic';
  if (cryptoBlock) cryptoBlock.hidden = v !== 'crypto';
}

/** 魔数十六进制预览 */
function previewMagic() {
  const input = document.getElementById('enc-magic');
  const out = document.getElementById('enc-magic-preview');
  if (!input || !out) return;
  const s = input.value.trim();
  if (!s) { out.textContent = '当前默认：ENCRYPTED（9 字节）'; return; }
  let hex;
  if (/^0x[0-9a-f]*$/i.test(s)) {
    if (s.length % 2 !== 0) { out.textContent = '⚠️ 十六进制长度须为偶数个字符'; return; }
    hex = s.slice(2);
  } else {
    hex = Array.from(new TextEncoder().encode(s)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  const bytes = hex.length / 2;
  if (bytes > 64) { out.textContent = `⚠️ 魔数过长（${bytes} 字节，上限 64 字节）`; return; }
  out.textContent = `预览：${bytes} 字节 → ${hex.toUpperCase() || '（空）'}`;
}

function render(s) {
  const radio = document.querySelector(`input[name="enc-mode"][value="${s.mode}"]`);
  if (radio) radio.checked = true;
  const magic = document.getElementById('enc-magic');
  if (magic) magic.value = s.mode === 'magic' && s.magicText && !/^[0-9a-f]+$/i.test(s.magicText) ? s.magicText : '';
  const pw = document.getElementById('enc-password');
  if (pw) pw.value = '';
  const status = document.getElementById('enc-status');
  if (status) {
    status.textContent = s.mode === 'none'
      ? (s.encryptedCount ? `（当前不加密 · 历史加密文件 ${s.encryptedCount} 个）` : '（当前不加密）')
      : `（当前：${MODE_LABEL[s.mode] || s.mode} · 已加密 ${s.encryptedCount} 个文件${s.passwordSet ? ' · 已设查看密码' : ''}）`;
  }
  const pwInput = document.getElementById('enc-password');
  if (pwInput) pwInput.placeholder = s.passwordSet ? '已设置（留空保持不变，输入新值则更换）' : '设置后查看 / 下载加密文件需先验证此密码';
  toggleBlocks();
  previewMagic();
}

async function saveSettings() {
  const modeEl = document.querySelector('input[name="enc-mode"]:checked');
  const mode = modeEl ? modeEl.value : 'none';
  const magic = (document.getElementById('enc-magic').value || '').trim();
  const pwEl = document.getElementById('enc-password');
  const pw = pwEl.value;

  // 随机盐默认恒开，不再由前端提交（服务端强制 useSalt=true）
  const body = { mode };
  if (magic) body.magic = magic;
  // 密码语义：留空 = 保持现状（未设置时留空 = 不设置）
  if (pw !== '') body.password = pw;

  // 开启加密时明确提醒密文现象与密钥备份
  if (mode !== 'none' && (!current || current.mode !== mode)) {
    const ok = await confirmDialog({ allowHtml: true,
      title: '开启文件加密',
      message: `即将以「<b>${MODE_LABEL[mode]}</b>」加密之后上传的文件。<br>
        <ul class="bm-cond-list">
          <li>文件在本地加密后才上传，<b>服务商控制台中看到的同样是密文</b>（无法直接预览内容）。</li>
          <li>加密密钥与元数据保存在本地 <code>data/enc.key</code> / <code>data/enc-meta.json</code>，<b>请立即备份</b>——密钥丢失后密文将无法解密。</li>
          <li>已上传的文件不受影响（保持明文）；修改方式只对新上传生效。</li>
        </ul>
        确认开启吗？`,
      okText: '开启加密', danger: true,
    });
    if (!ok) return;
  }

  try {
    const s = await API.updateEncSettings(body);
    current = s;
    render(s);
    toast(`已保存：${MODE_LABEL[s.mode] || s.mode}`, { type: 'success' });
    window.dispatchEvent(new CustomEvent('enc-settings-changed'));
  } catch (e) {
    toast('保存失败：' + e.message, { type: 'error', duration: 6000 });
  }
}

/* ------------------------- 上传排除设置 ------------------------- */

const DEFAULT_EXCLUDES = { dsStore: false, thumbsDb: false, gitignore: false };

function loadExcludes() {
  API.uploadExcludes().then((s) => {
    App.state.uploadExcludes = Object.assign({}, DEFAULT_EXCLUDES, s || {});
    renderExcludes();
  }).catch(() => { /* 服务不可用时保持默认 */ });
}

function renderExcludes() {
  const ex = Object.assign({}, DEFAULT_EXCLUDES, App.state.uploadExcludes || {});
  const set = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.checked = !!v;
  };
  set('ex-dsstore', ex.dsStore);
  set('ex-thumbsdb', ex.thumbsDb);
  set('ex-gitignore', ex.gitignore);
}

async function saveExcludes() {
  const body = {
    dsStore: document.getElementById('ex-dsstore').checked,
    thumbsDb: document.getElementById('ex-thumbsdb').checked,
    gitignore: document.getElementById('ex-gitignore').checked,
  };
  try {
    const s = await API.saveUploadExcludes(body);
    App.state.uploadExcludes = Object.assign({}, DEFAULT_EXCLUDES, s || {});
    toast('上传排除设置已保存，上传时即时生效', { type: 'success' });
  } catch (e) {
    toast('保存失败：' + e.message, { type: 'error', duration: 6000 });
  }
}

/* ------------------------- WebDAV 服务 ------------------------- */

let webdavState = null; // { enabled, accounts, mount, port, serverUrl, running }

/**
 * 后端没给出对外地址时的兜底。
 * 旧实现写死 `https://<本机IP>:${port}${mount}` —— 那是**服务器自己**的地址，
 * 用户复制到资源管理器里必然连不上（端口通常也不对外放行）。
 * 改按「此刻打开面板的地址」推断：面板本身就在域名（或内网 IP）上可达，
 * 同一来源 + 挂载点才是客户端真正能用的地址。
 */
function webdavFallbackUrl(w) {
  const mount = (w && w.mount) || '/dav';
  const origin = (typeof location !== 'undefined' && location.origin && location.origin !== 'null')
    ? location.origin : '';
  return origin ? `${origin}${mount}/` : `${mount}/`;
}

function loadWebdav() {
  API.webdav().then((w) => {
    webdavState = w;
    renderWebdav(w);
  }).catch(() => { /* 服务不可用时静默 */ });
}

function renderWebdav(w) {
  const sw = document.getElementById('webdav-enabled');
  const swText = document.getElementById('webdav-enabled-text');
  if (sw) sw.checked = !!w.enabled;
  if (swText) swText.textContent = w.enabled ? '启用' : '停用';

  const urlEl = document.getElementById('webdav-url');
  if (urlEl) urlEl.textContent = w.serverUrl || (w.enabled ? webdavFallbackUrl(w) : '—');

  const hint = document.getElementById('webdav-run-hint');
  if (hint) {
    if (w.running) {
      hint.textContent = `服务运行中 · 内部端口 ${w.port} · 挂载点 ${w.mount}（强制 HTTPS）；客户端填上方「服务器地址」即可，无需直连该端口。`;
      hint.style.color = '#16a34a';
    } else if (w.enabled && (!w.accounts || w.accounts.length === 0)) {
      hint.textContent = '已启用，但尚无账户。请添加至少一个账户后服务将自动启动。';
      hint.style.color = '#b45309';
    } else if (w.enabled && w.tlsError) {
      // R49：WebDAV 强制 HTTPS，缺自备证书时不会降级启动 —— 必须把原因说出来
      hint.textContent = `已启用，但无法启动：${w.tlsError}`;
      hint.style.color = '#dc2626';
    } else if (w.enabled) {
      hint.textContent = '已启用，服务正在启动…';
      hint.style.color = '#6b7280';
    } else {
      hint.textContent = '服务未运行。启用开关且至少存在一个账户后，服务将在 HTTPS 端口启动（需自备证书）。';
      hint.style.color = '#999';
    }
  }

  const panel = document.getElementById('webdav-panel');
  if (panel) panel.hidden = !w.enabled;

  const list = document.getElementById('webdav-account-list');
  if (list) {
    if (!w.accounts || w.accounts.length === 0) {
      list.innerHTML = '';
    } else {
      list.innerHTML = w.accounts.map((a) => accountCardHTML(a, w)).join('');
      // 绑定每张卡片的按钮事件
      list.querySelectorAll('[data-act]').forEach((btn) => {
        const act = btn.getAttribute('data-act');
        const id = btn.getAttribute('data-id');
        if (act === 'edit') btn.onclick = () => showAccountForm(getAccountById(id));
        else if (act === 'reveal') btn.onclick = () => revealPassword(id, btn);
        else if (act === 'delete') btn.onclick = () => deleteAccount(id);
      });
    }
  }
}

function getAccountById(id) {
  if (!webdavState || !webdavState.accounts) return null;
  return webdavState.accounts.find((a) => a.id === id) || null;
}

function accountCardHTML(a, w) {
  const accName = escapeHtml(a.appName || '');
  const username = escapeHtml(a.username || '');
  const serverUrl = escapeHtml(w.serverUrl || webdavFallbackUrl(w));
  const hasPw = a.hasPassword ? '已设置' : '未设置';
  /**
   * R89：把「这个账户能看多少」直接写在卡片上。
   *
   * 未绑定时用**警示色**而不是普通灰：它是「能访问整个桶」的管理账户，
   * 而这正是本轮要消灭的那种「配好了、却没人意识到是全开的」状态。
   */
  const ownerUser = a.ownerUserId ? (usersState || []).find((u) => u.id === a.ownerUserId) : null;
  const scope = !a.ownerUserId
    ? '<span class="wd-scope all">全部文件（管理账户）</span>'
    : `<span class="wd-scope own">仅 <b>${escapeHtml(ownerUser ? ownerUser.username : '已删除的用户')}</b> 的目录</span>`;
  return `<div class="wd-card">
    <div class="wd-card-main">
      <div class="wd-card-app">${accName}<span class="wd-badge ${w.running ? 'run' : ''}">${w.running ? '运行中' : '已停用'}</span></div>
      <div class="wd-card-sub">
        <span>用户名：<code>${username}</code></span>
        <span>服务器：<code>${serverUrl}</code></span>
        <span>密码：<span class="wd-pw" data-pw="${a.id}">${'•'.repeat(8)}（${hasPw}）</span></span>
        <span>可见范围：${scope}</span>
      </div>
    </div>
    <div class="wd-acts">
      <button class="mini-btn" data-act="reveal" data-id="${a.id}" type="button">${a.hasPassword ? '显示密码' : '—'}</button>
      <button class="mini-btn" data-act="edit" data-id="${a.id}" type="button">编辑</button>
      <button class="mini-btn danger" data-act="delete" data-id="${a.id}" type="button">删除</button>
    </div>
  </div>`;
}

async function toggleWebdav(enabled) {
  if (enabled && (!webdavState || !webdavState.accounts || webdavState.accounts.length === 0)) {
    toast('请先添加至少一个 WebDAV 账户再启用服务', { type: 'warn', duration: 4000 });
    const sw = document.getElementById('webdav-enabled');
    if (sw) sw.checked = false;
    const swText = document.getElementById('webdav-enabled-text');
    if (swText) swText.textContent = '停用';
    showAccountForm(null);
    return;
  }
  try {
    const w = await API.setWebdavEnabled(enabled);
    webdavState = w;
    renderWebdav(w);
    toast(`WebDAV 服务已${enabled ? '启用' : '停用'}`, { type: 'success' });
  } catch (e) {
    toast('操作失败：' + e.message, { type: 'error', duration: 6000 });
    loadWebdav(); // 回滚状态
  }
}

function showAccountForm(account) {
  const isEdit = !!account;
  const form = document.createElement('div');
  form.className = 'wd-form';
  /**
   * R89：「绑定用户」是这个表单里**安全含义最重**的一项 —— 不绑定就是管理账户
   * （能读写整个桶）。因此下拉里默认项写的是「不绑定（可访问全部文件）」而不是
   * 一个空标签，并把后果直接写进 hint，避免管理员以为「留空 = 无害默认」。
   */
  const ownerId = isEdit ? (account.ownerUserId || '') : '';
  const bindable = (usersState || []).filter((u) => !isStaffRole(u.role));
  form.innerHTML = `
    <div class="form-item">
      <label>应用名称 <span class="req">*</span></label>
      <input type="text" id="wd-f-appname" maxlength="64" placeholder="如：Raidrive / Finder / Rclone" value="${isEdit ? escapeHtml(account.appName || '') : ''}" autocomplete="off">
      <div class="hint">用于标识此账户对应的第三方应用，方便管理。</div>
    </div>
    <div class="form-item">
      <label>用户名 <span class="req">*</span></label>
      <input type="text" id="wd-f-username" maxlength="64" placeholder="WebDAV 登录用户名" value="${isEdit ? escapeHtml(account.username || '') : ''}" autocomplete="off">
    </div>
    <div class="form-item">
      <label>密码 ${isEdit ? '<span class="hint" style="margin-left:6px">留空则不修改</span>' : '<span class="req">*</span>'}</label>
      <input type="password" id="wd-f-password" maxlength="128" placeholder="${isEdit ? '留空保持原密码不变' : 'WebDAV 登录密码'}" autocomplete="new-password">
    </div>
    <div class="form-item">
      <label>确认密码 ${isEdit ? '<span class="hint" style="margin-left:6px">留空则不修改</span>' : '<span class="req">*</span>'}</label>
      <input type="password" id="wd-f-confirm" maxlength="128" placeholder="${isEdit ? '留空保持原密码不变' : '再次输入密码'}" autocomplete="new-password">
    </div>
    <div class="form-item">
      <label>绑定用户</label>
      <select id="wd-f-owner">
        <option value="" ${ownerId === '' ? 'selected' : ''}>不绑定（可访问全部文件）</option>
        ${bindable.map((u) => `<option value="${escapeHtml(u.id)}" ${ownerId === u.id ? 'selected' : ''}>${escapeHtml(u.username)}${u.role === 'user' ? '' : `（${roleLabel(u.role)}）`}</option>`).join('')}
      </select>
      <div class="hint">
        绑定到某个普通用户后，该账户<b>只能读写这个用户的目录</b>（与网页端看到的内容一致）；
        <b>不绑定 = 管理账户</b>，可访问整个存储桶的全部文件。
      </div>
    </div>
    ${!isEdit ? `<div class="hint"><b> 此功能可能产生大量读、上传和下载流量。</b></div>` : ''}
  `;

  const m = openModal({
    title: isEdit ? '编辑 WebDAV 账户' : '添加 WebDAV 账户',
    body: form,
    wide: true,
    foot: [
      { text: '取消', onClick: (o, close) => close() },
      { text: isEdit ? '保存修改' : '创建账户', cls: 'primary', onClick: (o, close) => saveAccountFromForm(o, close, account) },
    ],
  });

  // 回车提交
  form.querySelectorAll('input').forEach((inp) => {
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveAccountFromForm(m.overlay, m.close, account); } });
  });
}

async function saveAccountFromForm(overlay, close, account) {
  const appName = (overlay.querySelector('#wd-f-appname') || {}).value || '';
  const username = (overlay.querySelector('#wd-f-username') || {}).value || '';
  const password = (overlay.querySelector('#wd-f-password') || {}).value || '';
  const confirm = (overlay.querySelector('#wd-f-confirm') || {}).value || '';
  const isEdit = !!account;

  // 必填校验
  if (!appName.trim()) { toast('应用名称不能为空', { type: 'error' }); return; }
  if (!username.trim()) { toast('用户名不能为空', { type: 'error' }); return; }
  if (!isEdit && !password) { toast('密码不能为空', { type: 'error' }); return; }
  // 密码一致性
  if (password !== confirm) { toast('两次输入的密码不一致', { type: 'error' }); return; }
  // 编辑时若填写了密码，也需一致
  if (isEdit && password && password !== confirm) { toast('两次输入的密码不一致', { type: 'error' }); return; }

  const body = { appName: appName.trim(), username: username.trim() };
  /*
   * R89：`ownerUserId` **必须无条件带上**（含空串）。
   *
   * 服务端的 PATCH 语义是「字段出现才改」：只在选了用户时才带的话，管理员把
   * 「绑定用户」改回「不绑定」就会被静默忽略 —— 界面显示已解绑、实际还绑着，
   * 而表现是「这个账户怎么还是只能看一个目录」。空串是「解绑」的合法指令，
   * 与 `minSpend: 0` / `disabled: false` 完全同构。
   */
  const ownerEl = overlay.querySelector('#wd-f-owner');
  body.ownerUserId = ownerEl ? ownerEl.value : '';
  if (password) body.password = password;
  if (password) body.confirmPassword = confirm;

  try {
    let w;
    if (isEdit) {
      w = await API.updateWebdavAccount(account.id, body);
    } else {
      w = await API.addWebdavAccount(body);
    }
    webdavState = w;
    renderWebdav(w);
    close();
    toast(isEdit ? '账户已更新' : '账户已创建', { type: 'success' });
  } catch (e) {
    toast('保存失败：' + e.message, { type: 'error', duration: 6000 });
  }
}

async function revealPassword(id, btn) {
  try {
    const result = await API.revealWebdavPassword(id);
    const pwSpan = document.querySelector(`[data-pw="${id}"]`);
    if (pwSpan && result.password != null) {
      const showing = pwSpan.getAttribute('data-showing') === '1';
      if (showing) {
        pwSpan.textContent = '•'.repeat(8) + '（已设置）';
        pwSpan.setAttribute('data-showing', '0');
        if (btn) btn.textContent = '显示密码';
      } else {
        pwSpan.textContent = result.password || '(空)';
        pwSpan.setAttribute('data-showing', '1');
        if (btn) btn.textContent = '隐藏密码';
      }
    }
  } catch (e) {
    toast('获取密码失败：' + e.message, { type: 'error', duration: 6000 });
  }
}

async function deleteAccount(id) {
  const acc = getAccountById(id);
  const name = acc ? acc.appName : '此账户';
  const ok = await confirmDialog({ allowHtml: true,
    title: '删除 WebDAV 账户',
    message: `确定要删除账户「<b>${escapeHtml(name)}</b>吗？<br>删除后使用此账户的客户端将无法继续访问 WebDAV 服务。`,
    okText: '删除', danger: true,
  });
  if (!ok) return;
  try {
    const w = await API.deleteWebdavAccount(id);
    webdavState = w;
    renderWebdav(w);
    toast('账户已删除', { type: 'success' });
  } catch (e) {
    toast('删除失败：' + e.message, { type: 'error', duration: 6000 });
  }
}

async function copyWebdavUrl() {
  // 与界面上显示的地址保持一致：serverUrl 为空（自建反代未设 WEBDAV_PUBLIC_URL）时
  // 界面显示的是兜底推断地址，这里也必须能复制同一串，否则「看得见、复制不了」。
  const w = webdavState;
  const url = w ? (w.serverUrl || (w.enabled ? webdavFallbackUrl(w) : '')) : '';
  if (!url || url === '—') { toast('服务未运行，暂无地址可复制', { type: 'warn' }); return; }
  try {
    await navigator.clipboard.writeText(url);
    toast('服务器地址已复制到剪贴板', { type: 'success' });
  } catch (e) {
    // 降级方案
    const ta = document.createElement('textarea');
    ta.value = url;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('服务器地址已复制', { type: 'success' }); }
    catch (_) { toast('复制失败，请手动选择地址复制', { type: 'error' }); }
    document.body.removeChild(ta);
  }
}

/* ============================ 登录人机验证（CAPTCHA） ============================ */

let captchaCfg = null;

/**
 * R41：两种服务商的凭证**各自独立保存**（服务端落点是 `captcha.providers[provider]`）。
 * 这里是前端的唯一清单 —— 界面元素 id 由它拼出（`captcha-sitekey-<p>` 等），
 * 增删服务商只需改这一处，回填与提交会自动跟着走。
 */
const CAPTCHA_PROVIDERS = ['recaptcha', 'turnstile'];

/** 服务商显示名（唯一实现点，卡片与提示共用） */
function captchaProviderName(p) {
  return p === 'turnstile' ? 'Cloudflare Turnstile' : 'Google reCAPTCHA';
}

function chipValue(id) {
  const el = document.querySelector('#' + id + ' .chip.active');
  return el ? el.dataset.v : '';
}

function chipSelect(id, val) {
  const wrap = document.getElementById(id);
  if (!wrap) return;
  wrap.querySelectorAll('.chip').forEach((b) => b.classList.toggle('active', b.dataset.v === String(val)));
}

function renderCaptcha(c) {
  c = c || {};
  const en = document.getElementById('captcha-enabled');
  if (en) en.checked = !!c.enabled;
  const enText = document.getElementById('captcha-enabled-text');
  if (enText) enText.textContent = c.enabled ? '启用' : '停用';
  const active = c.provider === 'turnstile' ? 'turnstile' : 'recaptcha';
  chipSelect('captcha-provider', active);

  // 两套凭证分别回填（互不影响）—— 这正是「可以同时保存两种配置，再选择使用其中一项」
  const provs = (c.providers && typeof c.providers === 'object') ? c.providers : {};
  for (const p of CAPTCHA_PROVIDERS) {
    const e = (provs[p] && typeof provs[p] === 'object') ? provs[p] : {};
    const siteKey = document.getElementById('captcha-sitekey-' + p);
    if (siteKey) siteKey.value = e.siteKey || '';
    const secret = document.getElementById('captcha-secretkey-' + p);
    if (secret) secret.value = ''; // 明文密钥绝不下发，因此也绝无回填
    const secState = document.getElementById('captcha-secret-state-' + p);
    if (secState) secState.textContent = e.hasSecret ? '（已设置，留空保持不变）' : '（未设置）';
    const box = document.getElementById('captcha-prov-' + p);
    if (box) box.classList.toggle('is-active', p === active);
  }

  const timeout = document.getElementById('captcha-timeout');
  if (timeout) timeout.value = c.timeoutMs || 5000;
  chipSelect('captcha-onerror', c.onError || 'block');
  const eff = c.effective || {};
  const effEl = document.getElementById('captcha-effective');
  if (effEl) {
    if (eff.available) {
      const envHit = c.envOverridden && (c.envOverridden.provider || c.envOverridden.siteKey || c.envOverridden.secretKey);
      effEl.textContent = `当前生效：${captchaProviderName(eff.provider)}（登录页已启用）` + (envHit ? ' · 部分配置被环境变量覆盖' : '');
    } else {
      effEl.textContent = '当前登录页未启用人机验证';
    }
  }
}

async function loadCaptcha() {
  const card = document.getElementById('sysset-captcha-card');
  try {
    const c = await API.captchaConfig();
    captchaCfg = c;
    if (card) card.hidden = false;
    renderCaptcha(c);
  } catch (e) {
    if (e && e.status === 403) {
      if (card) card.hidden = true; // 非管理员隐藏该卡片
      return;
    }
    const msg = document.getElementById('captcha-msg');
    if (msg) { msg.textContent = '验证码配置加载失败：' + e.message; msg.className = 'form-msg show bad'; }
  }
}

/** 读取两组输入框里的凭证（两组都读、都提交 = 同时保存两套配置） */
function readCaptchaProviderInputs() {
  const out = {};
  for (const p of CAPTCHA_PROVIDERS) {
    const sk = document.getElementById('captcha-sitekey-' + p);
    const se = document.getElementById('captcha-secretkey-' + p);
    out[p] = {
      siteKey: sk ? (sk.value || '').trim() : '',
      // 空串 = 服务端保持原密钥不变（见 routes/captcha.js 的 parseProviderPatch）
      secretKey: se ? (se.value || '') : '',
    };
  }
  return out;
}

async function saveCaptchaSettings() {
  const msg = document.getElementById('captcha-msg');
  const showMsg = (t, cls) => { if (msg) { msg.textContent = t; msg.className = 'form-msg show ' + cls; } };
  const checked = document.getElementById('captcha-enabled').checked;
  const provider = chipValue('captcha-provider') || 'recaptcha';
  const timeoutMs = Number(document.getElementById('captcha-timeout').value) || 5000;
  const onError = chipValue('captcha-onerror') || 'block';

  const providers = readCaptchaProviderInputs();
  const sel = providers[provider] || { siteKey: '', secretKey: '' };
  const savedSel = (captchaCfg && captchaCfg.providers && captchaCfg.providers[provider]) || {};

  // 服务端密钥是否可用：本次为**选中服务商**填了新的，或它此前已配置 / 环境变量注入
  const hasSecret = !!sel.secretKey || !!savedSel.hasSecret;

  /**
   * R31-02：保存成功后「自动启用」。
   *
   * 报障场景：功能本来是停用状态，管理员把站点密钥 / 服务端密钥填好、点「保存设置」——
   * 旧行为只是把 enabled:false 原样再存一遍，功能依旧停用，而管理员以为「保存即生效」，
   * 登录页其实仍无任何验证；必须再回来手动拨一次开关（很多人就此以为配置没生效）。
   *
   * 三个闸门**同时**满足才自动启用，且**只针对当前选中的服务商**（R41 起两套并存，
   * 拿另一家的密钥来判定「已配好」是不对的）：
   *  ① 保存前就是停用状态（`captchaCfg.enabled` 为假）—— 功能已在启用态时，
   *     用户的任何操作都不该被我们改判；
   *  ② 本次提交里用户**真的新填了信息**（选中服务商的站点密钥与已保存值不同，或填入了服务端密钥）——
   *     这一条专门保护「手动停用后仍要保存别的改动」：只把开关拨到停用再点保存时
   *     typedNew 为假，仍按停用提交，绝不会「关了又被自动打开」而再也停不下来；
   *  ③ 凭证完整（站点密钥 + 服务端密钥都在）—— 与下面那段启用前校验同源，避免出现
   *     「自动启用了一个必然不可用的配置」。
   * 自动启用只作用在**本次提交的入参**上（把 enabled 一并提交），不额外发一次请求，
   * 因此不会产生「已保存但启用失败」的半途状态。
   */
  const typedNew = sel.siteKey !== String(savedSel.siteKey || '') || !!sel.secretKey;
  const autoEnable = !checked && !(captchaCfg && captchaCfg.enabled)
    && typedNew && !!sel.siteKey && hasSecret;
  const enabled = checked || autoEnable;

  if (enabled) {
    if (!sel.siteKey) { showMsg(`启用验证码需填写「${captchaProviderName(provider)}」的站点密钥（Site Key）`, 'bad'); return; }
    if (!hasSecret) {
      showMsg(`启用验证码需填写「${captchaProviderName(provider)}」的服务端密钥（Secret Key），或通过环境变量 CAPTCHA_SECRET_KEY 注入`, 'bad');
      return;
    }
  }

  try {
    const r = await API.saveCaptchaConfig({ enabled, provider, providers, timeoutMs, onError });
    const autoEnabled = autoEnable && !!r.enabled;
    captchaCfg = r;
    renderCaptcha(r);
    // 措辞只说「已把状态设为启用」，不承诺「登录页必然生效」：启停还可能被
    // CAPTCHA_ENABLED 环境变量覆盖（卡片上「当前生效」一栏会如实显示该情况）。
    showMsg(autoEnabled ? '验证码配置已保存，并已将状态设为启用' : '验证码配置已保存', 'ok');
    toast(autoEnabled ? '验证码已保存并启用' : '验证码配置已保存，登录页下次进入时生效', { type: 'success' });
  } catch (e) {
    showMsg('保存失败：' + e.message, 'bad');
  }
}

/* ============================ 用户管理（仅管理员） ============================ */
/*
 * **这张卡片只有管理员会看到**：普通用户进来时整卡被 hidden（见 refresh()），
 * 其自助资料编辑走账户菜单「编辑资料」（profile.js）。
 *
 * 因此这里的渲染无需在「用户管理 / 我的资料」两套形态间切换 —— 单一形态、单一文案，
 * 不存在需要还原的中间状态，从根上消除"换账号后残留上一次渲染"的可能。
 */

let usersState = [];
let usersRenderId = 0; // 单调递增的渲染序号：丢弃过期响应，避免慢请求覆盖新状态

// R35：「全部用户」对话框的状态。**必须**放在模块级而不是对话框闭包里 ——
// 卡片列表每次刷新都会重绘（`loadUsers → renderUsers`），对话框里的行必须跟着一起更新
// （在对话框里删掉一个用户、卡片上却仍显示他，是最容易漏掉的一类不一致）。
// R35：「全部用户」对话框。R36 起对话框骨架下沉到 `listdialog.js`（四张卡片共用），
// 这里只保留一个**句柄** —— 卡片列表每次刷新都会重绘（`loadUsers → renderUsers`），
// 对话框里的行必须跟着一起更新（在对话框里删掉一个用户、卡片上却仍显示他，
// 是最容易漏掉的一类不一致）。
let usersDialog = null; // openListDialog 返回的句柄；null = 未打开

/**
 * 抹掉用户卡片与「全部用户」对话框里的动态内容。
 *
 * 两个调用点共用它（登出 `reset()`、切到非管理员 `setAdminCardVisible()`）——
 * 两处各手写一遍的必然结果是「只清了一处」：用户列表（用户名、角色、封禁原因）
 * 留在 DOM 里，换账号后越权可见。
 */
function clearUserDom() {
  const table = document.getElementById('user-table');
  if (table) table.innerHTML = '';
  const countEl = document.getElementById('user-count');
  if (countEl) countEl.textContent = '';
  const more = document.getElementById('user-more');
  if (more) more.hidden = true;
  const hint = document.getElementById('user-more-hint');
  if (hint) hint.textContent = '';
  // R36：对话框一并关掉。**必须**同时显式清掉容器内容 —— 关闭只是把弹窗从
  // `#modal-root` 移除，容器节点上已经渲染好的用户名 / 角色 / 封禁原因不会自己消失。
  if (usersDialog) usersDialog.close();
  const allList = document.getElementById('user-all-body');
  if (allList) allList.innerHTML = '';
}

/**
 * 清空用户卡片的动态内容（登出时调用）。
 *
 * 卡片本身按角色整体显隐，这里只负责把已渲染的列表抹掉 —— 双保险，
 * 确保 DOM 里不留上一账号的用户数据。
 */
export function reset() {
  usersRenderId++; // 使所有在途请求的响应作废
  usersState = [];
  clearUserDom();
  // 负载均衡：作废在途响应并抹掉密钥清单（含掩码后的 SecretId —— 换账号不得残留）
  lbRenderId++;
  lbUsage = null;
  lbOpen.clear();
  const lbList = document.getElementById('lb-list');
  if (lbList) lbList.innerHTML = '';
  const lbSummary = document.getElementById('lb-summary');
  if (lbSummary) lbSummary.textContent = '';
  // 支付凭证表单同样要丢弃（登出 / 换账号时调用，避免残留上一账号已渲染的凭证字段）
  resetPaymentView();
  // R38：实时码里含密钥明文，跨会话同样必须丢弃（与用户列表 / 负载均衡同一理由）
  resetBackup();
  // R48：线程并发卡片的表单与预览同样复位。它不含机密，但同样是「按账号渲染出来的
  // 界面状态」—— 换了账号还留着上一账号的数值与预览，用户会以为自己已经改过。
  const concEl = document.getElementById('conc-files');
  if (concEl) concEl.value = String(FILE_CONCURRENCY_MIN);
  for (const id of ['conc-plan-preview', 'conc-status']) {
    const el = document.getElementById(id);
    if (el) el.textContent = '';
  }
  // R53：发信设置 —— 界面上绝不允许留下上一个账号填过的密码与主机 / 发件人
  for (const id of ['smtp-host', 'smtp-user', 'smtp-from', 'smtp-fromname', 'smtp-testto', 'smtp-password']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  const smtpPort = document.getElementById('smtp-port');
  if (smtpPort) smtpPort.value = String(SMTP_PORT_DEFAULT);
  const smtpEn = document.getElementById('smtp-enabled');
  if (smtpEn) smtpEn.checked = false;
  const smtpEnText = document.getElementById('smtp-enabled-text');
  if (smtpEnText) smtpEnText.textContent = '停用';
  for (const id of ['smtp-msg', 'smtp-state', 'smtp-status', 'smtp-password-state']) {
    const el = document.getElementById(id);
    if (el) { el.textContent = ''; el.className = id === 'smtp-msg' ? 'form-msg' : 'hint'; }
  }
  chipSelect('smtp-secure', 'true');
  // R54：站点设置 —— 与发信设置同理，输入的站点名称属于「上一个账号填过的界面状态」。
  // ⚠️ 站点名称**不在这里回写 `document.title`**：复位是「登出 / 换账号」路径，
  // 此时该显示的是**服务端**的站点名称（由 main.js 的启动流程重新拉取），
  // 若在此把标题清成空串，登录页的标题栏会变成空白。
  const siteNameEl = document.getElementById('site-name');
  if (siteNameEl) siteNameEl.value = '';
  const siteMsg = document.getElementById('site-msg');
  if (siteMsg) { siteMsg.textContent = ''; siteMsg.className = 'form-msg'; }
  const siteState = document.getElementById('site-state');
  if (siteState) siteState.textContent = '';
  const siteStatus = document.getElementById('site-status');
  if (siteStatus) siteStatus.textContent = '';
  chipSelect('site-registration', SITE_REGISTRATION_DEFAULT);
  chipSelect('site-role', SITE_ROLE_DEFAULT);
  // R65：订单取回 —— 两个输入框属于「上一个账号填过的界面状态」，必须清掉
  //（否则换账号后管理员看到的是一份旧的、与自己站上配置无关的数字）
  const rUses = document.getElementById('restore-max-uses');
  if (rUses) rUses.value = '';
  const rFails = document.getElementById('restore-max-fails');
  if (rFails) rFails.value = '';
  const rMsg = document.getElementById('restore-msg');
  if (rMsg) { rMsg.textContent = ''; rMsg.className = 'form-msg'; }
  const rState = document.getElementById('restore-state');
  if (rState) rState.textContent = '';
  const rStatus = document.getElementById('restore-status');
  if (rStatus) rStatus.textContent = '';
}

/* ============================ 发信设置（仅管理员，R53） ============================ */

/**
 * 「发信设置」卡片：配置系统对外发信所用的 SMTP 服务器。
 *
 * ## 密码的三态语义（与验证码 Secret Key 完全一致，见 `saveCaptchaSettings()`）
 *
 *   - 密码框**留空** → 提交时**不带** `password` 字段 ⇒ 服务端保持现有密码不变；
 *   - 填了新值 → 提交 ⇒ 覆盖保存；
 *   - 服务端**从不回传明文**，界面只能看到 `hasPassword` 布尔值。
 *
 * 因此界面必须在每次加载后**清空密码框**并只提示「（已设置，留空保持不变）」——
 * 否则用户会误以为密码丢了，或误把掩码串当密码提交上去。
 */
/**
 * 端口改动时，把「加密方式」切到该端口的常规组合。
 *
 * 为什么需要它：`saveSmtp()` 是严格的 **PATCH 语义**（缺省字段 = 保持原值），
 * 于是「只把端口从 465 改成 587 却忘了动加密开关」会保留 `secure: true` ——
 * 对 587 端口发起**隐式 TLS** 握手，必然失败，而报错（连接被拒 / 握手超时）
 * 看上去像「网络不通」，很难联想到只是开关没跟着改。
 *
 * 修法刻意放在**前端**而不是让后端去猜：后端若把「没给 secure」解释成
 * 「按端口重算」，就等于让同一个缺省值在两种调用方式下有两种含义 ——
 * 那才是真正的双真相。
 */
function syncSmtpSecure() {
  const el = document.getElementById('smtp-port');
  if (!el) return;
  const n = Number(el.value);
  if (!Number.isFinite(n)) return;
  chipSelect('smtp-secure', Math.floor(n) === 465 ? 'true' : 'false');
}

/** 读取表单当前值（用于「保存」与「发送测试邮件」两个入口，避免两处各写一遍） */
function readSmtpInputs() {
  const v = (id) => {
    const el = document.getElementById(id);
    return el ? String(el.value || '') : '';
  };
  const portRaw = Number(v('smtp-port'));
  const out = {
    enabled: (document.getElementById('smtp-enabled') || {}).checked === true,
    host: v('smtp-host').trim(),
    port: Number.isFinite(portRaw) && portRaw >= 1 && portRaw <= 65535 ? Math.floor(portRaw) : SMTP_PORT_DEFAULT,
    secure: chipValue('smtp-secure') !== 'false',
    user: v('smtp-user').trim(),
    from: v('smtp-from').trim(),
    fromName: v('smtp-fromname').trim(),
  };
  const pw = v('smtp-password');
  if (pw !== '') out.password = pw; // 留空 = 不提交 = 服务端保持不变
  return out;
}

function smtpMsg(text, cls) {
  const msg = document.getElementById('smtp-msg');
  if (!msg) return;
  msg.textContent = text;
  msg.className = 'form-msg show ' + (cls || 'ok');
}

/** 用安全视图回填表单（密码框**始终**置空） */
function renderSmtp(c) {
  c = c || {};
  const en = document.getElementById('smtp-enabled');
  if (en) en.checked = !!c.enabled;
  const enText = document.getElementById('smtp-enabled-text');
  if (enText) enText.textContent = c.enabled ? '启用' : '停用';
  const set = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val == null ? '' : String(val);
  };
  set('smtp-host', c.host);
  set('smtp-port', c.port || SMTP_PORT_DEFAULT);
  chipSelect('smtp-secure', c.secure === false ? 'false' : 'true');
  set('smtp-user', c.user);
  set('smtp-from', c.from);
  set('smtp-fromname', c.fromName);
  set('smtp-password', ''); // 明文永不下发 ⇒ 也绝无回填
  const pwState = document.getElementById('smtp-password-state');
  if (pwState) pwState.textContent = c.hasPassword ? '（已设置，留空保持不变）' : '（未设置）';
  const status = document.getElementById('smtp-status');
  if (status) {
    status.textContent = c.configured
      ? `（${c.host}:${c.port}${c.enabled ? ' · 已启用' : ' · 未启用'}）`
      : '（未配置）';
  }
}

async function loadSmtp() {
  if (!isAdmin()) return; // 普通用户连请求都不发（卡片已整卡隐藏）
  try {
    renderSmtp(await API.smtpConfig());
  } catch (e) {
    if (e && e.status === 403) return; // 非管理员：静默（卡片整体不可见）
    const status = document.getElementById('smtp-status');
    if (status) status.textContent = '(加载失败)';
  }
}

async function saveSmtpSettings() {
  if (!isAdmin()) { toast('仅管理员可修改发信设置', { type: 'error' }); return; }
  try {
    const r = await API.saveSmtpConfig(readSmtpInputs());
    renderSmtp(r);
    smtpMsg('发信设置已保存', 'ok');
    toast('发信设置已保存', { type: 'success' });
  } catch (e) {
    smtpMsg('保存失败：' + (e.message || '未知错误'), 'bad');
  }
}

/**
 * 发送测试邮件。
 *
 * ⚠️ **提交的是「表单当前值」而不是「已保存值」** —— 管理员常常是「改完密码就点测试」，
 * 若只发已保存值，测的其实是旧密码，结果必然失败，而管理员会以为新密码不对。
 */
async function sendSmtpTestMail() {
  if (!isAdmin()) { toast('仅管理员可发送测试邮件', { type: 'error' }); return; }
  const btn = document.getElementById('btn-smtp-test');
  const body = readSmtpInputs();
  const to = String((document.getElementById('smtp-testto') || {}).value || '').trim();
  if (to) body.to = to;
  if (btn) btn.disabled = true;
  smtpMsg('正在连接 SMTP 服务器并发送…', 'ok');
  try {
    const r = await API.sendSmtpTest(body);
    smtpMsg(`测试邮件已发送到 ${r.to}（加密：${r.encrypted ? '是' : '否'}；登录方式：${r.authUsed || '未登录'}）`, 'ok');
    toast('测试邮件已发送', { type: 'success' });
  } catch (e) {
    smtpMsg('发送失败：' + (e.message || '未知错误'), 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ============================ 站点设置（仅管理员，R54） ============================ */

/**
 * 把站点名称写进浏览器标题栏（**唯一实现点**）。
 *
 * 两处调用：`main.js` 启动时（拉公开接口 `/site/info`，因此**未登录的登录页**
 * 也能显示站点名称），以及本卡片保存成功之后（免得管理员改完名字还得刷新）。
 *
 * ⚠️ 传空串**不动**标题：标题栏空着比留着旧名字更糟。落盘归一化会把空串换成
 * 默认站点名，所以正常情况下拿不到空串 —— 这里只是不让异常输入把界面弄坏。
 */
export function applySiteName(name) {
  const n = typeof name === 'string' ? name.trim() : '';
  if (!n) return;
  document.title = n;
}

/**
 * R68：三个页面的协议提示 —— `page` 与 service 侧 `limits.NOTICE_PAGES` **逐字一致**。
 *
 * 顺序即界面上三行的顺序（登录页 / 注册页 / 分享页），也是 `index.html` 里三个
 * `site-notice-<page>` 控件的排列顺序。三处各写一份清单就会有一处漏改，而漏改的
 * 表现是「勾了但保存后没生效」—— 故这里把「页面名」收敛成唯一一份。
 */
const SITE_NOTICE_PAGES = ['login', 'register', 'share'];
/** 三页的中文名（状态摘要与错误提示共用，避免各处措辞不一致） */
const SITE_NOTICE_LABEL = { login: '登录页', register: '注册页', share: '分享页' };

/** 读取某一行协议提示（保存入口用） */
function readNoticeRow(page) {
  const cb = document.getElementById('site-notice-' + page);
  const tx = document.getElementById('site-notice-' + page + '-text');
  return {
    enabled: !!(cb && cb.checked),
    text: tx ? String(tx.value || '').trim() : '',
  };
}

/** 读取站点表单（保存入口用） */
function readSiteInputs() {
  const el = document.getElementById('site-name');
  const notices = {};
  for (const page of SITE_NOTICE_PAGES) notices[page] = readNoticeRow(page);
  const out = {
    // 空串合法 = 恢复默认站点名（服务端落盘归一时替换成默认名）
    siteName: el ? String(el.value || '').trim() : '',
    registration: chipValue('site-registration') || SITE_REGISTRATION_DEFAULT,
    defaultRole: chipValue('site-role') || SITE_ROLE_DEFAULT,
    // R68：三页提示（是否显示 + 文案）。文案里的 `<a>…</a>` 由服务端渲染时改写，
    // 这里**原样**提交，绝不在前端做任何标签处理。
    notices,
  };
  return out;
}

function siteMsg(text, cls) {
  const msg = document.getElementById('site-msg');
  if (!msg) return;
  msg.textContent = text;
  msg.className = 'form-msg show ' + (cls || 'ok');
}

/** 用服务端视图回填表单 */
function renderSite(c) {
  c = c || {};
  const el = document.getElementById('site-name');
  // 服务端已经在归一时把空串换成了默认名；这里只在「真的没有值」时显示空白，
  // 让 placeholder（默认站点名）出来提示用户可以留空。
  if (el) el.value = c.siteName === SITE_NAME_DEFAULT ? '' : (c.siteName || '');
  chipSelect('site-registration', c.registration || SITE_REGISTRATION_DEFAULT);
  chipSelect('site-role', c.defaultRole || SITE_ROLE_DEFAULT);
  // R68：三个页面的提示（缺项按「关 + 空文案」回填 —— 与服务端归一化同一口径）
  const notices = (c.notices && typeof c.notices === 'object') ? c.notices : {};
  for (const page of SITE_NOTICE_PAGES) {
    const n = (notices[page] && typeof notices[page] === 'object') ? notices[page] : {};
    const cb = document.getElementById('site-notice-' + page);
    const tx = document.getElementById('site-notice-' + page + '-text');
    if (cb) cb.checked = n.enabled === true;
    if (tx) tx.value = typeof n.text === 'string' ? n.text : '';
  }
  const status = document.getElementById('site-status');
  if (status) {
    const regLabel = { open: '公开注册', invite: '邀请码', closed: '关闭注册' }[c.registration] || '关闭注册';
    const roleLabel = c.defaultRole === 'admin' ? '管理员' : '普通用户';
    const onPages = SITE_NOTICE_PAGES.filter((p) => notices[p] && notices[p].enabled === true);
    const noticeLabel = onPages.length
      ? ` · 协议提示：${onPages.map((p) => SITE_NOTICE_LABEL[p]).join('/')}`
      : ' · 协议提示：全部关闭';
    status.textContent = `（${c.siteName || SITE_NAME_DEFAULT} · ${regLabel} · 新用户：${roleLabel}${noticeLabel}）`;
  }
}

async function loadSite() {
  if (!isAdmin()) return; // 普通用户连请求都不发（卡片已整卡隐藏）
  try {
    renderSite(await API.siteConfig());
  } catch (e) {
    if (e && e.status === 403) return; // 非管理员：静默（卡片整体不可见）
    const status = document.getElementById('site-status');
    if (status) status.textContent = '(加载失败)';
  }
}

async function saveSiteSettings() {
  if (!isAdmin()) { toast('仅管理员可修改站点设置', { type: 'error' }); return; }
  try {
    const r = await API.saveSiteConfig(readSiteInputs());
    renderSite(r);
    // 标题栏即时生效：管理员改的正是它，保存完还得刷新才看到等于没反馈
    applySiteName(r.siteName);
    siteMsg('站点设置已保存', 'ok');
    toast('站点设置已保存', { type: 'success' });
  } catch (e) {
    siteMsg('保存失败：' + (e.message || '未知错误'), 'bad');
  }
}

/* ============================ 密钥轮转（仅根用户，R97） ============================ */

/**
 * 渲染密钥状态卡片。
 *
 * 三种状态要能一眼分清，因为它们对应完全不同的处置：
 *  - **未启用信封** + 有旧密钥 → 明文密钥躺在磁盘上，应尽快「启用」；
 *  - **已启用但旧明文密钥仍在** → 信封生效了，但迁移时的删除失败了（或运维选了保留），
 *    此时"不落盘"并未真正成立，必须显式说出来，否则用户以为已经安全；
 *  - **已启用且无旧密钥** → 目标状态。
 */
async function loadKeyStatus() {
  if (!isRootUser()) return;
  const stateEl = document.getElementById('key-state-line');
  const timeEl = document.getElementById('key-time-line');
  const tagEl = document.getElementById('key-version-tag');
  const btnMigrate = document.getElementById('btn-key-migrate');
  const btnRotate = document.getElementById('btn-key-rotate');
  try {
    const st = await API.keyStatus();
    const envelope = Boolean(st.envelope);
    if (stateEl) {
      if (!envelope) {
        stateEl.innerHTML = st.legacyKeyPresent
          ? '未启用信封加密：主密钥以<b>明文文件</b>（data/secret.key）保存，能读到数据目录的人即可解密全部配置与登录凭据。'
          : '未启用信封加密（尚未生成主密钥）。';
      } else if (st.legacyKeyPresent) {
        stateEl.innerHTML = '已启用信封加密，但<b>旧明文密钥文件仍在磁盘上</b> —— 请手工删除它，否则「密钥不落盘」并未真正生效。';
      } else {
        stateEl.innerHTML = '已启用信封加密：磁盘上只保存<b>被主口令包裹</b>的密钥，明文密钥不落盘。';
      }
    }
    if (timeEl) {
      timeEl.textContent = envelope
        ? `kekVersion ${st.kekVersion}｜上次轮转 ${st.rotatedAt ? fmtTime(st.rotatedAt) : '—'}`
        : '—';
    }
    if (tagEl) tagEl.textContent = envelope ? `v${st.kekVersion}` : '';
    // 「启用」只在"有旧密钥、还没启用"时出现：空实例没有可包裹的密钥，
    // 那种情况下信封会在首次设置口令时自然建立
    if (btnMigrate) btnMigrate.hidden = envelope || !st.legacyKeyPresent;
    if (btnRotate) btnRotate.hidden = !envelope;
  } catch (e) {
    if (stateEl) stateEl.textContent = '密钥状态读取失败：' + (e.message || '未知错误');
  }
}

/** 两步式对话框的共同骨架：当前口令 + 新口令 ×2 */
function buildKeyDialogBody({ withNew }) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="form-item">
      <label>${withNew ? '当前主口令' : '根用户登录口令'}</label>
      <input type="password" class="full" id="key-dlg-cur" autocomplete="current-password" spellcheck="false">
      <div class="hint">${withNew
    ? '用于验证身份（防会话被劫持后直接改掉解锁因子）。'
    : '用于验证身份并派生包裹密钥 —— 主口令 = 根用户登录口令。'}</div>
    </div>
    ${withNew ? `
    <div class="form-item">
      <label>新主口令</label>
      <input type="password" class="full" id="key-dlg-new" autocomplete="new-password" spellcheck="false">
      <div class="hint">至少 8 位，且与登录口令保持一致（轮转后<b>同时</b>更新登录口令）。</div>
    </div>
    <div class="form-item">
      <label>确认新主口令</label>
      <input type="password" class="full" id="key-dlg-new2" autocomplete="new-password" spellcheck="false">
    </div>` : ''}
    <div class="hint" id="key-dlg-msg"></div>`;
  return wrap;
}

/** 轮转登录密钥（改写根口令 + 重裹 DEK，数据不动） */
function openRotateKeyDialog() {
  if (!isRootUser()) return;
  const body = buildKeyDialogBody({ withNew: true });
  const modal = openModal({
    title: '轮转登录密钥',
    body,
    foot: [
      { text: '取消' },
      {
        text: '确认轮转',
        cls: 'primary',
        onClick: async () => {
          const msg = body.querySelector('#key-dlg-msg');
          const cur = body.querySelector('#key-dlg-cur').value;
          const nw = body.querySelector('#key-dlg-new').value;
          const nw2 = body.querySelector('#key-dlg-new2').value;
          const bad = (t) => { if (msg) { msg.textContent = t; msg.style.color = 'var(--danger, #e5484d)'; } };
          if (!cur) return bad('请输入当前主口令');
          if (!nw || nw.length < 8) return bad('新主口令至少 8 位');
          if (nw !== nw2) return bad('两次输入的新主口令不一致');
          if (nw === cur) return bad('新主口令不能与当前主口令相同');
          if (msg) { msg.textContent = '正在轮转，请稍候…'; msg.style.color = ''; }
          try {
            await API.keyRotateLogin({ currentPassphrase: cur, newPassphrase: nw });
            modal.close();
            toast('密钥已轮转，全部会话已失效，请重新登录', { type: 'success' });
            // 服务端已销毁全部会话 —— 留在这里点任何东西都只会 401，
            // 直接回登录页是最诚实的反馈
            setTimeout(() => window.location.reload(), 1200);
          } catch (e) {
            bad(e && e.message ? e.message : '轮转失败');
          }
        },
      },
    ],
  });
}

/** 启用信封加密（迁移：用当前根口令包裹现有密钥） */
function openMigrateKeyDialog() {
  if (!isRootUser()) return;
  const body = buildKeyDialogBody({ withNew: false });
  const modal = openModal({
    title: '启用信封加密',
    body,
    foot: [
      { text: '取消' },
      {
        text: '启用',
        cls: 'primary',
        onClick: async () => {
          const msg = body.querySelector('#key-dlg-msg');
          const cur = body.querySelector('#key-dlg-cur').value;
          if (!cur) { if (msg) msg.textContent = '请输入根用户登录口令'; return; }
          if (msg) { msg.textContent = '正在建立密钥信封…'; msg.style.color = ''; }
          try {
            const r = await API.keyMigrate({ passphrase: cur });
            modal.close();
            toast(r && r.legacyKeyRemoved
              ? '已启用信封加密，旧明文密钥已删除'
              : '已启用信封加密（旧明文密钥仍保留，请手工删除）', { type: 'success' });
            loadKeyStatus();
          } catch (e) {
            if (msg) {
              msg.textContent = (e && e.message) || '启用失败';
              msg.style.color = 'var(--danger, #e5484d)';
            }
          }
        },
      },
    ],
  });
}

/* ============================ 协议设置（仅管理员，R68） ============================ */

/**
 * 单份协议正文的字符上限 —— 与 `server/limits.js` 的 `AGREEMENT_BODY_MAX` 同一个数。
 *
 * 前端留一份只为了「输入时就提示」，**不构成判据**：真正拒绝超长的是服务端
 * （`PUT /agreements/config` 会 400 并把原因带回来）。这与 `readIntInput()` 的分工一致 ——
 * 前端只挡明显错误，绝不把值静默改成合法值。
 */
const AGREEMENT_BODY_MAX = 20000;

function agMsg(text, cls) {
  const msg = document.getElementById('agreement-msg');
  if (!msg) return;
  msg.textContent = text;
  msg.className = 'form-msg show ' + (cls || 'ok');
}

/**
 * 更新某一份正文的字符计数（输入时实时刷新）。
 *
 * 刻意显示「未填写（该协议的链接会显示为普通文字）」而不是「0 字符」：
 * 空正文不是一个中性状态 —— 它会改变三个页面上的渲染结果，必须说清楚。
 */
function updateAgreementStat(id) {
  const key = id === 'agreement-privacy' ? 'privacy' : 'terms';
  const ta = document.getElementById(id);
  const el = document.getElementById('agreement-' + key + '-stat');
  if (!el) return;
  const n = ta ? String(ta.value || '').length : 0;
  el.textContent = n
    ? `${n} 字符（上限 ${AGREEMENT_BODY_MAX}）${n > AGREEMENT_BODY_MAX ? ' —— 已超出，保存会被拒绝' : ''}`
    : '未填写 —— 该协议的链接会显示为普通文字';
}

/** 读取两份正文（保存与预览共用同一入口，避免两处取值口径不同） */
function readAgreementInputs() {
  const t = document.getElementById('agreement-terms');
  const p = document.getElementById('agreement-privacy');
  return {
    terms: t ? String(t.value || '') : '',
    privacy: p ? String(p.value || '') : '',
  };
}

/** 用服务端视图回填两个编辑框 */
function renderAgreement(c) {
  c = c || {};
  const t = document.getElementById('agreement-terms');
  const p = document.getElementById('agreement-privacy');
  if (t) t.value = typeof c.terms === 'string' ? c.terms : '';
  if (p) p.value = typeof c.privacy === 'string' ? c.privacy : '';
  updateAgreementStat('agreement-terms');
  updateAgreementStat('agreement-privacy');
  const status = document.getElementById('agreement-status');
  if (status) {
    const tn = (c.terms || '').length;
    const pn = (c.privacy || '').length;
    status.textContent = tn || pn
      ? `（用户协议 ${tn} 字符 · 隐私协议 ${pn} 字符）`
      : '（两份均未填写）';
  }
}

async function loadAgreement() {
  if (!isAdmin()) return; // 普通用户连请求都不发（卡片已整卡隐藏）
  try {
    renderAgreement(await API.agreementConfig());
  } catch (e) {
    if (e && e.status === 403) return; // 非管理员：静默（卡片整体不可见）
    const status = document.getElementById('agreement-status');
    if (status) status.textContent = '(加载失败)';
  }
}

async function saveAgreementSettings() {
  if (!isAdmin()) { toast('仅管理员可修改协议设置', { type: 'error' }); return; }
  const body = readAgreementInputs();
  // 前端预检只挡「明显超长」，措辞与后端的 400 保持同一个意思（不另立一套文案）
  if (body.terms.length > AGREEMENT_BODY_MAX || body.privacy.length > AGREEMENT_BODY_MAX) {
    agMsg(`单份协议不能超过 ${AGREEMENT_BODY_MAX} 个字符`, 'bad');
    return;
  }
  try {
    const r = await API.saveAgreementConfig(body);
    renderAgreement(r);
    agMsg('协议设置已保存', 'ok');
    toast('协议设置已保存', { type: 'success' });
  } catch (e) {
    agMsg('保存失败：' + (e.message || '未知错误'), 'bad');
  }
}

/**
 * 预览渲染结果（打的是编辑框里**尚未保存**的内容）。
 *
 * 渲染在服务端做（`POST /agreements/preview`），与访客看到的**同一个渲染器** ——
 * 若在前端再写一份 Markdown 实现，预览与实际渲染就一定会在某个边界上分叉，
 * 而这种分叉只有等访客看到不一样的东西才会被发现。
 */
async function previewAgreement() {
  if (!isAdmin()) { toast('仅管理员可预览协议', { type: 'error' }); return; }
  const btn = document.getElementById('btn-agreement-preview');
  if (btn) btn.disabled = true;
  try {
    const r = await API.previewAgreement(readAgreementInputs());
    const docs = (r && r.docs) || {};
    const part = (key, title) => {
      const d = docs[key] || {};
      const body = d.html ? `<div class="ag-doc">${d.html}</div>`
        : '<div class="lk-empty">（未填写 —— 指向它的链接会显示为普通文字）</div>';
      return `<h4 class="ag-prev-title">${escapeHtml(title)}</h4>${body}`;
    };
    openAgreementDialog({
      title: '协议预览（未保存）',
      html: part('terms', '用户协议') + part('privacy', '隐私协议'),
    });
  } catch (e) {
    agMsg('预览失败：' + (e.message || '未知错误'), 'bad');
  } finally {
    // 无论成功失败都必须恢复按钮，否则一次网络失败会让预览永久点不动
    if (btn) btn.disabled = false;
  }
}

/* ============================ 订单取回（仅管理员，R65） ============================ */

/**
 * 「订单取回」卡片：付费分享页「恢复购买」的两道护栏。
 *
 * ## 为什么没有启用开关
 *
 * 需求明确「该卡片不需要开关，默认持久化」。这不是省一块 UI —— 两个值都是**护栏**：
 * `maxUses` 关掉等于让订单号变成无限制的万能凭证（一个号码可以给一群人用），
 * `maxFails` 关掉等于对匿名端点开放无限次猜测。没有「合理的关闭场景」，
 * 也就没有开关可言；要放宽就把数字调大。
 *
 * ## 前端只做「友好提示」，不复制边界
 *
 * 真正的边界在 `limits.js`（服务端 400 会带原因）。这里只把「明显不是数字」和
 * 「显然越界」提前挡住，避免为一个笔误跑一趟请求 —— 但**绝不**把值静默改成合法值：
 * 界面显示 3、实际存了 1，是最难发现的一类分叉（见 `parseMbpsInput` 的同款说明）。
 */
const RESTORE_USES_MIN = 1;
const RESTORE_USES_MAX = 100;
const RESTORE_FAILS_MIN = 1;
const RESTORE_FAILS_MAX = 50;

function restoreMsg(text, cls) {
  const msg = document.getElementById('restore-msg');
  if (!msg) return;
  msg.textContent = text;
  msg.className = 'form-msg show ' + (cls || 'ok');
}

/** 读一个整数输入框：空串 / 非整数 / 越界都给出可读原因（返回 `{ ok, value, error }`） */
function readIntInput(id, min, max, label) {
  const el = document.getElementById(id);
  const raw = el ? String(el.value || '').trim() : '';
  if (!raw) return { ok: false, error: `请填写${label}` };
  if (!/^\d+$/.test(raw)) return { ok: false, error: `${label}须为整数` };
  const n = Number(raw);
  if (n < min || n > max) return { ok: false, error: `${label}须在 ${min}–${max} 之间` };
  return { ok: true, value: n };
}

/** 用服务端视图回填表单 */
function renderRestore(c) {
  c = c || {};
  const uses = document.getElementById('restore-max-uses');
  const fails = document.getElementById('restore-max-fails');
  if (uses) uses.value = c.maxUses === undefined ? '' : String(c.maxUses);
  if (fails) fails.value = c.maxFails === undefined ? '' : String(c.maxFails);
  const status = document.getElementById('restore-status');
  if (status) {
    status.textContent = (c.maxUses && c.maxFails)
      ? `（每笔订单 ${c.maxUses} 次 · 连续输错 ${c.maxFails} 次封 24 小时）`
      : '';
  }
}

async function loadRestore() {
  if (!isAdmin()) return; // 普通用户连请求都不发（卡片已整卡隐藏）
  try {
    renderRestore(await API.restoreConfig());
  } catch (e) {
    if (e && e.status === 403) return; // 非管理员：静默（卡片整体不可见）
    const status = document.getElementById('restore-status');
    if (status) status.textContent = '(加载失败)';
  }
}

async function saveRestoreSettings() {
  if (!isAdmin()) { toast('仅管理员可修改订单取回设置', { type: 'error' }); return; }
  const uses = readIntInput('restore-max-uses', RESTORE_USES_MIN, RESTORE_USES_MAX, '取回次数限制');
  if (!uses.ok) { restoreMsg(uses.error, 'bad'); return; }
  const fails = readIntInput('restore-max-fails', RESTORE_FAILS_MIN, RESTORE_FAILS_MAX, '错误尝试次数上限');
  if (!fails.ok) { restoreMsg(fails.error, 'bad'); return; }
  try {
    const r = await API.saveRestoreConfig({ maxUses: uses.value, maxFails: fails.value });
    renderRestore(r);
    restoreMsg('订单取回设置已保存（立即生效）', 'ok');
    toast('订单取回设置已保存', { type: 'success' });
  } catch (e) {
    restoreMsg('保存失败：' + (e.message || '未知错误'), 'bad');
  }
}

/* ============================ 线程并发（仅管理员，R48） ============================ */

/**
 * 「线程并发」卡片：设置**同时上传 / 加密的文件数**（最小 1）。
 *
 * 值的**唯一权威**是 `App.state.uploadConcurrency`（由 `main.js` 的 `loadConfig()`
 * 从 `/api/config` 的 `concurrency.files` 写入）—— 与 `upload.js` 的调度器读的是
 * **同一个字段**。卡片不另存一份「界面上的值」，否则「表单里是 6、实际按 3 调度」
 * 这类分叉迟早出现（R47 的教训：同一状态只允许一个落点）。
 */
function concFilesInput() { return document.getElementById('conc-files'); }

function renderConcurrency() {
  const el = concFilesInput();
  const v = Number(App.state.uploadConcurrency);
  const cur = Number.isFinite(v) && v >= FILE_CONCURRENCY_MIN ? Math.floor(v) : FILE_CONCURRENCY_MIN;
  if (el) el.value = String(cur);
  updateConcPreview();
}

/**
 * 实时预览：把「同时几个文件」按连接预算推导出「每文件几片、合计几条连接」。
 *
 * 推导本身与调度器**同源**（`util.js` 的 `uploadPlanNotice()`），因此这里显示什么、
 * 上传时就按什么跑 —— 预览不会成为第二份「说法」。
 */
function updateConcPreview() {
  const el = concFilesInput();
  const out = document.getElementById('conc-plan-preview');
  const status = document.getElementById('conc-status');
  if (status) status.textContent = `（当前 ${App.state.uploadConcurrency}）`;
  const n = Number(el ? el.value : App.state.uploadConcurrency);
  if (!Number.isFinite(n) || n < FILE_CONCURRENCY_MIN) {
    if (out) out.textContent = `⚠️ 请填写不小于 ${FILE_CONCURRENCY_MIN} 的整数。`;
    return;
  }
  if (out) out.textContent = uploadPlanNotice(Math.floor(n));
}

async function saveConcurrency() {
  const el = concFilesInput();
  const n = Number(el ? el.value : NaN);
  if (!Number.isFinite(n) || n < FILE_CONCURRENCY_MIN || Math.floor(n) > FILE_CONCURRENCY_MAX) {
    toast(`同时上传 / 加密的文件数必须是 ${FILE_CONCURRENCY_MIN} ~ ${FILE_CONCURRENCY_MAX} 之间的整数`, { type: 'warn' });
    return;
  }
  try {
    const v = await API.saveConcurrency(Math.floor(n));
    App.state.uploadConcurrency = v.files;
    renderConcurrency();
    toast(`已保存：可同时上传 / 加密 ${v.files} 个文件（对之后发起的上传生效）`, { type: 'success' });
  } catch (e) {
    toast('保存失败：' + e.message, { type: 'error', duration: 6000 });
  }
}

async function loadUsers() {
  // 只有管理员需要（也应该）拉取用户列表；普通用户即便被误调用也不发请求
  if (!canManageUsers()) { reset(); return; }

  const card = document.getElementById('sysset-user-card');
  const table = document.getElementById('user-table');
  const countEl = document.getElementById('user-count');
  const myId = ++usersRenderId;

  try {
    const r = await API.users();
    // 期间又发起了新的加载（或已登出）→ 丢弃本次响应，避免旧数据覆盖新状态
    if (myId !== usersRenderId) return;
    usersState = r.users || [];
    if (card) card.hidden = false;
    if (countEl) countEl.textContent = usersState.length ? `（${usersState.length}）` : '';
    renderUsers();
  } catch (e) {
    if (myId !== usersRenderId) return;
    if (e && e.status === 403) {
      // 服务端拒绝（理论上不会发生，因为入口已按角色收口）→ 整卡隐藏
      if (card) card.hidden = true;
      return;
    }
    if (table) table.innerHTML = `<div class="lk-empty">用户列表加载失败：${escapeHtml(e.message)}</div>`;
  }
}

/**
 * 封禁状态的展示映射（前端**唯一**判据，R33）。
 *
 * `u.ban` 由服务端 `config-store.banInfo()` 算好，其中已有 `state`：`none` / `active` /
 * `expired`。前端**刻意不再自行比较时间** —— 一旦这里也写一份「until < now」的判断，
 * 浏览器时钟偏差、时区处理差异都会让两处判据分叉，表现就是「列表显示已解封、
 * 登录仍被拒」这种只能翻代码才解释得通的现象。这里只做**枚举 → 文案**的映射。
 */
const BAN_LABEL = {
  active: '已封禁',
  expired: '封禁已到期',
};

function banBadge(u) {
  const b = (u && u.ban) || {};
  if (b.state === 'active') {
    const bits = [];
    if (b.reason) bits.push(`原因：${b.reason}`);
    bits.push(b.until ? `解封时间：${fmtTime(b.until)}` : '解封时间：永久（需手动解封）');
    return `<span class="lk-badge bad" title="${escapeHtml(bits.join('；'))}">${BAN_LABEL.active}</span>`;
  }
  if (b.state === 'expired') {
    return `<span class="lk-badge gone" title="封禁已到期，该用户可正常登录；再点「封禁」可重新设置">${BAN_LABEL.expired}</span>`;
  }
  return '<span class="bk-sub">正常</span>';
}

/**
 * 用户表格 HTML —— 卡片列表与「全部用户」对话框的**唯一渲染器**（R35）。
 *
 * 两处各写一份表格，是这类界面最典型的腐烂方式：新增一列或一个按钮只改了一处，
 * 另一处静默落后，于是出现「卡片里能封禁、对话框里却不能」这种只能翻代码才解释得通的现象。
 * 因此它只接受「要渲染哪些用户」，渲染进哪个容器由调用方决定。
 */
function userTableHtml(users, currentId) {
  /**
   * R71：**「管理员只能管理普通用户」在界面上的落地点**。
   *
   * 判据只看「当前登录者是不是根用户」+「目标那一行的角色」，与服务端
   * `roles.canManageUser()` 同口径。管理员看到的他人 admin / root 行里，编辑 / 封禁 /
   * 删除三个按钮一律 `disabled` 并带说明性 `title` —— 刻意不渲染成「可点但报错」：
   * 用户点下去拿到 403 只会以为是系统故障，而灰掉的按钮 + 提示能直接回答「为什么不让我点」。
   *
   * ⚠️ 这只是第一层。真正的边界在 `routes/users.js` 的 `denyIfCannotManage()`：
   * 直接打接口（改地址栏、用 curl）一样会被 403 挡住。
   */
  const meRole = (App.state.user && App.state.user.role) || '';
  const iAmRoot = meRole === 'root';
  return `
    <table class="lk-table user-tbl">
      <thead><tr>
        <th>用户名</th><th>邮箱</th><th>角色</th><th>状态</th><th>Windows Hello</th><th>限速</th><th>创建时间</th><th>最后更新</th><th style="width:210px;text-align:right">操作</th>
      </tr></thead>
      <tbody>
        ${users.map((u) => {
          const isSelf = u.id === currentId;
          const roleBadge = u.role === 'root'
            ? '<span class="lk-badge root" title="根用户：系统创建的第一个账户，角色不可授予、不可撤销">根用户</span>'
            : (u.role === 'admin'
              ? '<span class="lk-badge admin">管理员</span>'
              : '<span class="lk-badge">普通用户</span>');
          const selfMark = isSelf ? '<span class="lk-badge self" style="margin-left:6px">当前账户</span>' : '';
          const helloBadge = u.webauthnEnabled
            ? '<span class="lk-badge ok" title="已启用：登录时需通过 Windows Hello 验证">已启用</span>'
            : '<span class="bk-sub">未启用</span>';
          /**
           * 越权不可为：目标不是普通用户，而当前登录者不是根用户。
           * 自己那一行不参与这条判定（自己不是「他人」，且下面另有自保护）。
           */
          const denied = !isSelf && !iAmRoot && u.role !== 'user';
          const denyTitle = `管理员只能管理普通用户：该账户是${roleLabel(u.role)}，仅根用户可管理`;
          // R40：自己那一行**不渲染**「编辑」按钮（需求：管理员不能在「用户管理」里编辑自己）。
          // 与封禁/删除同一条思路 —— 这张卡片管的是「别的账户」。自己的资料走账户菜单的
          // 「编辑资料」（profile.js），那里同样能改用户名 / 密码 / Windows Hello，能力不缺。
          // 刻意「不渲染」而不是 disabled：留一个永远点不动的按钮，只会让人以为是坏了。
          const editBtn = isSelf ? ''
            : `<button class="mini-btn" data-act="edit" data-id="${escapeHtml(u.id)}" type="button"${denied ? ` disabled title="${escapeHtml(denyTitle)}"` : ''}>编辑</button>`;
          // 删除按钮：自己的行禁用（不能删除当前登录账户）
          const delBtn = `<button class="mini-btn danger" data-act="del" data-id="${escapeHtml(u.id)}" type="button" ${isSelf ? 'disabled title="不能删除当前登录账户"' : (denied ? `disabled title="${escapeHtml(denyTitle)}"` : '')}>删除</button>`;
          // R33：封禁 / 解封。自己的行不给按钮（服务端也会 400 拦下自封禁）——
          // 否则管理员一不小心就把自己锁在系统外，且没有任何人能帮他解开。
          const banned = (u.ban || {}).state === 'active';
          const banBtn = isSelf ? ''
            : (banned
              ? `<button class="mini-btn" data-act="unban" data-id="${escapeHtml(u.id)}" type="button" title="${denied ? escapeHtml(denyTitle) : '立即解除封禁，该账户可立刻重新登录'}"${denied ? ' disabled' : ''}>解封</button>`
              : `<button class="mini-btn danger" data-act="ban" data-id="${escapeHtml(u.id)}" type="button" title="${denied ? escapeHtml(denyTitle) : '设置封禁原因与到期时间'}"${denied ? ' disabled' : ''}>封禁</button>`);
          return `<tr>
            <td><b>${escapeHtml(u.username)}</b>${selfMark}</td>
            <td class="lk-email">${u.email
              ? `<span title="${escapeHtml(u.email)}">${escapeHtml(u.email)}</span>`
              : '<span class="bk-sub">未绑定</span>'}</td>
            <td>${roleBadge}</td>
            <td>${banBadge(u)}</td>
            <td>${helloBadge}</td>
            <td class="lk-speed">${speedCellHtml('user', u.id, u.speedLimit, true)}</td>
            <td class="bk-sub">${fmtTime(u.createdAt)}</td>
            <td class="bk-sub">${fmtTime(u.updatedAt)}</td>
            <td class="lk-acts" style="text-align:right">
              ${editBtn}
              ${banBtn}
              ${delBtn}
            </td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>`;
}

/**
 * 绑定列表行内按钮（卡片与对话框共用）。
 *
 * `root` 限定查询范围是关键：不限定就会把**另一个容器**里的按钮一并绑上，
 * 于是点卡片里第 3 行的「删除」可能作用到对话框里的第 3 行（两个列表的 DOM
 * 顺序并不保证一致）。`users` 只传「这个容器刚刚渲染过的那一批」。
 */
function bindUserRowActions(root, users) {
  root.querySelectorAll('[data-act]').forEach((btn) => {
    const id = btn.getAttribute('data-id');
    const act = btn.getAttribute('data-act');
    const user = users.find((x) => x.id === id);
    if (!user) return;
    if (act === 'edit') {
      btn.onclick = () => showUserForm(user);
    } else if (act === 'del') {
      btn.onclick = () => deleteUser(user);
    } else if (act === 'ban') {
      btn.onclick = () => showBanForm(user);
    } else if (act === 'unban') {
      btn.onclick = () => unbanUser(user);
    } else if (act === 'speed') {
      // R37：用户级下载限速。本卡片仅管理员可见，故 `canEdit` 恒为真
      btn.onclick = () => openSpeedLimitDialog({
        scope: 'user', id: user.id, name: user.username,
        current: user.speedLimit, onSaved: loadUsers,
      });
    }
  });
}

/**
 * 「显示全部」按钮的显隐（R35 需求 2 / 3）。
 *
 * 判据与提示文案下沉到 `util.previewMoreState()`（R36：四张卡片共用）——
 * 那里的判据是**严格大于**：正好 10 个用户时卡片已经完整展示了全部用户，
 * 此时再摆一个「显示全部」，点开只能看到与卡片一字不差的一份副本。
 */
function updateUserMore(total) {
  const more = document.getElementById('user-more');
  const hint = document.getElementById('user-more-hint');
  const { over, hint: hintText } = previewMoreState(total, USER_PREVIEW_LIMIT, '位用户');
  if (more) more.hidden = !over;
  if (hint) hint.textContent = hintText;
}

function renderUsers() {
  const table = document.getElementById('user-table');
  if (!table) return;
  const users = usersState || [];
  const currentId = App.state.user ? App.state.user.id : null;

  if (!users.length) {
    table.innerHTML = `<div class="lk-empty">暂无用户</div>`;
    updateUserMore(0);
    repaintAllUsers();
    return;
  }

  // 需求 1：卡片列表最多展示 USER_PREVIEW_LIMIT 个用户（按服务端顺序取前 N 个）
  const shown = users.slice(0, USER_PREVIEW_LIMIT);
  table.innerHTML = userTableHtml(shown, currentId);
  bindUserRowActions(table, shown);

  updateUserMore(users.length);
  repaintAllUsers(); // 对话框开着时同步刷新：删/封/改名之后两边必须一致
}

/* ============================ 全部用户对话框（R35 / R36） ============================ */
/*
 * 用户数超过 USER_PREVIEW_LIMIT 时，卡片只展示前 10 位，「显示全部」把其余用户
 * 连同**搜索框与角色筛选**放进一个对话框：列表自带滚动条，工具条固定在顶部、不随列表滚走。
 *
 * 三条容易做错的约束：
 *  1. 对话框里的行**必须**带完整操作按钮。「列表里看不见的用户 = 管不了的用户」
 *     是这一版最可能犯的错：50 个用户时后 40 个将永远无法编辑 / 封禁 / 删除。
 *  2. 所有变更（删除 / 封禁 / 编辑保存）都经由 `loadUsers() → renderUsers()` 这**一个**
 *     收口点，所以对话框的重绘挂在 `renderUsers()` 末尾（`repaintAllUsers()`），
 *     而不是在每个操作里各写一遍刷新 —— 那样迟早漏一个。
 *  3. R36：对话框骨架下沉到 `listdialog.js` 的 `openListDialog()`（四张列表卡片共用），
 *     本文件只提供数据与**卡片同款**的行渲染 / 绑定。
 */

/** 重绘「全部用户」列表（对话框没开时是空操作） */
function repaintAllUsers() {
  if (usersDialog) usersDialog.repaint();
}

/** 打开「全部用户」对话框（R35 需求 3；R36 需求 0：新增角色下拉筛选） */
function showAllUsers() {
  if (!canManageUsers()) return;
  if (usersDialog) return; // 连点两次不得叠出第二层遮罩（句柄在 onClose 里复位）

  const users = usersState || [];
  const currentId = App.state.user ? App.state.user.id : null;
  usersDialog = openListDialog({
    idPrefix: 'user-all',
    title: `全部用户（共 ${users.length} 位）`,
    placeholder: '搜索用户名（不区分大小写）',
    cls: 'user-all-dialog', // 7 列表格要的宽度（见 style.css）
    unit: '位用户',
    unitShort: '位',
    emptyAll: '暂无用户',
    emptyMatch: '没有匹配的用户',
    selects: [{
      id: 'role',
      title: '按角色筛选',
      value: '',
      options: [
        { value: '', text: '全部角色' },
        { value: 'admin', text: '管理员' },
        { value: 'user', text: '普通用户' },
      ],
    }],
    items: () => usersState || [],
    filter: (list, st) => filterUsersByName(list, st.query, st.filters.role),
    // 卡片与对话框共用同一个表格渲染器与同一套行按钮绑定
    rowHtml: (shown) => userTableHtml(shown, currentId),
    bindRows: (list, shown) => bindUserRowActions(list, shown),
    onClose: () => { usersDialog = null; },
  });
}

/* ============================ 账户封禁（R33） ============================ */

/** 封禁弹窗的默认到期时间（天）。留空才是永久，故给一个真实默认值避免误触"永久" */
const BAN_DEFAULT_DAYS = 7;

/** `datetime-local` 需要的**本地**时间串（`YYYY-MM-DDTHH:mm`，刻意不含时区） */
function localDateTimeValue(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 封禁弹窗：**封禁原因编辑框** + **到期时间选择器**（需求 2 / 4）。
 *
 * 时间控件用原生 `<input type="datetime-local">`（零依赖、无第三方日期库）。
 * ⚠️ 它的值**不带时区**（形如 `2026-10-11T12:00`），必须由这里用
 * `new Date(v).getTime()` 按**浏览器本地时区**换算成 epoch 毫秒后再提交；
 * 直接把那个字符串发给服务端，在「浏览器时区 ≠ 服务器时区」时必然错位
 * （服务端会按自己的时区解释它），表现为封禁提前/延后若干小时生效。
 */
function showBanForm(user) {
  if (!user) return;
  if (!isAdmin()) { toast('仅管理员可封禁用户', { type: 'warn' }); return; }

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="form-item">
      <label>封禁原因 <span class="req">*</span></label>
      <textarea id="ban-reason" rows="3" maxlength="200"
        placeholder="将展示给被封用户，例如：多次上传违规内容"></textarea>
      <div class="hint">该原因会显示在用户登录时，请填写得具体、可理解（最多 200 字）。</div>
    </div>
    <div class="form-item">
      <label>封禁到期时间</label>
      <input type="datetime-local" id="ban-until" value="${escapeHtml(localDateTimeValue(Date.now() + BAN_DEFAULT_DAYS * 86400000))}">
      <div class="hint">到期后<b>自动解除</b>，无需手动操作。清空此项 = <b>永久封禁</b>（须管理员手动解封）。</div>
    </div>
    <div id="ban-msg" class="form-msg"></div>
  `;

  const m = openModal({
    title: `封禁用户「${user.username}」`,
    body: wrap,
    foot: [
      { text: '取消', onClick: (o, close) => close() },
      { text: '确认封禁', cls: 'danger', onClick: (o, close) => submitBan(o, close, user) },
    ],
  });
  // 该弹窗没有 input[type=text]，回车提交单独绑在原因框上
  const reasonEl = wrap.querySelector('#ban-reason');
  if (reasonEl) reasonEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitBan(m.overlay, m.close, user); }
  });
}

async function submitBan(overlay, close, user) {
  const reason = ((overlay.querySelector('#ban-reason') || {}).value || '');
  const raw = ((overlay.querySelector('#ban-until') || {}).value || '');
  const msgEl = overlay.querySelector('#ban-msg');
  const showMsg = (text, cls) => {
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.className = 'form-msg show ' + cls;
  };

  // 只做「必填」这一类本地校验；原因长度、时间格式、时间是否已过一律由服务端裁定
  // （`config-store.setUserBan()` 是唯一实现点），避免两处各写一份规则后逐渐分叉。
  if (!reason.trim()) { showMsg('请填写封禁原因', 'bad'); return; }

  let until = '';
  if (raw) {
    const ms = new Date(raw).getTime();
    if (!Number.isFinite(ms)) { showMsg('封禁到期时间格式不正确', 'bad'); return; }
    until = ms; // 本地时区 → epoch 毫秒（绝对时刻），服务端按 ISO 存储
  }

  try {
    const r = await API.banUser(user.id, { reason: reason.trim(), until });
    close();
    await loadUsers();
    const revoked = (r && r.sessionsRevoked) || 0;
    toast(revoked > 0
      ? `已封禁「${user.username}」，其 ${revoked} 个会话已立即失效`
      : `已封禁「${user.username}」`, { type: 'success' });
  } catch (e) {
    showMsg(e.message || '封禁失败', 'bad');
  }
}

/** 立即解除封禁（需求 3）。不需要二次确认之外的任何输入 —— 解封永远可以再封回去。 */
async function unbanUser(user) {
  if (!user) return;
  if (!isAdmin()) { toast('仅管理员可解除封禁', { type: 'warn' }); return; }
  const ok = await confirmDialog({ allowHtml: true,
    title: '解除封禁',
    message: `确定立即解除用户「<b>${escapeHtml(user.username)}</b>」的封禁吗？<br>解除后该账户可立即正常登录。`,
    okText: '解除封禁',
  });
  if (!ok) return;
  try {
    await API.unbanUser(user.id);
    await loadUsers();
    toast('已解除封禁', { type: 'success' });
  } catch (e) {
    toast('解除封禁失败：' + e.message, { type: 'error', duration: 6000 });
  }
}

/**
 * 用户表单（**管理员专用** —— 普通用户走 profile.js 的「编辑资料」弹窗）。
 *
 * 两种形态：
 *  1. 新增用户 —— 用户名 / 密码 / 角色
 *  2. 编辑用户 —— 同上 + Windows Hello 开关；编辑自己时不可改角色
 */
function showUserForm(user) {
  const isEdit = !!user;
  const isSelf = isEdit && App.state.user && user.id === App.state.user.id;
  const admin = isAdmin();
  // 防御性兜底：本卡片仅管理员可见，普通用户正常到不了这里（服务端也会 403）
  if (!admin) {
    toast('仅管理员可编辑用户', { type: 'warn' });
    return;
  }
  /**
   * R71：**角色只有根用户能改**，且不能改自己（防止把自己降级后失去管理能力）。
   *
   * 「管理员能改角色」等于「管理员能授予角色」—— 他可以把普通用户提成管理员
   * （= 添加管理员，需求禁止），也可以把自己这级账户降级后再删除（两步越权）。
   * 因此管理员看到的角色是**只读文本**，不是下拉框。
   */
  const canEditRole = admin && !isSelf && App.state.user && App.state.user.role === 'root';
  const helloEnabled = !!(isEdit && user.webauthnEnabled);

  // Windows Hello 自助开关**只在自己编辑自己时**出现。
  // 逻辑与 profile.js 完全一致（同一份 webauthnReadiness 判定），
  // 因此管理员从「用户管理」点自己那一行的「编辑」，与从账户菜单点「编辑资料」，
  // 看到的开关、状态与失败原因都一模一样 —— 不再出现"一处有一处没有"的困扰。
  const readiness = webauthnReadiness();
  const helloUsable = readiness.ok;
  const helloHint = readiness.hint;

  const form = document.createElement('div');
  form.innerHTML = `
    <div class="form-item">
      <label>用户名 <span class="req">*</span></label>
      <input type="text" id="u-f-username" maxlength="32" placeholder="2-32 位，支持中英文/数字/@.-_"
        value="${isEdit ? escapeHtml(user.username || '') : ''}" autocomplete="off" spellcheck="false">
      <div class="hint">用户名用于登录，2-32 个字符，支持中文、英文字母、数字及 @ . - _ 符号。</div>
    </div>
    <div class="form-item">
      <label>密码 ${isEdit ? '<span class="hint" style="margin-left:6px">留空则不修改密码</span>' : '<span class="req">*</span>'}</label>
      <input type="password" id="u-f-password" maxlength="128" placeholder="${isEdit ? '留空保持原密码不变' : '8-128 位'}" autocomplete="new-password">
    </div>
    <div class="form-item">
      <label>确认密码 ${isEdit ? '<span class="hint" style="margin-left:6px">留空则不修改</span>' : '<span class="req">*</span>'}</label>
      <input type="password" id="u-f-confirm" maxlength="128" placeholder="${isEdit ? '留空保持原密码不变' : '再次输入密码'}" autocomplete="new-password">
    </div>
    <!-- R54②（需求 2.5 / 2.6）：管理员可直接设置 / 修改任何人的邮箱；留空 = 不绑定 -->
    <div class="form-item">
      <label>邮箱 <span class="hint" style="margin-left:6px">留空 = 不绑定</span></label>
      <input type="text" id="u-f-email" maxlength="254" placeholder="用于找回密码，可留空"
        value="${isEdit ? escapeHtml(user.email || '') : ''}" autocomplete="off" spellcheck="false">
      <div class="hint">
        邮箱是<b>「忘记密码」的收件地址</b>。管理员设置的邮箱<b>直接视为已验证</b>（管理员本来就能重置
        任何人的密码，不构成新增风险）；用户若想改自己的邮箱，需在「编辑资料」里走验证码。
      </div>
    </div>
    ${canEditRole ? `
    <div class="form-item">
      <label>角色</label>
      <select id="u-f-role">
        <option value="user" ${isEdit && user.role === 'user' ? 'selected' : ''}>普通用户</option>
        <option value="admin" ${isEdit && user.role === 'admin' ? 'selected' : ''}>管理员</option>
      </select>
      <div class="hint">
        管理员可访问用户管理与系统全部功能，但<b>只能管理普通用户</b>；普通用户仅可登录使用文件操作。
        「根用户」只属于系统创建的第一个账户，<b>不可授予、不可撤销</b>，故不在此列出。
      </div>
    </div>` : (isEdit ? `
    <div class="form-item">
      <label>角色</label>
      <input type="text" value="${roleLabel(user.role)}" disabled>
      <div class="hint">${isEdit && user.role === 'root'
        ? '根用户的角色不可变更（既不可授予，也不可撤销）。'
        : (isSelf
          ? '不能修改自己的角色（防止失去管理权限）。'
          : '只有根用户可以调整角色。如需新增管理员，请联系根用户。')}</div>
    </div>` : '')}
    ${isEdit ? (isSelf ? `
    <div class="form-item">
      <label class="u-hello-label">
        <input type="checkbox" id="u-f-hello" ${helloEnabled ? 'checked' : ''} ${helloUsable ? '' : 'disabled'}>
        <span>启用 Windows Hello 验证</span>
      </label>
      <div class="hint">
        ${helloUsable
          ? '启用后，登录时在输入密码之后<b>还需通过本机 Windows Hello</b>验证才能真正进入系统。需输入当前密码才能绑定 Windows Hello。'
          : '当前环境不可用：' + escapeHtml(helloHint)}
      </div>
      <div id="u-f-hello-msg" class="form-msg"></div>
    </div>` : `
    <div class="form-item">
      <label>Windows Hello 验证</label>
      <div style="display:flex;align-items:center;gap:10px">
        <span>${helloEnabled ? '<span class="lk-badge ok">已启用</span>' : '<span class="bk-sub">未启用</span>'}</span>
        ${helloEnabled ? '<button type="button" class="mini-btn danger" id="u-f-hello-reset">清除其 Windows Hello 凭据</button>' : ''}
      </div>
      <div class="hint">Windows Hello 必须由用户本人在自己的设备上启用（需 Windows Hello 硬件与安全上下文）。若用户更换设备后无法验证，可在此清除其凭据以恢复密码登录。</div>
    </div>`) : ''}
    <div id="u-f-msg" class="form-msg"></div>
  `;

  const m = openModal({
    title: isEdit ? '编辑用户' : '添加用户',
    body: form,
    foot: [
      { text: '取消', onClick: (o, close) => close() },
      { text: isEdit ? '保存修改' : '创建用户', cls: 'primary', onClick: (o, close) => saveUserFromForm(o, close, user) },
    ],
  });

  form.querySelectorAll('input[type="text"], input[type="password"]').forEach((inp) => {
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveUserFromForm(m.overlay, m.close, user); } });
  });

  // 编辑自己时：勾选即唤起 Windows Hello 完成注册（与 profile.js 同一套流程）
  const helloBox = form.querySelector('#u-f-hello');
  const helloMsg = form.querySelector('#u-f-hello-msg');
  if (helloBox) {
    helloBox.addEventListener('change', async () => {
      if (!helloBox.checked) return; // 取消勾选只改 UI，真正关闭在保存时处理
      const pwd = (form.querySelector('#u-f-password') || {}).value || '';
      if (!pwd) {
        helloBox.checked = false;
        if (helloMsg) {
          helloMsg.textContent = '请先在上方「密码」栏输入当前密码，用于确认是本人在操作';
          helloMsg.className = 'form-msg show bad';
        }
        return;
      }
      if (helloMsg) { helloMsg.textContent = '正在唤起 Windows Hello，请按系统提示完成验证…'; helloMsg.className = 'form-msg show'; }
      try {
        const r = await registerWindowsHello(API, pwd);
        if (r && r.user) {
          user.webauthnEnabled = true;
          if (App.state.user && App.state.user.id === user.id) App.state.user.webauthnEnabled = true;
          if (helloMsg) { helloMsg.textContent = '已启用：登录时将要求 Windows Hello 验证'; helloMsg.className = 'form-msg show ok'; }
          toast('Windows Hello 已启用', { type: 'success' });
        }
      } catch (e) {
        helloBox.checked = false;
        if (helloMsg) { helloMsg.textContent = e.message || '启用失败'; helloMsg.className = 'form-msg show bad'; }
      }
    });
  }

  // 管理员清除他人凭据（自助启用 / 关闭走 profile.js）
  const helloReset = form.querySelector('#u-f-hello-reset');
  if (helloReset) {
    helloReset.onclick = async () => {
      const ok = await confirmDialog({ allowHtml: true,
        title: '清除 Windows Hello 凭据',
        message: `确定清除用户「<b>${escapeHtml(user.username)}</b>」的 Windows Hello 凭据吗？<br>清除后该用户将回到<b>仅密码登录</b>，可重新自行启用。`,
        okText: '清除', danger: true,
      });
      if (!ok) return;
      try {
        await API.adminDisableWebauthn(user.id);
        toast('已清除该用户的 Windows Hello 凭据', { type: 'success' });
        m.close();
        await loadUsers();
      } catch (e) {
        toast('操作失败：' + e.message, { type: 'error', duration: 6000 });
      }
    };
  }
}

async function saveUserFromForm(overlay, close, existing) {
  const username = (overlay.querySelector('#u-f-username') || {}).value || '';
  const password = (overlay.querySelector('#u-f-password') || {}).value || '';
  const confirm = (overlay.querySelector('#u-f-confirm') || {}).value || '';
  const email = ((overlay.querySelector('#u-f-email') || {}).value || '').trim().toLowerCase();
  const roleSel = overlay.querySelector('#u-f-role');
  const role = roleSel ? roleSel.value : 'user';
  const isEdit = !!existing;
  const msgEl = overlay.querySelector('#u-f-msg');

  const showMsg = (text, cls) => {
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.className = 'form-msg show ' + cls;
  };

  if (!username.trim()) { showMsg('用户名不能为空', 'bad'); return; }
  if (!isEdit && !password) { showMsg('密码不能为空', 'bad'); return; }
  if (password && password.length < 8) { showMsg('密码长度不能少于 8 位', 'bad'); return; }
  if (password !== confirm) { showMsg('两次输入的密码不一致', 'bad'); return; }

  const body = { username: username.trim() };
  if (roleSel) body.role = role;
  if (password) { body.password = password; body.confirmPassword = confirm; }
  /**
   * R54②：邮箱。**只在确实变了时才提交** —— 否则每次改密码都会把 `email` 一并塞进
   * patch，从而白白走一遍唯一性判据（对一个根本没动邮箱的编辑来说，那只是一条
   * 多出来的失败路径：「该邮箱已被其他账户使用」会在改密码时报出来）。
   * 空串是**合法值**（= 解绑），故判据是 `!== undefined` 而不是真值判断。
   */
  if (!isEdit || email !== String(existing.email || '').trim().toLowerCase()) body.email = email;

  try {
    if (isEdit) {
      await API.updateUser(existing.id, body);
    } else {
      await API.addUser(body);
    }
    close();
    await loadUsers();
    toast(isEdit ? '用户已更新' : '用户已创建', { type: 'success' });
  } catch (e) {
    showMsg(e.message || '保存失败', 'bad');
  }
}

async function deleteUser(user) {
  if (!user) return;
  if (!isAdmin()) { toast('仅管理员可删除用户', { type: 'warn' }); return; }
  const isSelf = App.state.user && user.id === App.state.user.id;
  if (isSelf) { toast('不能删除当前登录的账户', { type: 'warn' }); return; }
  const ok = await confirmDialog({ allowHtml: true,
    title: '删除用户',
    message: `确定要删除用户「<b>${escapeHtml(user.username)}</b>」吗？此操作不可撤销。`,
    okText: '删除', danger: true,
  });
  if (!ok) return;
  try {
    await API.deleteUser(user.id);
    await loadUsers();
    toast('用户已删除', { type: 'success' });
  } catch (e) {
    toast('删除失败：' + e.message, { type: 'error', duration: 6000 });
  }
}

/* ============================ 负载均衡（按 API Key 的配额，R25） ============================ */
/*
 * **这张卡片同样只有管理员会看到**（纳入 ADMIN_ONLY_CARDS 整卡显隐）。
 *
 * 服务端返回的用量与写入闸门**同源**（`bucketStats.credentialUsage`）—— 卡片上写的数字
 * 就是闸门实际用来判定的数字，不会出现「界面显示没超、上传却被拦」。
 *
 * 列表形态是风箱（手风琴）：默认全部折叠，点标题行展开该密钥下的各桶占用；
 * 展开态存在 `lbOpen` 里并按密钥 id 记忆，刷新用量后不会把用户刚展开的项合上。
 */

const GB = 1024 * 1024 * 1024;
let lbUsage = null; // 服务端返回的 { credentials: [...] }
const lbOpen = new Set(); // 已展开的密钥 id（跨刷新保持）
let lbRenderId = 0; // 单调递增渲染序号：丢弃过期响应，避免慢请求覆盖新状态

/** 字节 → GB 数（保留 3 位小数，用于把配额回填到输入框） */
function bytesToGb(bytes) {
  const n = Number(bytes) || 0;
  return n > 0 ? Math.round((n / GB) * 1000) / 1000 : 0;
}

function loadLoadBalance() {
  if (!isAdmin()) return; // 普通用户连请求都不发（卡片已隐藏）
  const list = document.getElementById('lb-list');
  const myId = ++lbRenderId;
  if (list && !lbUsage) list.innerHTML = '<div class="lb-empty">正在加载用量…</div>';
  API.quotaUsage().then((r) => {
    if (myId !== lbRenderId) return;
    lbUsage = r;
    renderLoadBalance();
  }).catch((e) => {
    if (myId !== lbRenderId) return;
    if (e && e.status === 403) { // 非管理员（理论上不可达）→ 不暴露任何密钥信息
      if (list) list.innerHTML = '';
      return;
    }
    if (list) list.innerHTML = `<div class="lb-empty">用量加载失败：${escapeHtml(e.message)}</div>`;
  });
}

/* ---------------------- R99：完整性巡检（只读体检） ---------------------- */

/** 上一次渲染的巡检状态（点「立即巡检」后复用它做增量渲染，避免整块闪烁） */
let integrityState = null;

/**
 * 读巡检状态（仅管理员）。
 *
 * 这条请求**只读内存里的最近一次结果**，不会触发任何云端 HEAD —— 理由在
 * `server/routes/integrity.js` 顶部：切角色 / 切卡片 / 刷新都会调它，若这里顺手跑一轮，
 * 「打开系统设置页」就变成一次真实的云端扫描。
 */
function loadIntegrity() {
  if (!isAdmin()) return;
  const stateEl = document.getElementById('integrity-state-line');
  if (stateEl && !integrityState) stateEl.textContent = '加载中…';
  API.integrityStatus().then((st) => {
    integrityState = st;
    renderIntegrity(st);
  }).catch((e) => {
    if (e && e.status === 403) return; // 非管理员：卡片本就隐藏，不暴露任何信息
    if (stateEl) stateEl.textContent = '巡检状态读取失败：' + (e.message || '未知错误');
  });
}

/**
 * 「立即巡检」：**显式**动作，会真的对云端逐个发 HEAD。
 *
 * 之所以不做成"进页面就跑"：每轮都要消耗真实请求配额（每桶上限 `INTEGRITY_BATCH`），
 * 而用户打开设置页的动作里不包含"我同意花掉这些请求"这层意思。
 */
async function runIntegrity() {
  if (!isAdmin()) return;
  const btn = document.getElementById('btn-integrity-run');
  const statEl = document.getElementById('integrity-stat-line');
  if (btn) { btn.disabled = true; btn.textContent = '巡检中…'; }
  if (statEl) statEl.textContent = '正在按轮转游标逐个 HEAD 校验，请稍候…';
  try {
    const st = await API.integrityRun();
    integrityState = st;
    renderIntegrity(st);
    /**
     * R103：巡检**不等**发信（`commit()` 不 await，见 `server/integrity.js`），
     * 所以这次返回的 `notify` 还看不到投递结果。隔几秒再取一次状态 ——
     * 这次 GET 只读内存，不碰云端，代价可以忽略。
     */
    if (st && st.notify && st.notify.enabled) {
      setTimeout(() => { if (isAdmin()) loadIntegrity(); }, 5000);
    }
    const bad = Number(st && st.bad) || 0;
    toast(bad > 0 ? `巡检完成：发现 ${bad} 个异常对象` : '巡检完成：本轮未发现异常',
      { type: bad > 0 ? 'warn' : 'success' });
  } catch (e) {
    if (statEl) statEl.textContent = '巡检失败：' + (e.message || '未知错误');
    toast(e.message || '巡检失败', { type: 'error' });
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '立即巡检'; }
  }
}

/**
 * 渲染「异常通知」这两小块（R103 邮件 / R113 Webhook）。
 *
 * 与巡检结果**分开渲染**：通知是投递状态，它失败不代表云端有问题。
 * 每种「发不出去」的原因必须分别说清楚，否则管理员只能看到「没收到信 / 群里没动静」：
 *   ① 开关没开；② 地址没填；③ SMTP 没配（这一条最容易被漏 —— 两张卡片是分开配的）。
 *
 * ⚠️ Webhook 地址**不回填到输入框**：它是凭据（`?key=` / `?access_token=`），
 * 一旦回填就等于「任何能打开这个页面的人都能复制走它」，还会留在 DOM 与截图里。
 * 因此输入框永远从空开始，`placeholder` 显示脱敏后的已存地址，**留空 = 不修改**。
 */
function renderIntegrityNotify(n) {
  const v = n || {};
  const on = document.getElementById('integrity-notify-on');
  const email = document.getElementById('integrity-notify-email');
  const stateEl = document.getElementById('integrity-notify-state');
  const hintEl = document.getElementById('integrity-notify-hint');
  if (!on || !email || !stateEl) return;
  on.checked = Boolean(v.enabled);
  email.value = v.email || '';
  email.disabled = !on.checked;

  const bits = [];
  if (v.enabled && !v.smtpConfigured) bits.push('「发信设置」未配置，暂时发不出去');
  if (v.enabled && !v.email) bits.push('尚未填写收件邮箱');
  if (v.lastError) {
    bits.push(`上次发送失败：${v.lastError}`);
  } else if (v.lastSentAt) {
    bits.push(`上次通知：${fmtTime(v.lastSentAt)}`);
  } else if (v.enabled) {
    bits.push('尚未发送过通知');
  } else {
    bits.push('未开启');
  }
  stateEl.textContent = bits.join('｜');
  stateEl.style.color = (v.lastError || (v.enabled && !v.smtpConfigured))
    ? 'var(--warn-fg, #92400e)' : '';
  if (hintEl) hintEl.style.opacity = v.enabled ? '' : '0.72';

  renderIntegrityWebhook(v.webhook);
}

/** 渲染 Webhook 那一段（R113）：目标只显示脱敏写法，错误原样带出 */
function renderIntegrityWebhook(w) {
  const v = w || {};
  const on = document.getElementById('integrity-notify-webhook-on');
  const url = document.getElementById('integrity-notify-webhook-url');
  const stateEl = document.getElementById('integrity-notify-webhook-state');
  const hintEl = document.getElementById('integrity-notify-webhook-hint');
  if (!on || !url || !stateEl) return;
  on.checked = Boolean(v.enabled);
  // 不把原地址写回输入框（见函数头）；留空即为「不修改」
  url.value = '';
  url.placeholder = v.hasUrl
    ? `已保存：${v.url}（留空表示不修改）`
    : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…';
  url.disabled = !on.checked;

  const bits = [];
  if (v.enabled && !v.hasUrl) bits.push('尚未填写 Webhook 地址');
  if (v.lastError) {
    bits.push(`上次推送失败：${v.lastError}`);
  } else if (v.lastSentAt) {
    bits.push(`上次推送：${fmtTime(v.lastSentAt)}`);
  } else if (v.enabled) {
    bits.push(v.hasUrl ? '尚未推送过' : '未填写地址');
  } else {
    bits.push(v.hasUrl ? '未开启' : '未配置');
  }
  stateEl.textContent = bits.join('｜');
  stateEl.style.color = v.lastError ? 'var(--warn-fg, #92400e)' : '';
  if (hintEl) hintEl.style.opacity = v.enabled ? '' : '0.72';
}

/**
 * 保存通知设置（R103 / R113）。
 *
 * 前端只做「开关打开就必须有地址」这一条当场校验 —— 地址的合法性一律由服务端判
 * （`limits.parseEmailInput` / `webhook.assertSafeUrl` 是唯一实现点，浏览器里再写
 * 一份必然分叉）。
 *
 * ⚠️ `webhookUrl` **只在输入框非空时才放进请求体**：空串在服务端的语义是
 * 「明确清空」，而「没改地址就点保存」是最常见的操作 —— 两者混在一个字段里，
 * 用户会在毫无提示的情况下把已配好的地址删掉。
 */
async function saveIntegrityNotify() {
  const on = document.getElementById('integrity-notify-on');
  const email = document.getElementById('integrity-notify-email');
  const hookOn = document.getElementById('integrity-notify-webhook-on');
  const hookUrl = document.getElementById('integrity-notify-webhook-url');
  const btn = document.getElementById('btn-integrity-notify-save');
  const stateEl = document.getElementById('integrity-notify-state');
  if (!on || !email) return;
  const enabled = Boolean(on.checked);
  const value = email.value.trim();
  if (enabled && !value) {
    toast('已勾选「发送邮件通知」，请填写接收通知的邮箱地址', { type: 'error' });
    email.focus();
    return;
  }
  const payload = { enabled, email: value };
  if (hookOn) {
    payload.webhookEnabled = Boolean(hookOn.checked);
    const hookValue = hookUrl ? hookUrl.value.trim() : '';
    const hasSaved = Boolean(integrityState && integrityState.notify
      && integrityState.notify.webhook && integrityState.notify.webhook.hasUrl);
    if (payload.webhookEnabled && !hookValue && !hasSaved) {
      toast('已勾选「推送到群机器人」，请填写 Webhook 地址', { type: 'error' });
      if (hookUrl) hookUrl.focus();
      return;
    }
    if (hookValue) payload.webhookUrl = hookValue;
  }
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const r = await API.integrityNotifySave(payload);
    if (integrityState) integrityState.notify = r.notify;
    renderIntegrityNotify(r.notify);
    if (r.warning) toast(r.warning, { type: 'warn' });
    else toast('通知设置已保存', { type: 'success' });
  } catch (e) {
    if (stateEl) stateEl.textContent = '保存失败：' + (e.message || '未知错误');
    toast('保存失败：' + (e.message || '未知错误'), { type: 'error' });
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '保存通知设置'; }
  }
}

/**
 * 发一条 Webhook 测试（R113）。
 *
 * 这是唯一能在浏览器里验证「地址到底通不通」的入口 —— 真实告警的失败全发生在
 * 服务端出站请求里（DNS / TLS / 对端 200 却 errcode≠0），页面上一片安静。
 *
 * 输入框里刚改、还没保存的地址会**随请求带上**（与 `POST /smtp/test` 同款语义）：
 * 先验证、再保存，免得把错的写进配置。
 */
async function testIntegrityWebhook() {
  const hookUrl = document.getElementById('integrity-notify-webhook-url');
  const btn = document.getElementById('btn-integrity-notify-test');
  const stateEl = document.getElementById('integrity-notify-webhook-state');
  const typed = hookUrl ? hookUrl.value.trim() : '';
  const hasSaved = Boolean(integrityState && integrityState.notify
    && integrityState.notify.webhook && integrityState.notify.webhook.hasUrl);
  if (!typed && !hasSaved) {
    toast('请先填写 Webhook 地址', { type: 'error' });
    if (hookUrl) hookUrl.focus();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
  try {
    const r = await API.integrityNotifyTest(typed ? { url: typed } : {});
    const target = (r && r.target) || '';
    if (stateEl) stateEl.textContent = `测试推送成功${target ? '：' + target : ''}`;
    toast(`测试消息已推送${target ? '至 ' + target : ''}，请到群里确认`, { type: 'success' });
  } catch (e) {
    const msg = e.message || '未知错误';
    if (stateEl) stateEl.textContent = '测试推送失败：' + msg;
    toast('测试推送失败：' + msg, { type: 'error' });
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '发送测试（Webhook）'; }
  }
}

/** 结论 → 中文（`error` / `unknown` 属于"没查清"，不能与"确实坏了"混在一起显示） */
const INTEGRITY_VERDICT = {
  missing: '已丢失', size: '长度不符', modified: '被改写',
  unknown: '无法判定', error: '无法确认',
  // R101（F-08）：同名桶歧义 —— 不是"这个对象有问题"，而是"这一桶没法判"
  ambiguous: '桶名歧义',
};

/** 整轮被跳过的原因 → 一句话（**锁定与损坏必须分开说**，处置完全不同） */
const INTEGRITY_SKIP = {
  locked: '进程处于锁定态：巡检不去读读不了的加密文件，解锁后自动恢复',
  'meta-corrupt': '本地加密元数据已损坏：巡检暂停，避免在坏数据上得出结论',
  'meta-unreadable': '本地加密元数据无法读取：本轮跳过',
};

/** 毫秒 → 「6 小时」这样的粗粒度文案（巡检周期不是秒级参数，没必要精确到秒） */
function fmtInterval(ms) {
  const n = Number(ms) || 0;
  if (n >= 3600000) return `${Math.round(n / 3600000)} 小时`;
  if (n >= 60000) return `${Math.round(n / 60000)} 分钟`;
  return `${Math.round(n / 1000)} 秒`;
}

/**
 * 渲染巡检卡片。
 *
 * 三块信息刻意分开，因为它们的可信度不一样：
 *  ① **运行状态**（开没开 / 周期 / 每轮上限）—— 来自配置，恒可信；
 *  ② **最近一次**（时间 / 耗时 / 是否被跳过）—— "有没有真的在跑"的证据，
 *     没有它，一张写着"巡检中"的卡片可以永远停在昨天；
 *  ③ **明细**—— 只列异常，正常的不列（否则 200 条"正常"会把 2 条异常淹掉）。
 */
function renderIntegrity(st) {
  if (!st) return;
  const badge = document.getElementById('integrity-badge');
  const stateEl = document.getElementById('integrity-state-line');
  const lastEl = document.getElementById('integrity-last-line');
  const statEl = document.getElementById('integrity-stat-line');
  const box = document.getElementById('integrity-findings');
  const bad = Number(st.bad) || 0;

  if (badge) {
    badge.textContent = !st.enabled ? '已关闭' : (st.locked ? '锁定态' : (bad > 0 ? `${bad} 项异常` : '正常'));
  }
  if (stateEl) {
    stateEl.innerHTML = !st.enabled
      ? '后台巡检已<b>关闭</b>（环境变量 <code>INTEGRITY_SWEEP_MS=0</code>）。可以手动点「立即巡检」，结果同样记录在操作日志里。'
      : `已启用：每 <b>${escapeHtml(fmtInterval(st.intervalMs))}</b> 一轮，每轮每桶最多 <b>${escapeHtml(String(st.batch))}</b> 个对象`
        + `（共 <b>${escapeHtml(String(st.buckets || 0))}</b> 个桶有加密对象）。`;
  }
  if (lastEl) {
    if (!st.lastRunAt) {
      lastEl.textContent = '尚未运行（部署后的首轮会在约 1 分钟后开始）';
    } else {
      const skip = st.skippedReason ? (INTEGRITY_SKIP[st.skippedReason] || `本轮跳过（${st.skippedReason}）`) : '';
      lastEl.innerHTML = `${escapeHtml(fmtTime(st.lastRunAt))}｜耗时 ${escapeHtml(String(Math.max(0, Math.round((Number(st.durationMs) || 0) / 100)) / 10))} 秒`
        + (skip ? `<br><span style="color:var(--warn-fg, #92400e)">${escapeHtml(skip)}</span>` : '');
    }
  }
  if (statEl && !st.skippedReason) {
    statEl.textContent = st.lastRunAt
      ? `扫描 ${Number(st.scanned) || 0} 个｜正常 ${Number(st.ok) || 0} 个｜异常 ${bad} 个｜跳过 ${Number(st.skipped) || 0} 个`
      : '—';
  }
  if (box) {
    const list = Array.isArray(st.findings) ? st.findings : [];
    if (!list.length) {
      box.innerHTML = '';
    } else {
      box.innerHTML = list.map((f) => {
        const verdict = INTEGRITY_VERDICT[f.verdict] || f.verdict || '异常';
        const cls = (f.verdict === 'missing' || f.verdict === 'size' || f.verdict === 'modified') ? 'bad' : 'warn';
        return `<div class="integrity-find ${cls}">
          <span class="if-verdict">${escapeHtml(verdict)}</span>
          <span class="if-body"><span class="if-where">${escapeHtml(f.bucket || '')} / </span><code>${escapeHtml(f.key || '')}</code><br>${escapeHtml(f.detail || '')}</span>
        </div>`;
      }).join('');
    }
  }
  // R103：通知是**独立**的一块 —— 投递失败不代表云端有问题，两者不能混着显示
  renderIntegrityNotify(st.notify);
}

/** 单个桶的进度条（分母 = 该密钥的上限；无限制时用「已用总量」以便表达相对大小） */function lbBucketHTML(b, credQuota, credUnlimited, credUsed) {
  const denom = credUnlimited ? credUsed : credQuota;
  const pct = denom > 0 ? Math.min(100, (b.sizeBytes / denom) * 100) : 0;
  const overBucket = b.quotaBytes > 0 && b.sizeBytes > b.quotaBytes;
  const meta = [];
  if (b.region) meta.push(escapeHtml(b.region));
  if (b.estimated) meta.push('估算');
  if (!b.available) meta.push('容量不可用');
  return `<div class="lb-bkt"${b.error ? ` title="${escapeHtml(b.error)}"` : ''}>
    <div class="lb-bkt-name"><code>${escapeHtml(b.bucket)}</code>${meta.length ? ' <span class="lb-sub">（' + meta.join(' · ') + '）</span>' : ''}</div>
    <div class="lb-bkt-bar"><div class="lb-bar${overBucket ? ' over' : ''}"><i style="width:${pct.toFixed(1)}%"></i></div></div>
    <div class="lb-bkt-num">${fmtSize(b.sizeBytes)}${b.quotaBytes > 0 ? ' / ' + fmtSize(b.quotaBytes) : ''}</div>
  </div>`;
}

function lbItemHTML(c) {
  const used = c.usedBytes || 0;
  const quota = c.quotaBytes || 0;
  const unlimited = !!c.unlimited || quota <= 0;
  const pct = unlimited ? 0 : Math.min(100, (used / quota) * 100);
  const barCls = unlimited ? '' : (c.exceeded ? ' over' : (pct >= 80 ? ' warn' : ''));
  const open = lbOpen.has(c.id);
  const name = escapeHtml(c.remark || c.secretIdMasked || '（未命名密钥）');
  const flags = [];
  if (c.providerName) flags.push(escapeHtml(c.providerName));
  if (!c.enabled) flags.push('已停用');
  if (!c.visibleToUsers) flags.push('对普通用户不可见');
  flags.push(`${c.bucketCount} 个存储桶`);
  const usageText = unlimited
    ? `无限制 · 已用 ${fmtSize(used)}`
    : `已用 ${fmtSize(used)} / ${fmtSize(quota)}${c.exceeded ? ' · 已超额' : ''}`;
  return `<div class="lb-item${c.exceeded ? ' over' : ''}${open ? ' open' : ''}" data-id="${escapeHtml(c.id)}">
    <div class="lb-head">
      <span class="lb-caret">▶</span>
      <div class="lb-title">
        <div class="lb-key">${name}</div>
        <div class="lb-sub">${escapeHtml(c.secretIdMasked || '')} · ${flags.join(' · ')}</div>
      </div>
      <div class="lb-usage">
        <div class="lb-num${c.exceeded ? ' over' : ''}">${usageText}</div>
        <div class="lb-bar${barCls}"><i style="width:${pct.toFixed(1)}%"></i></div>
      </div>
      <label class="lb-quota">上限<input type="number" min="0" step="1" value="${bytesToGb(quota)}" data-quota="${quota}" title="单位 GB；填 0 表示无限制">GB</label>
    </div>
    <div class="lb-body">
      ${(c.buckets && c.buckets.length)
        ? c.buckets.map((b) => lbBucketHTML(b, quota, unlimited, used)).join('')
        : '<div class="lb-empty">该密钥下暂无存储桶。</div>'}
    </div>
  </div>`;
}

function renderLoadBalance() {
  const list = document.getElementById('lb-list');
  const summary = document.getElementById('lb-summary');
  if (!list) return;
  const creds = (lbUsage && lbUsage.credentials) || [];
  if (summary) {
    const limited = creds.filter((c) => !c.unlimited).length;
    const over = creds.filter((c) => c.exceeded).length;
    summary.textContent = creds.length
      ? `（${creds.length} 个密钥${limited ? ` · ${limited} 个已设上限` : ''}${over ? ` · ${over} 个已超额` : ''}）`
      : '';
  }
  if (!creds.length) {
    list.innerHTML = '<div class="lb-empty">暂无 API Key。请先在「访问密钥」中添加密钥与存储桶。</div>';
    return;
  }
  list.innerHTML = creds.map(lbItemHTML).join('');

  list.querySelectorAll('.lb-item').forEach((item) => {
    const id = item.getAttribute('data-id');
    const head = item.querySelector('.lb-head');
    const input = item.querySelector('.lb-quota input');
    const quotaBox = item.querySelector('.lb-quota');
    if (head) {
      head.onclick = () => {
        const willOpen = !item.classList.contains('open');
        item.classList.toggle('open', willOpen);
        if (willOpen) lbOpen.add(id); else lbOpen.delete(id);
      };
    }
    if (quotaBox) quotaBox.onclick = (ev) => ev.stopPropagation(); // 点配额区不触发折叠
    if (input) {
      input.onclick = (ev) => ev.stopPropagation();
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); } });
      input.addEventListener('blur', () => saveQuota(id, input));
    }
  });
}

/**
 * 保存某密钥的空间上限。
 *
 * 输入单位是 **GB**（人类可读），服务端只认字节 —— 换算与回填都在这里做。
 * 「无变化」必须**早退**：blur 在用户只是点进点出时也会触发，若每次都发 PUT，
 * 会平白产生一串写配置 + 记录日志的噪声操作。
 */
async function saveQuota(id, input) {
  const gb = Number(input.value);
  const prev = Number(input.getAttribute('data-quota')) || 0;
  if (!Number.isFinite(gb) || gb < 0) {
    toast('上限必须为非负数（填 0 表示无限制）', { type: 'error', duration: 5000 });
    input.value = bytesToGb(prev);
    return;
  }
  const bytes = Math.floor(gb * GB);
  // GB 往返换算的精度损耗不应触发写入（例：1500000000B ⇄ 1.397GB）
  if (bytesToGb(bytes) === bytesToGb(prev)) { input.value = bytesToGb(prev); return; }
  try {
    await API.setCredentialQuota(id, bytes);
    toast(bytes > 0 ? `已设置空间上限：${fmtSize(bytes)}` : '已设为「无限制」', { type: 'success' });
    loadLoadBalance();
  } catch (e) {
    toast('保存失败：' + e.message, { type: 'error', duration: 6000 });
    input.value = bytesToGb(prev);
  }
}
