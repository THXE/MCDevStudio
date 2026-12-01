'use strict';

/**
 * 447 风控回环服务与验证窗口的自测。
 *
 * 必须用真实 Electron 运行（窗口需要 app ready）：
 *   MCDEV_CAPTCHA_STUB=1 node node_modules/electron/cli.js tools/test/test-captcha.js
 *
 * 覆盖：
 *   1. 回环服务能启动并返回验证页
 *   2. 正确 Host + 正确路径 GET 返回 200，页面含 captchaId、不含任何密码字段
 *   3. 错误 Host 被拒绝
 *   4. 带 query 的请求被拒绝
 *   5. POST 错误 Origin 被拒绝
 *   6. POST 正确 Origin + validate 能完成流程
 *   7. startCaptcha 在 STUB 模式下能拿到 validate
 *
 * 任一条失败 → process.exit(1)。
 */

const http = require('node:http');
const { app } = require('electron');

const { startCaptchaServer, startCaptcha } = require('../../src/main/auth/captcha');

// 验证窗口一关就"所有窗口都没了"，Electron 默认会立刻退出进程，
// 把后续断言全部打断。测试自身持有生命周期，这里显式接管该事件。
app.on('window-all-closed', () => {});

const CaptchaId = 'test-captcha-id-abc123';

let failures = 0;
let passes = 0;

function check(name, condition, detail) {
  if (condition) {
    passes += 1;
    console.log(`  ✓ ${name}`);
    return true;
  }
  failures += 1;
  console.error(`  ✗ ${name}${detail === undefined ? '' : `（实际：${detail}）`}`);
  return false;
}

/** 发一个原始 HTTP 请求，Header 可随意覆盖（用来伪造 Host/Origin） */
function request(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const requestHeaders = Object.assign({}, headers);
    let payload = null;
    if (body !== null) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      requestHeaders['Content-Length'] = payload.length;
    }

    const req = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: requestHeaders,
        timeout: 10000
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );

    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 测试 1、2：服务启动 + 正常页面 + 安全头 */
async function testPageBasics() {
  console.log('\n[1/7] 回环服务启动与验证页');
  const server = await startCaptchaServer({ captchaId: CaptchaId, timeoutMs: 30000 });

  try {
    check('返回回环地址 http://127.0.0.1:<port>/<token>/', /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}\/$/.test(server.url), server.url);
    check('token 为 64 位 hex（32 字节）', /^[0-9a-f]{64}$/.test(server.token), server.token);

    const response = await request(server.url);
    check('正确 Host + 正确路径 GET 返回 200', response.status === 200, response.status);
    check('页面包含 captchaId', response.body.includes(CaptchaId));
    check('页面不含密码字段', !/password|<input/i.test(response.body));
    check('页面不含 @ 邮箱样式内容', !/[\w.+-]+@[\w-]+\.[\w.]+/.test(response.body));

    check('Cache-Control: no-store', /no-store/.test(response.headers['cache-control'] || ''), response.headers['cache-control']);
    check('Referrer-Policy: no-referrer', response.headers['referrer-policy'] === 'no-referrer', response.headers['referrer-policy']);
    check('X-Frame-Options: DENY', response.headers['x-frame-options'] === 'DENY', response.headers['x-frame-options']);
    check('X-Content-Type-Options: nosniff', response.headers['x-content-type-options'] === 'nosniff', response.headers['x-content-type-options']);

    const csp = response.headers['content-security-policy'] || '';
    check("CSP 含 frame-ancestors 'none'", /frame-ancestors 'none'/.test(csp), csp);
    check("CSP 含 base-uri 'none'", /base-uri 'none'/.test(csp), csp);
    check("CSP 含 object-src 'none'", /object-src 'none'/.test(csp), csp);
    check("CSP 含 form-action 'none'", /form-action 'none'/.test(csp), csp);

    check('页面标注开发桩', /开发桩/.test(response.body));

    const missing = await request(new URL('/nonexistent/', server.url).toString());
    check('不存在的路径返回 404', missing.status === 404, missing.status);

    const wrongMethod = await request(server.url, { method: 'POST', headers: { Origin: new URL(server.url).origin } });
    check('页面路径 POST 返回 405', wrongMethod.status === 405, wrongMethod.status);
  } finally {
    await server.close();
  }
}

