'use strict';

/**
 * 447 风控：本机回环 HTTP 服务，承载网易安全验证页并收回 validate。
 *
 * 为什么不是让窗口直连网易页面：
 * - 页面只含 captchaId，绝不携带邮箱、密码、URS Cookie（见 docs/登录与下载.md 五、红线）；
 * - validate 经 127.0.0.1 回传主进程，凭证永不进浏览器。
 *
 * 防护清单与 .temp/mcdev_income/lib/services/login_captcha_io.dart 及
 * docs/登录与下载.md 2.7 节逐条对应：响应头、Host/Origin 校验、拒绝 cross-site、
 * 拒绝带 query、body ≤ 8192、validate ≤ 4096、总超时 3 分钟。
 *
 * 本文件不依赖 electron，可被纯 Node 环境单独加载（只测回环服务）；
 * 上层的 startCaptcha 在调用时才加载 captcha-window。
 */

const http = require('node:http');
const crypto = require('node:crypto');

/** 回环地址：只监听本机，不暴露到局域网 */
const LoopbackAddress = '127.0.0.1';

/** POST body 上限（字节） */
const MaxBodyBytes = 8192;
/** validate 字符串长度上限 */
const MaxValidateLength = 4096;
/** 默认总超时：3 分钟 */
const DefaultTimeoutMs = 3 * 60 * 1000;
/** 读取 POST body 的超时（页面拿到结果就会关窗，卡住即视为不可用） */
const BodyTimeoutMs = 10 * 1000;
/** initNECaptcha 初始化超时，写在页面脚本里 */
const CaptchaInitTimeoutMs = 20000;

/** JSON 注入脚本时的转义，避免 captchaId 之类的值提前闭合 <script> */
function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** 是否开启开发桩：只在环境变量显式开启时注入假 validate */
function isStubMode() {
  return process.env.MCDEV_CAPTCHA_STUB === '1';
}

/**
 * 验证页 HTML。
 *
 * 参数只有 captchaId 与回传路径；**没有参数可以塞进邮箱、密码或 Cookie**。
 * 开发桩的标记与假回传也只在 stub 为真时拼进页面。
 */
