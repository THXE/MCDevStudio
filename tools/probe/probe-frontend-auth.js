'use strict';

/**
 * 前端登录/下载界面接线探针（真实 Electron）。
 *
 * 验证界面不再依赖示例数据，而是真的走 IPC：
 *   1. 启动时登录态来自 auth:status（未登录 → 侧边栏显示未登录）
 *   2. 下载弹窗在未登录时禁用「开始下载」并显示需要登录的提示
 *   3. 登录弹窗提交空账号/空密码会被前端拦下
 *   4. 登录失败的错误能被界面捕获并提示（用不存在的账号打真实端点）
 *   5. data.js 里不再有假的清单/登录态常量
 *
 * 用法：node node_modules\electron\cli.js . --eval=auth --eval-file=probe-frontend-auth.js
 */

(async () => {
  const result = {};

  const text = (selector) => {
    const node = document.querySelector(selector);
    return node ? node.textContent.trim() : null;
  };
  const disabled = (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    return node.hasAttribute('aria-disabled') || node.disabled === true;
  };

  // 等界面完成首屏数据加载
  await new Promise((resolve) => setTimeout(resolve, 2500));

  // ── 1. 未登录时的侧边栏与设置页 ──
  result.sidebar = {
    userName: text('#sideUserName'),
    userState: text('#sideUserState'),
    loginBtn: text('#btnLogin')
  };
  result.settings = {
    accountName: text('#accountName'),
    accountSub: text('#accountSub')
  };

  // ── 2. 下载弹窗在未登录态的表现 ──
  window.MC_TEST('modal-download');
  await new Promise((resolve) => setTimeout(resolve, 600));

  const versionSelect = document.querySelector('#mdVersion');
  result.downloadModal = {
    noticeVisible: !document
      .querySelector('#mdNotice')
      ?.classList.contains('hidden'),
    startDisabled: disabled('#btnStartDownload'),
    optionsCount: versionSelect ? versionSelect.options.length : 0,
    firstOptionText: versionSelect && versionSelect.options[0]
      ? versionSelect.options[0].textContent.trim()
      : null
  };

  // ── 3. 登录弹窗：空提交被前端拦下 ──
  window.MC_TEST('modal-login');
  await new Promise((resolve) => setTimeout(resolve, 400));

  const loginBtn = document.querySelector('#btnDoLogin');
  result.loginModal = {
    submitDisabledWhenEmpty:
      loginBtn?.hasAttribute('aria-disabled') === true,
    // 手填验证码字段应已移除（真实 447 走内嵌窗口）
    hasCaptchaField: Boolean(document.querySelector('#mlCaptcha')),
    hasPasswordField: Boolean(document.querySelector('#mlPassword'))
  };

  // ── 4. 真实失败登录：界面必须能提示错误 ──
  const emailInput = document.querySelector('#mlAccount');
  const passwordInput = document.querySelector('#mlPassword');
  const agree = document.querySelector('#mlAgree');

  if (emailInput && passwordInput && agree) {
    emailInput.value = `mcdev-fe-probe-${Date.now()}@163.com`;
    passwordInput.value = 'Not-A-Real-Password-7c1e';
    agree.checked = true;
    emailInput.dispatchEvent(new Event('input', { bubbles: true }));
    passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
    agree.dispatchEvent(new Event('change', { bubbles: true }));

    await new Promise((resolve) => setTimeout(resolve, 200));

    const submit = document.querySelector('#btnDoLogin');
    submit.click();

    // toast 的生命周期只有 2600ms（ui.js 的 TOAST_TTL），
    // 所以不能等网络彻底结束再查，必须轮询捕捉它出现的那一刻。
    const deadline = Date.now() + 30000;
    let captured = null;
    while (Date.now() < deadline) {
      const nodes = document.querySelectorAll('#toasts .toast');
      if (nodes.length > 0) {
        captured = nodes[nodes.length - 1].textContent.trim();
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    // 再等一会儿确认提交按钮已恢复可用、密码已清空
    await new Promise((resolve) => setTimeout(resolve, 600));

    result.realLogin = {
      submitText: submit.textContent.trim(),
      submitRecovered: !submit.hasAttribute('aria-disabled'),
      passwordCleared: passwordInput.value === '',
      toastText: captured,
      stillOnLoginModal: Boolean(
        document.querySelector('#modal-login') &&
          !document.querySelector('#modal-login').hidden
      )
    };
  }

  // ── 5. data.js 已无示例数据 ──
  const data = await import('./data.js');
  result.dataModule = {
    downloadVersionsRemoved: !('DOWNLOAD_VERSIONS' in data),
    authPresetIsNeutral: 'AUTH' in data ? JSON.stringify(data.AUTH) : 'removed'
  };

  return result;
})();