/** 测试 3：Host 校验 */
async function testWrongHost() {
  console.log('\n[2/7] 错误 Host 被拒绝');
  const server = await startCaptchaServer({ captchaId: CaptchaId, timeoutMs: 30000 });
  try {
    const response = await request(server.url, { headers: { Host: 'example.com' } });
    check('伪造 Host 返回 403', response.status === 403, response.status);

    const spoofPort = await request(server.url, { headers: { Host: '127.0.0.1:1' } });
    check('Host 端口不符返回 403', spoofPort.status === 403, spoofPort.status);
  } finally {
    await server.close();
  }
}

/** 测试 4：带 query 与 cross-site 被拒绝 */
async function testQueryAndCrossSite() {
  console.log('\n[3/7] 带 query 的请求被拒绝');
  const server = await startCaptchaServer({ captchaId: CaptchaId, timeoutMs: 30000 });
  try {
    const withQuery = await request(`${server.url}?a=1`);
    check('页面路径带 query 返回 403', withQuery.status === 403, withQuery.status);

    const verifyQuery = await request(`${server.url}verify?x=1`, {
      method: 'POST',
      headers: { Origin: new URL(server.url).origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ validate: 'abc' })
    });
    check('verify 路径带 query 返回 403', verifyQuery.status === 403, verifyQuery.status);

    const crossSite = await request(server.url, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    check('Sec-Fetch-Site: cross-site 返回 403', crossSite.status === 403, crossSite.status);
  } finally {
    await server.close();
  }
}

/** 测试 5：Origin 校验（POST） */
async function testWrongOrigin() {
  console.log('\n[4/7] POST 错误 Origin 被拒绝');
  const server = await startCaptchaServer({ captchaId: CaptchaId, timeoutMs: 30000 });
  try {
    const origin = new URL(server.url).origin;
    const verifyUrl = `${server.url}verify`;

    const noOrigin = await request(verifyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ validate: 'abc' })
    });
    check('缺少 Origin 返回 403', noOrigin.status === 403, noOrigin.status);

    const badOrigin = await request(verifyUrl, {
      method: 'POST',
      headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ validate: 'abc' })
    });
    check('伪造 Origin 返回 403', badOrigin.status === 403, badOrigin.status);

    const wrongContentType = await request(verifyUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ validate: 'abc' })
    });
    check('非 JSON Content-Type 返回 415', wrongContentType.status === 415, wrongContentType.status);

    const tooLongValidate = await request(verifyUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ validate: 'x'.repeat(4097) })
    });
    check('validate 超过 4096 字符返回 400', tooLongValidate.status === 400, tooLongValidate.status);

    const tooBigBody = await request(verifyUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ validate: 'x'.repeat(9000) })
    });
    check('body 超过 8192 字节被拒绝', tooBigBody.status === 413, tooBigBody.status);

    const malformed = await request(verifyUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: 'not-json'
    });
    check('非法 JSON 返回 400', malformed.status === 400, malformed.status);
  } finally {
    await server.close();
  }
}

