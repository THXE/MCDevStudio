'use strict';

/**
 * 登录链路端到端探针（在真实 Electron 里跑）。
 *
 * 用真实 URS 端点验证到「服务端接受我们的协议层」这一步为止：
 * 不提供真实账号，所以期望的结果是收到**业务错误**（账号不存在 / 密码错误 /
 * 风控），而不是协议错误（解密失败、参数缺失、签名不对）。
 *
 * 这能证明：SM4 信封、三字段、RSA 密码密文、cookie 管理都被服务端接受了。
 *
 * 用法：
 *   node node_modules\electron\cli.js . --eval=auth --eval-file=probe-login-e2e.js
 */

(async () => {
  const result = { steps: [] };

  const step = (name, detail) => {
    result.steps.push({ name, detail });
  };

  // 直接调主进程暴露的登录通道。用一个几乎不可能存在的账号，
  // 让服务端在「业务层」拒绝我们，而不是卡在协议层。
  const email = `mcdevstudio-probe-${Date.now()}@163.com`;
  const password = 'Probe-not-a-real-password-9f3a';

  try {
    const outcome = await window.mcdev.auth.login({
      email,
      password,
      keepLogin: false
    });
    step('login 返回', outcome);

    // 期望：失败。成功的可能只有一种——账号碰巧存在（不可能）。
    if (outcome && outcome.state === 'signed') {
      step('异常', '探针账号居然登录成功了，必须立即调查');
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    step('login 抛错（预期）', message);

    // 判定协议层是否被接受：
    // 出现「解密/参数/签名/格式」类错误说明协议实现有问题；
    // 出现「账号/密码/次数/风控」类业务错误说明协议层已通过。
    const protocolBroken = /解密|encParams|参数缺失|签名|格式错误|不是 ?JSON|响应无效/;
    const businessRejected = /账号|密码|次数|风控|验证|不存在|错误|失效|失败/;

    result.verdict = {
      protocolAccepted: businessRejected.test(message) && !protocolBroken.test(message),
      looksLikeProtocolBug: protocolBroken.test(message),
      businessRejected: businessRejected.test(message),
      message
    };
  }

  // 顺带确认：登录失败后不应残留登录态
  result.authAfterFailure = await window.mcdev.auth.status();

  return result;
})();
