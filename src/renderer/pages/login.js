/**
 * 登录
 *
 * 由 app.js 拆出。跨模块调用一律走 `ctx.call('模块名', '函数名', ...)`，
 * 模块之间不互相 import——否则页面之间会形成循环依赖。
 */

import {
  $,
  $$,
  el,
  icon,
  timeAgo,
  formatSize,
  openOverlay,
  closeOverlay,
  closeTopOverlay,
  hasOverlay,
  openMenu,
  closeMenus,
  menuIsOpen,
  toast,
  askConfirm,
  bindConfirm,
  setFieldInvalid,
  bindFieldRevalidate,
  createImeGuard,
  initTooltips
} from '../ui.js';
import { api, describeError } from '../api.js';
import { state, ctx, probe } from '../core/context.js';
import { humanError } from '../core/errors.js';
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';

/** 登录弹窗的三种表单态：idle（可填写）| submitting（登录中）| challenge（等待验证） */
let loginPhase = 'idle';

let authChangedOff = null;

/** 协议未勾或字段为空时主按钮禁用 */
function refreshLoginReady() {
  if (loginPhase !== 'idle') return;
  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const agree = $('#mlAgree');
  const submit = $('#btnDoLogin');
  if (!account || !password || !agree || !submit) return;

  const ready = account.value.trim() !== '' && password.value !== '' && agree.checked;
  submit.toggleAttribute('aria-disabled', !ready);
}

function clearPassword() {
  const password = $('#mlPassword');
  if (password) password.value = '';
  refreshLoginReady();
}

/** 切换表单态：可填写 / 登录中 / 等待安全验证 */
function setLoginPhase(phase) {
  loginPhase = phase;

  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const submit = $('#btnDoLogin');
  const hint = $('#mlChallengeHint');

  // 等待验证时整块表单收起来，只留一句提示与「取消验证」，
  // 避免用户误以为还能改账号密码
  const fields = [$('#mlAccountField'), $('#mlPasswordField'), $('#mlSwitchGroup'), $('#mlAgreeRow')];
  fields.forEach((node) => {
    if (node) node.classList.toggle('hidden', phase === 'challenge');
  });

  if (account) account.disabled = phase !== 'idle';
  if (password) password.disabled = phase !== 'idle';

  if (hint) hint.classList.toggle('hidden', phase !== 'challenge');

  if (phase === 'submitting') {
    submit.textContent = '登录中…';
    submit.setAttribute('aria-disabled', 'true');
  } else if (phase === 'challenge') {
    submit.textContent = '取消验证';
    submit.removeAttribute('aria-disabled');
  } else {
    submit.textContent = '登录';
    refreshLoginReady();
  }
}

async function submitLogin() {
  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const agree = $('#mlAgree');
  const keepLogin = $('#mlKeep');
  const submit = $('#btnDoLogin');

  // 等待验证态下，这个按钮的语义是「取消验证」
  if (loginPhase === 'challenge') {
    submit.setAttribute('aria-disabled', 'true');
    try {
      await window.mcdev.auth.cancelChallenge();
    } catch (error) {
      toast(humanError(error), 'error');
      submit.removeAttribute('aria-disabled');
    }
    return;
  }

  // 登录进行中禁止重复提交
  if (loginPhase !== 'idle') return;

  setFieldInvalid(account.closest('.field'), false);
  setFieldInvalid(password.closest('.field'), false);

  if (!account.value.trim()) {
    setFieldInvalid(account.closest('.field'), true);
    return;
  }
  if (!password.value) {
    setFieldInvalid(password.closest('.field'), true);
    return;
  }
  if (!agree.checked) {
    toast('请先阅读并同意用户协议与隐私政策', 'error');
    return;
  }

  setLoginPhase('submitting');

  const email = account.value.trim();
  const secret = password.value;

  try {
    const payload = await window.mcdev.auth.login({
      email,
      password: secret,
      keepLogin: keepLogin ? keepLogin.checked : true
    });

    // 447：主进程已打开内嵌验证窗口，表单切等待态，结果经 auth.changed 推送
    if (payload && payload.state === 'challenge') {
      setLoginPhase('challenge');
      return;
    }

    if (payload && payload.state === 'signed') {
      applyAuthState(payload);
      setLoginPhase('idle');
      clearPassword();
      agree.checked = false;
      closeOverlay('modal-login');
      toast('登录成功', 'success');
      return;
    }

    // 其余状态按「未登录」收尾
    setLoginPhase('idle');
    clearPassword();
    toast('登录未完成，请确认账号后重试', 'error');
  } catch (error) {
    setLoginPhase('idle');
    // 失败一律清空密码框；错误文案里不得出现密码或 token
    clearPassword();
    toast(humanError(error), 'error');
  }
}