/** 测试 6：正确 Origin + validate 完成流程 */
async function testVerifyFlow() {
  console.log('\n[5/7] POST 正确 Origin + validate 完成流程');
  const server = await startCaptchaServer({ captchaId: CaptchaId, timeoutMs: 30000 });
  try {
    const origin = new URL(server.url).origin;
    const validate = 'validate-token-from-test';

    const response = await request(`${server.url}verify`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ validate })
    });
    check('verify 返回 200', response.status === 200, response.status);
    check('响应体 {ok:true}', response.body === JSON.stringify({ ok: true }), response.body);

    const result = await server.waitForResult();
    check('waitForResult 拿到 validate', result.validate === validate, JSON.stringify(result));
  } finally {
    await server.close();
  }

  // 取消分支：页面发 cancelled
  const cancelServer = await startCaptchaServer({ captchaId: CaptchaId, timeoutMs: 30000 });
  try {
    const origin = new URL(cancelServer.url).origin;
    const response = await request(`${cancelServer.url}verify`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cancelled: true })
    });
    check('取消请求返回 200', response.status === 200, response.status);
    const result = await cancelServer.waitForResult();
    check('waitForResult 返回 cancelled', result.cancelled === true, JSON.stringify(result));
  } finally {
    await cancelServer.close();
  }

  // 关闭未出结果的服务：等待方应按取消收敛，不悬挂
  const idleServer = await startCaptchaServer({ captchaId: CaptchaId, timeoutMs: 30000 });
  const idleResult = idleServer.waitForResult();
  await idleServer.close();
  const idle = await idleResult;
  check('未验证就关闭服务时按取消收敛', idle.cancelled === true, JSON.stringify(idle));
}

/** 测试 7：startCaptcha 在 STUB 模式下拿到 validate */
async function testStubWindow() {
  console.log('\n[6/7] STUB 模式页面自动提交');
  // 单独再验一次页面里的桩脚本：服务端 stub 模式下页面自带假 validate 提交逻辑
  const server = await startCaptchaServer({ captchaId: CaptchaId, timeoutMs: 30000 });
  try {
    const page = await request(server.url);
    check('stub 页面含假 validate 生成逻辑', /stub-validate-/.test(page.body));
    check('stub 页面不加载官方脚本', !/load\.min\.js/.test(page.body));
  } finally {
    await server.close();
  }

  console.log('\n[7/7] startCaptcha 窗口流程（STUB）');
  const started = Date.now();
  const result = await startCaptcha({ captchaId: CaptchaId, timeoutMs: 20000 });
  const elapsed = Date.now() - started;

  check('返回 { validate }', typeof result.validate === 'string', JSON.stringify(result));
  check('validate 形如 stub-validate-<随机>', /^stub-validate-[a-z0-9]+$/.test(result.validate || ''), result.validate);
  check('未走到超时分支', elapsed < 15000, `${elapsed}ms`);
}

/** 真实模式页面：必须有官方 loader 与备用 CDN 降级，且不含开发桩 */
function testRealModePage() {
  console.log('\n[附] 真实模式页面与导航白名单');
  const { renderCaptchaPage } = require('../../src/main/auth/captcha');
  const {
    isAllowedMainFrameNavigation,
    isAllowedSubFrameNavigation
  } = require('../../src/main/auth/captcha-window');

  const page = renderCaptchaPage({
    captchaId: CaptchaId,
    verifyPath: '/deadbeef/verify',
    stub: false
  });
  check('真实模式加载 cstaticdun.126.net', page.includes('https://cstaticdun.126.net/load.min.js'));
  check('真实模式含备用 CDN 降级', page.includes('https://cstaticdun1.126.net/load.min.js'));
  check('真实模式不含开发桩', !/开发桩|stub-validate-/.test(page));
  check('页面调用 initNECaptcha 且 mode 为 bind', /initNECaptcha/.test(page) && /mode: 'bind'/.test(page));
  check('页面 initNECaptcha 超时 20s', /timeout: 20000/.test(page));

  const initial = 'http://127.0.0.1:54321/abc/';
  check('主框架允许停在初始页', isAllowedMainFrameNavigation(initial, initial) === true);
  check('主框架拒绝外站 https', isAllowedMainFrameNavigation('https://evil.example/', initial) === false);
  check('主框架允许 126.net 官方页', isAllowedMainFrameNavigation('https://cstaticdun.126.net/x.html', initial) === true);
  check('主框架允许 163.com 官方页', isAllowedMainFrameNavigation('https://webzjac.reg.163.com/x', initial) === true);
  check('主框架拒绝 http 官方页', isAllowedMainFrameNavigation('http://cstaticdun.126.net/x', initial) === false);
  check('主框架拒绝仿冒域名', isAllowedMainFrameNavigation('https://126.net.evil.example/x', initial) === false);
  check('子框架只放行 https', isAllowedSubFrameNavigation('https://cstaticdun.126.net/x') === true);
  check('子框架拒绝 http', isAllowedSubFrameNavigation('http://evil.example/x') === false);
}