function renderCaptchaPage({ captchaId, verifyPath, stub }) {
  const stubBanner = stub
    ? '<p class="stub" role="alert">开发桩：MCDEV_CAPTCHA_STUB=1，未接入真实网易验证，将自动提交假验证结果。</p>'
    : '';

  // 开发桩：完全不注入官方 loader，500ms 后回传假 validate
  const stubScript = `  message('开发桩：未接入真实网易验证，正在提交假验证结果…');
  setTimeout(function () {
    var fake = 'stub-validate-' + Math.random().toString(36).slice(2, 12);
    report({ validate: fake }, '开发桩：已提交假验证结果。');
  }, 500);
`;

  // 真实模式：加载官方脚本，失败自动降级备用 CDN（与参考实现一致）
  const captchaScript = `  function load(fallback) {
    var script = document.createElement('script');
    script.src = fallback
      ? 'https://cstaticdun1.126.net/load.min.js'
      : 'https://cstaticdun.126.net/load.min.js';
    script.async = true;
    script.onload = initialize;
    script.onerror = function () { if (fallback) { failed('load'); } else { load(true); } };
    document.head.appendChild(script);
  }

  load(false);
`;

  // 两段引导脚本互斥：桩模式下页面里不含任何官方 loader 代码
  const bootstrap = stub ? stubScript : captchaScript;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>网易账号安全验证</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, "Microsoft YaHei", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f5f7; color: #25292e; }
  main { box-sizing: border-box; width: min(100%, 448px); padding: 24px 20px; }
  h1 { font-size: 20px; margin: 0 0 16px; }
  p { line-height: 1.7; margin: 10px 0; font-size: 13px; }
  #status { min-height: 54px; color: #545c66; }
  .stub { border: 1px dashed #a8641f; border-radius: 4px; padding: 8px 10px; color: #a8641f; background: #fdf6ec; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 20px; }
  button { font: inherit; font-size: 13px; border: 1px solid #69737e; border-radius: 4px; padding: 9px 18px; cursor: pointer; background: transparent; color: inherit; }
  #verify { background: #216c37; border-color: #216c37; color: #fff; }
  button:disabled { opacity: .55; cursor: default; }
  button:focus-visible { outline: 2px solid #83adf1; outline-offset: 2px; }
  @media (prefers-color-scheme: dark) {
    body { background: #181b20; color: #f1f3f5; }
    #status { color: #bfc6ce; }
    .stub { background: #2a2118; }
  }
</style>
</head>
<body>
<main>
  <h1>完成网易账号安全验证</h1>
  ${stubBanner}
  <p>请按验证码提示完成操作，通过后本窗口会自动关闭并继续登录。</p>
  <p id="status" role="status" aria-live="polite">正在加载网易安全验证…</p>
  <div id="captcha"></div>
  <div class="actions">
    <button id="verify" type="button" disabled>开始验证</button>
    <button id="cancel" type="button">取消验证</button>
  </div>
</main>
<script>
(function () {
  'use strict';
  var verifyPath = ${scriptJson(verifyPath)};
  var captchaId = ${scriptJson(captchaId)};

  var statusNode = document.getElementById('status');
  var verifyButton = document.getElementById('verify');
  var cancelButton = document.getElementById('cancel');
  var instance = null;
  var submitting = false;
  var finished = false;

  function message(text) { statusNode.textContent = text; }

  // 把结果交回本机回环服务；只发 validate / cancelled / error 三种载荷
  function report(payload, successMessage) {
    if (submitting || finished) return;
    submitting = true;
    verifyButton.disabled = true;
    cancelButton.disabled = true;
    fetch(verifyPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      body: JSON.stringify(payload)
    }).then(function (response) {
      if (!response.ok) throw new Error('callback');
      finished = true;
      message(successMessage);
      if (instance && instance.destroy) instance.destroy();
    }).catch(function () {
      finished = true;
      message('验证连接已结束，请关闭窗口后重新登录。');
    }).then(function () {
      submitting = false;
    });
  }

  function failed(kind) {
    report({ error: kind }, kind === 'load'
      ? '网易安全验证加载失败，请检查网络后重试。'
      : '网易安全验证初始化失败，请重试。');
  }

  verifyButton.addEventListener('click', function () {
    if (!instance || finished || submitting) return;
    try {
      instance.verify();
      message('请完成验证码提示。');
    } catch (error) {
      failed('init');
    }
  });

  cancelButton.addEventListener('click', function () {
    report({ cancelled: true }, '已取消安全验证。');
  });

  function initialize() {
    if (finished) return;
    if (typeof window.initNECaptcha !== 'function') { failed('load'); return; }
    try {
      window.initNECaptcha({
        captchaId: captchaId,
        element: document.getElementById('captcha'),
        mode: 'bind',
        protocol: 'https',
        ipv6: false,
        // 接入点与官方 URS 网页版一致，避免走到跨洋线路
        wmServerConfig: {
          configServer: 'webzjac.reg.163.com',
          apiServer: 'webzjac.reg.163.com',
          staticServer: 'acstatic-dun.126.net'
        },
        apiServer: ['webzjcaptcha.reg.163.com', 'c.dun.163yun.com'],
        staticServer: ['cstaticdun.126.net'],
        timeout: ${CaptchaInitTimeoutMs},
        feedbackEnable: false,
        popupStyles: {
          capBarHeight: 40,
          capPadding: 10,
          width: Math.min(350, document.body.clientWidth * 0.8),
          top: 'auto'
        },
        onVerify: function (error, data) {
          if (error) { message('验证未通过，请重试。'); return; }
          if (!data || typeof data.validate !== 'string' || data.validate === '') {
            message('未收到验证结果，请重试。');
            return;
          }
          report({ validate: data.validate }, '安全验证已完成，正在继续登录…');
        }
      }, function (captchaInstance) {
        instance = captchaInstance;
        if (finished) {
          if (captchaInstance && captchaInstance.destroy) captchaInstance.destroy();
          return;
        }
        verifyButton.disabled = false;
        message('安全验证已就绪，请点击「开始验证」。');
      }, function () {
        failed('init');
      });
    } catch (error) {
      failed('init');
    }
  }

${bootstrap}
})();
</script>
</body>
</html>`;
}

/** 每个响应都带上这一组安全头（403/404 也一样） */
function applySecurityHeaders(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Pragma', 'no-cache');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader(
    'Content-Security-Policy',
    "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'"
  );
}

/** 统一的 JSON 应答；返回的 Promise 在响应刷出后结束，避免调用方提前关服务 */
function respond(response, status) {
  if (response.writableEnded) return Promise.resolve();
  const body = JSON.stringify({ ok: status === 200 });
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  return new Promise((resolve) => response.end(body, resolve));
}

/** 返回验证页 */
function respondHtml(response, html) {
  if (response.writableEnded) return Promise.resolve();
  const body = Buffer.from(html, 'utf8');
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length
  });
  return new Promise((resolve) => response.end(body, resolve));
}

/**
 * 读取并解析 POST body。
 *
 * 超过 MaxBodyBytes 立刻停止读取并回 413；连接提前断开按 400 处理，
 * 保证等待方不会永远悬挂。
 */
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];

    const fail = (status, reason) => {
      if (settled) return;
      settled = true;
      const error = new Error(reason);
      error.status = status;
      reject(error);
    };

    request.setTimeout(BodyTimeoutMs, () => request.destroy());

    request.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MaxBodyBytes) {
        // 不再读取也不需要 pause：剩余数据继续被丢弃，响应先回 413，
        // 避免客户端在写一半时等我们读完才收到应答
        fail(413, '请求体超过大小限制');
        return;
      }
      chunks.push(chunk);
    });

    request.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        const failure = new Error('请求体不是合法 JSON');
        failure.status = 400;
        reject(failure);
      }
    });

    request.on('error', () => fail(400, '请求中断'));
    request.on('close', () => fail(400, '请求中断'));
  });
}

/** 校验 validate 并交给调用方；结果分类与参考实现一致 */
async function handleVerify(request, response, context) {
  if (request.method !== 'POST') return respond(response, 405);

  // POST 必须来自我们自己的页面：缺 Origin 或 Origin 不匹配一律拒绝
  if (request.headers.origin !== context.origin) return respond(response, 403);

  const contentType = (request.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) return respond(response, 415);

  const declaredLength = Number(request.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MaxBodyBytes) {
    return respond(response, 413);
  }

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    return respond(response, error.status);
  }
  if (payload === null || typeof payload !== 'object') return respond(response, 400);

  if (
    typeof payload.validate === 'string' &&
    payload.validate.trim() !== '' &&
    payload.validate.length <= MaxValidateLength
  ) {
    await respond(response, 200);
    context.finish({ validate: payload.validate });
    return;
  }

  if (payload.cancelled === true) {
    await respond(response, 200);
    context.finish({ cancelled: true });
    return;
  }

  if (payload.error === 'load' || payload.error === 'init') {
    await respond(response, 200);
    context.fail(new Error('网易安全验证加载失败，请检查网络后重试'));
    return;
  }

  return respond(response, 400);
}

/** 单请求入口：先过统一的入站预检，再分发 */
async function handleRequest(request, response, context) {
  applySecurityHeaders(response);

  const url = request.url || '/';
  const queryIndex = url.indexOf('?');
  const pathname = queryIndex >= 0 ? url.slice(0, queryIndex) : url;
  const origin = request.headers.origin;

  // 回环服务只服务「本机上我们自己的那个页面」
  if (request.headers.host !== context.host) return respond(response, 403);
  if (origin !== undefined && origin !== context.origin) return respond(response, 403);
  if (request.headers['sec-fetch-site'] === 'cross-site') return respond(response, 403);
  if (queryIndex >= 0) return respond(response, 403);

  if (pathname === context.pagePath) {
    if (request.method !== 'GET') return respond(response, 405);
    return respondHtml(response, context.html);
  }

  if (pathname === context.verifyPath) return handleVerify(request, response, context);

  return respond(response, 404);
}

/**
 * 启动回环验证服务。
 *
 * 返回 { url, token, waitForResult(), close() }：
 * - url：页面地址 http://127.0.0.1:<port>/<64 位 hex>/
 * - token：路径里的随机 token（32 字节）
 * - waitForResult()：Promise<{ validate } | { cancelled: true }>，超时/加载失败会 reject
 * - close()：关闭服务；未出结果时等待方按取消结束，不会悬挂
 */
async function startCaptchaServer({ captchaId, timeoutMs } = {}) {
  if (typeof captchaId !== 'string' || captchaId.trim() === '') {
    throw new Error('安全验证参数不完整，请重新登录');
  }

  const totalTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DefaultTimeoutMs;
  const token = crypto.randomBytes(32).toString('hex');
  const pagePath = `/${token}/`;
  const verifyPath = `/${token}/verify`;
  const html = renderCaptchaPage({ captchaId, verifyPath, stub: isStubMode() });

  let settled = false;
  let timeoutTimer = null;
  let resolveResult = null;
  let rejectResult = null;
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // 该 Promise 是公开 API：调用方可能只 close() 而不 await waitForResult()，
  // 此时超时 reject 会变成 unhandledRejection 把进程带崩。这里兜一层，
  // 不影响显式 await 时正常拿到 rejection。
  resultPromise.catch(() => {});

  const finish = (value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    resolveResult(value);
  };

  const fail = (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    rejectResult(error);
  };

  const context = {
    host: '',
    origin: '',
    pagePath,
    verifyPath,
    html,
    finish,
    fail
  };

  const server = http.createServer((request, response) => {
    handleRequest(request, response, context).catch(() => {
      if (!response.headersSent) applySecurityHeaders(response);
      response.destroy();
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, LoopbackAddress, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    throw new Error('无法启动本机安全验证，请重试', { cause: error });
  }

  const port = server.address().port;
  context.host = `${LoopbackAddress}:${port}`;
  context.origin = `http://${LoopbackAddress}:${port}`;

  server.on('error', (error) => {
    fail(new Error('本机安全验证连接失败，请重试', { cause: error }));
  });

  timeoutTimer = setTimeout(() => {
    fail(new Error('安全验证已超时，请重新登录'));
  }, totalTimeoutMs);

  return {
    url: `${context.origin}${pagePath}`,
    token,
    waitForResult: () => resultPromise,
    close() {
      // 先让等待方结束，避免调用方关闭服务后还有一个永不完成的 Promise
      finish({ cancelled: true });
      server.closeAllConnections();
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
  };
}

/**
 * 打开验证窗口并等待结果（真正的窗口实现在 captcha-window）。
 *
 * 延迟 require 是为了让本文件在没有 electron 的环境里也能单独加载回环服务。
 */
function startCaptcha(options) {
  return require('./captcha-window').startCaptcha(options);
}

/** 关闭当前验证窗口（用户取消验证 / IPC 的 auth:cancelChallenge 用） */
function closeCaptchaWindow() {
  return require('./captcha-window').closeCaptchaWindow();
}

module.exports = {
  startCaptchaServer,
  startCaptcha,
  closeCaptchaWindow,
  renderCaptchaPage
};