/** 启动时初始化登录态，并订阅后续推送 */
async function initAuthState() {
  const authApi = window.mcdev?.auth;
  if (!authApi) return;

  if (typeof authApi.onChanged === 'function') {
    authChangedOff = authApi.onChanged((payload) => {
      // 截图覆盖生效时，真实登录态不再回写：否则本机已登录的账号信息
      // 会把覆盖数据冲掉，公开截图里就会露出真名。
      if (probe.shotStubData) return;
      applyAuthState(payload);
    });
  }

  try {
    if (!probe.shotStubData) applyAuthState(await authApi.status());
  } catch (error) {
    console.warn('[app] 读取登录态失败：', error && error.message);
  }
}

function initLoginModal() {
  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const agree = $('#mlAgree');
  const submit = $('#btnDoLogin');

  [account, password, agree].forEach((node) => {
    node.addEventListener('input', refreshLoginReady);
    node.addEventListener('change', refreshLoginReady);
  });

  // IME 守卫：中文选词确认伴生的 Enter 不能把表单提交出去
  const ime = createImeGuard();
  ime.attach(password);
  ime.attach(account);

  submit.addEventListener('click', () => {
    if (ime.isComposing()) return;
    submitLogin();
  });

  [account, password].forEach((node) => {
    node.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      if (ime.isComposing()) return;
      event.preventDefault();
      submitLogin();
    });
  });

  $('#btnLoginHelp').addEventListener('click', () => {
    window.mcdev?.shell.openExternal('https://mcdev.webapp.163.com/');
  });

  // 协议链接：用系统浏览器打开，不触发勾选、不关闭弹窗
  const AGREEMENT_LINKS = {
    linkPrivacy: 'https://mc.163.com/yszc.html',
    linkTerms:
      'https://mcdev.webapp.163.com/static/%E7%94%A8%E6%88%B7%E5%8D%8F%E8%AE%AE.html'
  };

  Object.entries(AGREEMENT_LINKS).forEach(([id, url]) => {
    const link = $(`#${id}`);
    if (!link) return;
    link.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      window.mcdev?.shell.openExternal(url);
    });
  });

  $('#btnLogin').addEventListener('click', () => {
    if (state.auth.state === 'signed' || state.auth.state === 'expired') {
      // 切换账号：先退出再用新账号登录，避免两个会话叠在一起
      logout().then(() => openOverlay('modal-login'));
      return;
    }
    openOverlay('modal-login');
  });

  $('#sideUser').addEventListener('click', (event) => {
    if (state.auth.state === 'signed') {
      const menu = $('#userMenu');
      const rect = event.currentTarget.getBoundingClientRect();
      openMenu(menu, rect.left, rect.bottom + 4);
    } else {
      openOverlay('modal-login');
    }
  });

  $('#userMenu').addEventListener('click', (event) => {
    const item = event.target.closest('[data-user-act]');
    if (!item) return;
    closeMenus();
    if (item.dataset.userAct === 'logout') {
      logout();
      return;
    }
    // 切换账号 = 退出当前会话后重新登录
    logout().then(() => openOverlay('modal-login'));
  });
}

/**
 * 把主进程返回的登录态落到界面。
 * 触发点：启动 auth.status、auth.changed 推送、登录成功后的本地兜底。
 */