/** 窗口运行时防护：webPreferences / 分区 / 模态 / 无 Node / 拒绝新窗口 / 导航拦截 / 权限拒绝 */
async function testWindowHardening() {
  console.log('\n[附] 窗口运行时防护');

  // browser-window-created 时 webPreferences 还没落到 webContents 上，
  // 必须等页面加载完成再取样；窗口随后会被销毁，所以探测要在回调里做完。
  let probe = null;
  let resolveProbe = null;
  const probePromise = new Promise((resolve) => { resolveProbe = resolve; });

  const onCreated = (_event, win) => {
    const modal = win.isModal();
    win.webContents.once('did-finish-load', () => {
      const { session: electronSession } = require('electron');
      const prefs = win.webContents.getLastWebPreferences();
      // getLastWebPreferences 不含 partition/devTools，分区性质只能从 session 本体取
      const partitionInfo = {
        isPersistent: win.webContents.session.isPersistent(),
        isDefault: win.webContents.session === electronSession.defaultSession
      };
      win.webContents
        .executeJavaScript(
          `(async () => {
             const before = location.href;
             // 主框架导航到外站必须被 will-navigate 拦截
             try { location.href = 'https://evil.example/'; } catch (error) {}
             // window.open 必须被 setWindowOpenHandler 拒绝
             let opened = 'threw';
             try { opened = window.open('https://evil.example/popup') === null ? 'null' : 'window'; }
             catch (error) { opened = 'threw'; }
             await new Promise((resolve) => setTimeout(resolve, 400));
             return {
               nodeRequire: typeof require,
               processType: typeof process,
               stayedOnLoopback: location.href === before,
               currentUrl: location.href,
               windowOpen: opened
             };
           })()`,
          true
        )
        .then((runtime) => {
          probe = { modal, prefs, partitionInfo, runtime };
          resolveProbe();
        }, () => resolveProbe());
    });
  };
  app.on('browser-window-created', onCreated);

  try {
    const result = await startCaptcha({ captchaId: CaptchaId, timeoutMs: 20000 });
    check('窗口流程仍能拿到 validate', typeof result.validate === 'string', JSON.stringify(result));
    await Promise.race([probePromise, new Promise((resolve) => setTimeout(resolve, 8000))]);
  } finally {
    app.off('browser-window-created', onCreated);
  }

  check('页面加载后完成了运行时探测', probe !== null);
  if (!probe) return;

  const { modal, prefs, partitionInfo, runtime } = probe;
  check('contextIsolation 生效', prefs.contextIsolation === true, prefs.contextIsolation);
  check('nodeIntegration 关闭', prefs.nodeIntegration === false, prefs.nodeIntegration);
  check('sandbox 开启', prefs.sandbox === true, prefs.sandbox);
  check('页面内没有 require（无 Node 能力）', runtime.nodeRequire === 'undefined', runtime.nodeRequire);
  check('页面内没有 process（无 Node 能力）', runtime.processType === 'undefined', runtime.processType);
  check('导航到外站被拦截、仍停在回环页', runtime.stayedOnLoopback === true, runtime.currentUrl);
  check('window.open 被拒绝（不产生新窗口）', runtime.windowOpen !== 'window', runtime.windowOpen);
  check('无 parent 时不设为模态', modal === false, modal);
  check('使用独立非默认分区', partitionInfo.isDefault === false, 'still default session');
  check('分区为非持久（关闭即销毁）', partitionInfo.isPersistent === false, partitionInfo.isPersistent);
}

