'use strict';

/**
 * 真实登录端到端验证（在完整 Electron 应用里，走 IPC 通道）。
 *
 * 验证目标：
 *   1. 登录请求能正确走到 447 风控（而不是之前的 806 假失败）
 *   2. 447 出现时界面切到「等待安全验证」，并弹出验证窗口
 *   3. 取消验证后回落到可重试状态，不残留登录态
 *
 * 密码从环境变量读。
 * 用法：$env:MCDEV_PROBE_PWD='...'; node node_modules\electron\cli.js . --eval=auth --eval-file=probe-real-login.js
 */

(async () => {
  const result = { steps: [] };
  const step = (name, detail) => result.steps.push({ name, detail });

  // 渲染进程没有 process，凭据由主进程经环境变量在启动时注入到 window
  const email = window.MCDEV_PROBE_EMAIL || '';
  const password = window.MCDEV_PROBE_PWD || '';

  if (!password) {
    return { error: '未注入测试凭据（需要主进程设置 window.MCDEV_PROBE_PWD）' };
  }

  // 等界面就绪
  await new Promise((resolve) => setTimeout(resolve, 2000));

  // 订阅登录态推送
  const pushes = [];
  const off = window.mcdev.auth.onChanged((payload) => pushes.push(payload));

  const startedAt = Date.now();
  let firstResult = null;
  let loginError = null;

  try {
    firstResult = await window.mcdev.auth.login({ email, password, keepLogin: false });
  } catch (error) {
    loginError = String(error && error.message ? error.message : error);
  }

  step('auth.login 返回', {
    elapsedMs: Date.now() - startedAt,
    result: firstResult,
    error: loginError
  });

  // 若进入挑战，界面应切到等待态
  if (firstResult && firstResult.state === 'challenge') {
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const hint = document.querySelector('#mlChallengeHint');
    result.ui = {
      challengeHintVisible: Boolean(hint && !hint.classList.contains('hidden')),
      hintText: hint ? hint.textContent.trim() : null,
      submitText: document.querySelector('#btnDoLogin')
        ? document.querySelector('#btnDoLogin').textContent.trim()
        : null,
      // 表单应被收起
      accountHidden: (() => {
        const field = document.querySelector('#mlAccountField');
        return Boolean(field && field.classList.contains('hidden'));
      })()
    };

    // 取消验证，验证能正确回落
    try {
      await window.mcdev.auth.cancelChallenge();
      await new Promise((resolve) => setTimeout(resolve, 800));
      result.cancel = {
        statusAfter: await window.mcdev.auth.status(),
        submitText: document.querySelector('#btnDoLogin')
          ? document.querySelector('#btnDoLogin').textContent.trim()
          : null
      };
    } catch (error) {
      result.cancel = { error: error.message };
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 500));
  off();

  result.pushes = pushes;
  result.finalStatus = await window.mcdev.auth.status();

  // 判读：是否还在 806（坏）还是进入了 447（好）
  result.verdict = {
    reachedChallenge: Boolean(firstResult && firstResult.state === 'challenge'),
    stillGetting806: /806/.test(loginError || ''),
    error: loginError,
    note: '进入 challenge 说明 VDF 已通过、进入风控；806 说明 VDF 仍被拒'
  };

  return result;
})();