function applyAuthState(payload) {
  if (!payload || typeof payload !== 'object') return;

  // 截图覆盖生效时，真实登录态一律不落到界面上：本机已登录的话，
  // 账号昵称与「登录成功」提示都会混进公开截图。
  if (probe.shotStubData) return;

  const before = state.auth.state;

  state.auth = {
    state: payload.state || 'anonymous',
    user: payload.user || null
  };

  syncAccount();
  ctx.call('home', 'renderHome');
  ctx.call('download', 'renderDownloadNotice');
  ctx.call('download', 'renderDownloadAction');

  // 下载清单依赖登录态
  if (state.auth.state === 'signed') {
    if (before !== 'signed' || state.download.catalogState === 'idle') {
      ctx.call('downloadOrb', 'loadDownloadCatalog');
    }
    // 开发者数据同样只在进入 signed 时拉一次，切页或重渲染不会重复请求
    if (before !== 'signed' && state.devstats.state !== 'ok') {
      ctx.call('home', 'loadDevStats');
    }
  } else {
    state.download.packages = [];
    state.download.stableVersion = null;
    state.download.version = '';
    state.download.catalogState = 'idle';
    state.download.catalogError = '';
    ctx.call('download', 'renderDownloadVersions');

    // 离开 signed：数据不再有效，清空以免把上一个账号的数字留在界面上
    if (state.devstats.state !== 'idle' || state.devstats.overview) {
      state.devstats = {
        state: 'idle',
        message: '',
        fetchedAt: 0,
        overview: null,
        loading: false
      };
      ctx.call('home', 'renderDevStats');
    }
  }

  // 登录弹窗：按状态收敛表单
  const modal = $('#modal-login');
  const modalOpen = modal && !modal.hidden;

  if (state.auth.state === 'signed') {
    setLoginPhase('idle');
    clearPassword();
    const agree = $('#mlAgree');
    if (agree) agree.checked = false;
    if (modalOpen) closeOverlay(modal);
    if (before !== 'signed' && !modalOpen) toast('登录成功', 'success');
  } else if (state.auth.state === 'challenge') {
    setLoginPhase('challenge');
  } else {
    // anonymous / expired 都回到可填写态；过期只换措辞，不清账号
    if (loginPhase !== 'submitting') setLoginPhase('idle');
    if (before === 'signed' && state.auth.state !== 'signed') toast('已退出登录');
    if (before !== 'expired' && state.auth.state === 'expired') {
      toast('登录已过期，请重新登录', 'error');
    }
  }
}

function syncAccount() {
  const authState = state.auth.state;
  const user = state.auth.user;
  const signed = authState === 'signed';
  // expired 仍保留账号记录（昵称/ID），只是凭据失效，不该当成本地没登录过
  const hasAccount = Boolean(user && (signed || authState === 'expired'));

  const name = hasAccount ? user.nickname || user.email || '开发者账号' : '未登录';

  let stateText = '登录后可下载游戏';
  if (authState === 'expired') stateText = '登录已过期';
  else if (authState === 'challenge') stateText = '等待安全验证';
  else if (signed) stateText = '开发者账号';

  let subText = '登录后可下载游戏版本';
  if (authState === 'expired') subText = '登录已过期，请重新登录';
  else if (authState === 'challenge') subText = '请在弹出窗口中完成安全验证';
  else if (signed) subText = user && user.id ? `开发者 ID ${user.id}` : '开发者账号';

  const initial = hasAccount ? (user.nickname || user.email || '开').slice(0, 1) : '未';

  $('#sideUserName').textContent = name;
  $('#sideUserState').textContent = stateText;
  $('#sideUserDot').className = `dot ${signed ? 'ok' : authState === 'expired' ? 'warn' : ''}`;
  renderAvatar($('#sideAvatar'), hasAccount ? user.avatarUrl : '', initial);

  $('#accountName').textContent = name;
  $('#accountSub').textContent = subText;
  renderAvatar($('#accountAvatar'), hasAccount ? user.avatarUrl : '', initial);
  $('#btnLogin').textContent = signed ? '切换' : authState === 'expired' ? '重新登录' : '登录';

  // 清除凭据：本来就没登录过时没必要可点
  const clear = $('#btnClearAuth');
  if (clear) clear.toggleAttribute('aria-disabled', !hasAccount);
}

/**
 * 渲染头像：有真实头像就显示图片，否则回退为首字母。
 *
 * 为什么不用 innerHTML 拼 `<img src>`：
 *   头像 URL 来自远端接口，属于外部输入。直接拼 HTML 等于把远端字符串
 *   交给浏览器解析，这里改为 createElement + 属性赋值，URL 只当属性值，
 *   不会被当成标记解析。
 *
 * 图片加载失败（403、超时、链接过期）也要能回退：
 *   头像服务不可用时不留一个破图，退回首字母即可，不影响其它信息展示。
 *
 * @param {HTMLElement|null} node 头像容器
 * @param {string} url 头像地址，空串表示用首字母
 * @param {string} initial 首字母兜底
 */
function renderAvatar(node, url, initial) {
  if (!node) return;

  const showInitial = () => {
    node.textContent = initial;
  };

  if (!url) {
    showInitial();
    return;
  }

  const image = document.createElement('img');
  image.alt = '';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => {
    // 加载失败：退回首字母，且只退一次，避免反复重试
    image.removeEventListener('error', showInitial);
    showInitial();
  });
  image.src = url;
  node.replaceChildren(image);
}

/** 退出登录：真正走主进程清凭据 */
async function logout() {
  try {
    await window.mcdev.auth.logout();
    // 主进程会推送 auth.changed，这里不重复改状态
  } catch (error) {
    toast(humanError(error), 'error');
  }
}

export { initLoginModal };
export { initAuthState };
export { syncAccount };
export { applyAuthState };
export { setLoginPhase };
export { logout };