/** 用户关窗 = 取消；且成功先置 finished，不会被 'closed' 改判成取消 */
async function testWindowCancel() {
  console.log('\n[附] 用户关窗取消语义');

  const { closeCaptchaWindow } = require('../../src/main/auth/captcha-window');

  // 页面一加载完就关窗，抢在 STUB 的 500ms 自动提交之前
  const onCreated = (_event, win) => {
    win.webContents.once('did-finish-load', () => {
      closeCaptchaWindow();
    });
  };
  app.on('browser-window-created', onCreated);

  let result = null;
  let error = null;
  try {
    result = await startCaptcha({ captchaId: CaptchaId, timeoutMs: 20000 });
  } catch (caught) {
    error = caught;
  } finally {
    app.off('browser-window-created', onCreated);
  }

  check('关窗后没有抛错', error === null, error && error.message);
  check('关窗返回 { cancelled: true }', result !== null && result.cancelled === true, JSON.stringify(result));

  // closeCaptchaWindow 在没有活动窗口时应静默返回 false
  check('无活动窗口时 closeCaptchaWindow 返回 false', closeCaptchaWindow() === false);
}

/** 传入 parent 时必须成为模态子窗口（接线层就是这么用的） */
async function testModalParent() {
  console.log('\n[附] 有 parent 时的模态行为');

  const { BrowserWindow } = require('electron');
  const parent = new BrowserWindow({ width: 600, height: 400, show: false });

  let modal = null;
  const onCreated = (_event, win) => {
    if (win === parent) return;
    modal = win.isModal();
  };
  app.on('browser-window-created', onCreated);

  try {
    const result = await startCaptcha({ captchaId: CaptchaId, timeoutMs: 20000, parent });
    check('有 parent 时仍能拿到 validate', typeof result.validate === 'string', JSON.stringify(result));
  } finally {
    app.off('browser-window-created', onCreated);
    if (!parent.isDestroyed()) parent.destroy();
  }

  check('传入 parent 时窗口为模态', modal === true, modal);
}

/** 超时分支：超时必须 reject，而不是永久挂起（窗口创建远慢于 200ms，必先超时） */
async function testTimeout() {
  console.log('\n[附] 超时分支');
  let error = null;
  try {
    await startCaptcha({ captchaId: CaptchaId, timeoutMs: 200 });
  } catch (caught) {
    error = caught;
  }
  check('超时以错误结束', error !== null && /超时/.test(error.message), error === null ? '未抛错' : error.message);
}

/**
 * 确定性退出。
 *
 * app.exit() 会直接终止进程，可能抢在 stdout 刷出/Chromium 收尾之前，
 * 在 Windows 上表现为"输出全绿但退出码 1"。这里改为：
 * 设置退出码 → app.quit() 正常收尾 → 兜底计时器硬退出。
 */
function finish(code) {
  process.exitCode = code;
  app.quit();
  setTimeout(() => process.exit(code), 2500);
}

async function main() {
  if (process.env.MCDEV_CAPTCHA_STUB !== '1') {
    console.error('必须设置 MCDEV_CAPTCHA_STUB=1 运行本测试');
    finish(1);
    return;
  }

  const watchdog = setTimeout(() => {
    console.error('\n测试整体超时（90s），强制失败');
    process.exit(1);
  }, 90000);

  try {
    await app.whenReady();
    console.log(`Electron ${process.versions.electron} / Node ${process.versions.node}`);
    console.log(`STUB = ${process.env.MCDEV_CAPTCHA_STUB}`);

    await testPageBasics();
    await testWrongHost();
    await testQueryAndCrossSite();
    await testWrongOrigin();
    await testVerifyFlow();
    await testStubWindow();
    testRealModePage();
    await testWindowHardening();
    await testWindowCancel();
    await testModalParent();
    await testTimeout();

    clearTimeout(watchdog);
    console.log(`\n结果：通过 ${passes} 项，失败 ${failures} 项`);
    if (failures > 0) {
      console.error('CAPTCHA_TEST_FAILED');
      finish(1);
      return;
    }
    console.log('CAPTCHA_TEST_OK');
    finish(0);
  } catch (error) {
    clearTimeout(watchdog);
    console.error('\n未捕获异常：', error && error.stack ? error.stack : error);
    finish(1);
  }
}

main();
