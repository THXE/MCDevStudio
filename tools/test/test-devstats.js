'use strict';

/**
 * 开发者数据概览自测（纯 Node 运行，无 Electron、无真实网络、无第三方依赖）。
 *
 *   node tools/test/test-devstats.js            # 跑全部断言
 *
 * 覆盖范围（契约 docs/开发者数据.md 第二节）：
 *   1. 模块加载与导出面（契约要求的 7 个导出）
 *   2. buildOverviewUrl 的尾斜杠与各种 baseUrl 形态（2.1）
 *   3. 状态判定表：200/201/ok/OK/Ok 成功，401/no_login 过期，其余业务错误（2.4）
 *   4. 14 个字段的解析与 camelCase 归一化，含 0 与大数（2.5）
 *   5. 缺字段 / data 非对象要报 DEVDATA_SHAPE 并指出字段名（3.2）
 *   6. errors 嵌套错误信息优先于 msg（2.4）
 *   7. 本地 http 服务器：成功、no_login、HTTP 500、非 JSON、超时（2.3）
 *
 * 网络全部落在 127.0.0.1 上，不需要真实开发者账号，也不会打到网易接口。
 *
 * 退出码：全部通过 0，任一断言失败 1。
 */

const http = require('node:http');

const devstats = require('../../src/main/devstats/devstats');

let passed = 0;
const failures = [];

function ok(condition, description) {
  if (condition) {
    passed += 1;
    console.log(`  [通过] ${description}`);
    return;
  }
  failures.push(description);
  console.log(`  [失败] ${description}`);
}

/** 断言同步函数以指定 code 抛出 DevStatsError */
function throwsWithCode(fn, code, description) {
  try {
    fn();
    failures.push(`${description}（未抛出异常）`);
    console.log(`  [失败] ${description}：未抛出异常`);
    return null;
  } catch (error) {
    const matched = error instanceof devstats.DevStatsError && error.code === code;
    ok(matched, `${description}（实际 ${error.name}:${error.code}）`);
    return matched ? error : null;
  }
}

/** 断言异步函数以指定 code 抛出 DevStatsError */
async function rejectsWithCode(fn, code, description) {
  try {
    await fn();
    failures.push(`${description}（未抛出异常）`);
    console.log(`  [失败] ${description}：未抛出异常`);
    return null;
  } catch (error) {
    const matched = error instanceof devstats.DevStatsError && error.code === code;
    ok(matched, `${description}（实际 ${error.name}:${error.code}）`);
    return matched ? error : null;
  }
}

/** 构造一份完整的成功响应体（14 字段，含 0 与大数） */
function buildSuccessPayload() {
  return {
    status: '200',
    data: {
      day_diamond_diff: 0,
      day_download_diff: 1,
      month_diamond_diff: 1718,
      month_download_diff: 1920,
      yesterday_diamond: 2526,
      yesterday_download: 2728,
      this_month_diamond: 2122,
      this_month_download: 2324,
      last_month_diamond: 1314,
      last_month_download: 1516,
      days_14_average_diamond: 56,
      days_14_average_download: 78,
      days_14_total_diamond: 999999999,
      days_14_total_download: 1234567890
    }
  };
}

/** 起一个本地 http 服务，用于验证真实请求链路 */
function startTestServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

/* ─────────────────────────── 测试 1：模块导出面 ─────────────────────────── */

function testExports() {
  console.log('\n[1] 模块加载与导出面');

  ok(typeof devstats.fetchOverview === 'function', 'require src/main/devstats/devstats.js 正常');
  ok(
    devstats.OVERVIEW_PATH === '/data_analysis/overview/',
    `OVERVIEW_PATH = ${devstats.OVERVIEW_PATH}`
  );
  ok(
    devstats.DEVELOPER_HOST === 'mc-launcher.webapp.163.com',
    `DEVELOPER_HOST = ${devstats.DEVELOPER_HOST}`
  );
  ok(typeof devstats.DevStatsError === 'function', 'DevStatsError 是构造函数');
  ok(
    Array.isArray(devstats.SUCCESS_STATUSES) &&
      ['200', '201', 'ok', 'OK', 'Ok'].every((item) => devstats.SUCCESS_STATUSES.includes(item)),
    `SUCCESS_STATUSES 含 200/201/ok/OK/Ok（实际 ${devstats.SUCCESS_STATUSES.join(',')}）`
  );
  ok(
    !devstats.SUCCESS_STATUSES.includes('401') && !devstats.SUCCESS_STATUSES.includes('no_login'),
    '401 / no_login 不在成功状态里'
  );

  const error = new devstats.DevStatsError('测试', 'DEVDATA_SHAPE');
  ok(error instanceof Error && error.code === 'DEVDATA_SHAPE', 'DevStatsError 是 Error 且带 code');
}

/* ─────────────────────────── 测试 2：URL 拼装 ─────────────────────────── */

function testBuildUrl() {
  console.log('\n[2] buildOverviewUrl 尾斜杠与 baseUrl 形态');

  // 默认值就是开发者平台
  ok(
    devstats.buildOverviewUrl() === 'https://mc-launcher.webapp.163.com/data_analysis/overview/',
    `默认 baseUrl → ${devstats.buildOverviewUrl()}`
  );
  // 带斜杠的 baseUrl 不产生双斜杠
  ok(
    devstats.buildOverviewUrl('https://mc-launcher.webapp.163.com/') ===
      'https://mc-launcher.webapp.163.com/data_analysis/overview/',
    '带尾斜杠的 baseUrl 不产生双斜杠'
  );
  // 多个尾斜杠也只保留一个
  ok(
    devstats.buildOverviewUrl('https://mc-launcher.webapp.163.com///') ===
      'https://mc-launcher.webapp.163.com/data_analysis/overview/',
    '多个尾斜杠被归一为一个'
  );
  // http 前缀（自测用本地服务器）
  ok(
    devstats.buildOverviewUrl('http://127.0.0.1:8080') ===
      'http://127.0.0.1:8080/data_analysis/overview/',
    '支持 http:// 前缀的 baseUrl'
  );
  // 路径前缀
  ok(
    devstats.buildOverviewUrl('https://example.com/gateway') ===
      'https://example.com/gateway/data_analysis/overview/',
    '保留 baseUrl 的路径前缀'
  );

  // 尾斜杠是接口硬要求：每个形态的结果都必须以 OVERVIEW_PATH 结尾
  const forms = [
    'https://mc-launcher.webapp.163.com',
    'https://mc-launcher.webapp.163.com/',
    'http://127.0.0.1:9527',
    'http://127.0.0.1:9527/'
  ];
  ok(
    forms.every((base) => devstats.buildOverviewUrl(base).endsWith('/data_analysis/overview/')),
    '所有 baseUrl 形态的结果都以 /data_analysis/overview/ 结尾'
  );
  ok(
    forms.every((base) => !devstats.buildOverviewUrl(base).includes('//data_analysis')),
    '任何形态都不会拼出 //data_analysis 这样的双斜杠'
  );
}

/* ─────────────────────────── 测试 3：状态判定表 ─────────────────────────── */

function testStatusMapping() {
  console.log('\n[3] 状态判定表');

  for (const status of ['200', '201', 'ok', 'OK', 'Ok']) {
    let overview = null;
    try {
      overview = devstats.parseOverviewPayload({ status, data: buildSuccessPayload().data });
    } catch (error) {
      ok(false, `status=${status} 判成功（却抛出 ${error.code}）`);
      continue;
    }
    ok(overview !== null && overview.dayDiamondDiff === 0, `status=${status} 判成功并取到 data`);
  }

  // 数字形态的 status 也按字符串处理（服务端某些接口会给数字）
  ok(
    devstats.parseOverviewPayload({ status: 200, data: buildSuccessPayload().data }).dayDiamondDiff === 0,
    'status 为数字 200 时同样判成功'
  );

  for (const status of ['401', 'no_login']) {
    throwsWithCode(
      () => devstats.parseOverviewPayload({ status, msg: '未登录' }),
      'DEVDATA_NO_LOGIN',
      `status=${status} 判登录过期`
    );
  }

  // 未登录的真实形态：HTTP 200 + msg + status，没有 data
  throwsWithCode(
    () => devstats.parseOverviewPayload({ msg: '未登录', status: 'no_login' }),
    'DEVDATA_NO_LOGIN',
    '实测未登录响应体判登录过期'
  );

  // 其余状态一律业务错误
  for (const status of ['500', 'fail', 'error', '']) {
    throwsWithCode(
      () => devstats.parseOverviewPayload({ status, msg: '服务繁忙' }),
      'DEVDATA_STATUS',
      `status=${JSON.stringify(status)} 判业务错误`
    );
  }

  // status 缺失同样不能当成功
  const missing = throwsWithCode(
    () => devstats.parseOverviewPayload({ data: buildSuccessPayload().data }),
    'DEVDATA_STATUS',
    'status 缺失判业务错误'
  );
  ok(
    missing !== null && missing.message.includes('缺失'),
    'status 缺失时文案说明「缺失」而不是显示 undefined'
  );
}

/* ─────────────────────────── 测试 4：字段解析 ─────────────────────────── */

function testFieldParsing() {
  console.log('\n[4] 14 字段解析与归一化');

  const overview = devstats.parseOverviewPayload(buildSuccessPayload());
  const expected = {
    dayDiamondDiff: 0,
    dayDownloadDiff: 1,
    monthDiamondDiff: 1718,
    monthDownloadDiff: 1920,
    yesterdayDiamond: 2526,
    yesterdayDownload: 2728,
    thisMonthDiamond: 2122,
    thisMonthDownload: 2324,
    lastMonthDiamond: 1314,
    lastMonthDownload: 1516,
    days14AverageDiamond: 56,
    days14AverageDownload: 78,
    days14TotalDiamond: 999999999,
    days14TotalDownload: 1234567890
  };

  const keys = Object.keys(overview);
  ok(keys.length === 14, `解析结果恰好 14 个字段（实际 ${keys.length}）`);
  ok(
    Object.entries(expected).every(([key, value]) => overview[key] === value),
    '14 个字段值与响应一一对应'
  );
  ok(overview.dayDiamondDiff === 0, '值为 0 的字段保留为 0（不被当成缺失）');
  ok(overview.days14TotalDownload === 1234567890, '大数（超 32 位）完整保留');
  ok(
    !Object.keys(overview).some((key) => key.includes('_')),
    '对外字段全部为 camelCase，不含下划线'
  );
  ok(
    Object.keys(overview).every((key) => typeof overview[key] === 'number'),
    '所有字段都是 number，没有字符串化的数字'
  );
}

/* ─────────────────────────── 测试 5：形状校验 ─────────────────────────── */

function testShapeValidation() {
  console.log('\n[5] 形状校验快速失败');

  // data 不是对象
  for (const [data, label] of [
    [null, 'null'],
    ['string', '字符串'],
    [123, '数字'],
    [[], '数组']
  ]) {
    throwsWithCode(
      () => devstats.parseOverviewPayload({ status: '200', data }),
      'DEVDATA_SHAPE',
      `data 为${label}时报 DEVDATA_SHAPE`
    );
  }

  // 响应体本身不是对象
  for (const [payload, label] of [
    [null, 'null'],
    [[], '数组'],
    ['text', '字符串']
  ]) {
    throwsWithCode(
      () => devstats.parseOverviewPayload(payload),
      'DEVDATA_SHAPE',
      `响应体为${label}时报 DEVDATA_SHAPE`
    );
  }

  // 缺字段：逐个删掉 14 个字段验证，且文案必须点出字段名
  const fields = Object.keys(buildSuccessPayload().data);
  ok(fields.length === 14, `基线 payload 含 14 个字段（实际 ${fields.length}）`);

  let allFieldErrors = true;
  let unnamedField = '';
  for (const field of fields) {
    const payload = buildSuccessPayload();
    delete payload.data[field];
    try {
      devstats.parseOverviewPayload(payload);
      allFieldErrors = false;
      unnamedField = field;
      break;
    } catch (error) {
      // 消息里必须出现字段名，否则用户只看到「格式无效」而不知道是哪个字段
      if (error.code !== 'DEVDATA_SHAPE' || !error.message.includes(field)) {
        allFieldErrors = false;
        unnamedField = `${field} → ${error.code}:${error.message}`;
        break;
      }
    }
  }
  ok(allFieldErrors, `删掉任一字段都报 DEVDATA_SHAPE 且文案含字段名${unnamedField ? `（异常：${unnamedField}）` : ''}`);

  // 非法值也要报形状错误，不静默变成 NaN / 0
  for (const [value, label] of [
    ['12', '字符串数字'],
    [null, 'null'],
    [Number.NaN, 'NaN'],
    [Number.POSITIVE_INFINITY, 'Infinity'],
    [{}, '对象'],
  ]) {
    const payload = buildSuccessPayload();
    payload.data.month_diamond_diff = value;
    throwsWithCode(
      () => devstats.parseOverviewPayload(payload),
      'DEVDATA_SHAPE',
      `字段值为${label}时报 DEVDATA_SHAPE`
    );
  }
}

/* ─────────────────────────── 测试 6：错误文案来源 ─────────────────────────── */

function testErrorMessages() {
  console.log('\n[6] errors 嵌套错误信息优先于 msg');

  const nested = throwsWithCode(
    () =>
      devstats.parseOverviewPayload({
        status: '400',
        errors: { category: ['数据不能为空'], name: ['名称重复'] },
        msg: '这一条不应该被采用'
      }),
    'DEVDATA_STATUS',
    'status 既非成功也非登录过期时报 DEVDATA_STATUS'
  );
  ok(
    nested !== null && nested.message.includes('数据不能为空'),
    'errors 数组内容被展开进错误文案'
  );
  ok(nested !== null && nested.message.includes('category'), 'errors 展开时带上字段名');
  ok(
    nested !== null && !nested.message.includes('这一条不应该被采用'),
    'errors 存在时不采用 msg'
  );
  ok(nested !== null && !nested.message.includes('[object Object]'), 'errors 没有被字符串化成 [object Object]');

  // 无 errors 时用 msg
  const byMsg = throwsWithCode(
    () => devstats.parseOverviewPayload({ status: '403', msg: '没有权限访问该数据' }),
    'DEVDATA_STATUS',
    '无 errors 时回落到 msg'
  );
  ok(byMsg !== null && byMsg.message.includes('没有权限访问该数据'), 'msg 被采用');

  // 都没有时用 status
  const byStatus = throwsWithCode(
    () => devstats.parseOverviewPayload({ status: '418' }),
    'DEVDATA_STATUS',
    '无 errors 无 msg 时回落到 status'
  );
  ok(byStatus !== null && byStatus.message.includes('418'), 'status 被采用');
}

/* ─────────────────────────── 测试 7：真实 HTTP 链路 ─────────────────────────── */

async function testHttpRoundTrip() {
  console.log('\n[7] 本地 http 服务器：请求链路与错误分支');

  const requests = [];
  let mode = 'success';

  const { server, port } = await startTestServer((request, response) => {
    requests.push({
      method: request.method,
      url: request.url,
      cookie: request.headers.cookie,
      accept: request.headers.accept,
      origin: request.headers.origin,
      referer: request.headers.referer,
      userAgent: request.headers['user-agent']
    });

    const sendJson = (statusCode, text) => {
      response.writeHead(statusCode, { 'content-type': 'application/json' });
      response.end(text);
    };

    if (mode === 'success') return sendJson(200, JSON.stringify(buildSuccessPayload()));
    if (mode === 'no-login') return sendJson(200, JSON.stringify({ msg: '未登录', status: 'no_login' }));
    if (mode === 'http-500') return sendJson(500, '{"status":"500"}');
    if (mode === 'bad-json') return sendJson(200, '<html>not json</html>');
    if (mode === 'redirect') {
      // 模拟尾斜杠缺失时的 308
      response.writeHead(308, { location: '/data_analysis/overview/' });
      response.end();
      return undefined;
    }
    if (mode === 'slow') {
      // 永不响应，让客户端自己的超时触发
      return undefined;
    }
    return sendJson(200, '{"status":"200"}');
  });

  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 7.1 成功路径 + 请求头与 URL 校验
    mode = 'success';
    requests.length = 0;
    const overview = await devstats.fetchOverview('S_INFO=abc; P_INFO=def', { baseUrl });
    ok(overview.dayDiamondDiff === 0 && overview.monthDiamondDiff === 1718, '成功路径解析出正确数据');
    ok(requests.length === 1, `成功路径只发一次请求（实际 ${requests.length} 次）`);
    const seen = requests[0];
    ok(seen.method === 'GET', `请求方法为 GET（实际 ${seen.method}）`);
    ok(seen.url === '/data_analysis/overview/', `请求路径带尾部斜杠（实际 ${seen.url}）`);
    ok(seen.cookie === 'S_INFO=abc; P_INFO=def', 'Cookie 头原样透传');
    ok(seen.accept === 'application/json', `Accept = ${seen.accept}`);
    ok(seen.origin === 'https://mcdev.webapp.163.com', `Origin = ${seen.origin}`);
    ok(seen.referer === 'https://mcdev.webapp.163.com/', `Referer = ${seen.referer}`);
    ok(typeof seen.userAgent === 'string' && seen.userAgent.includes('MCDevStudio'), `User-Agent = ${seen.userAgent}`);

    // 7.2 no_login 路径
    mode = 'no-login';
    await rejectsWithCode(
      () => devstats.fetchOverview('S_INFO=abc', { baseUrl }),
      'DEVDATA_NO_LOGIN',
      'HTTP 200 + status=no_login 时抛 DEVDATA_NO_LOGIN'
    );

    // 7.3 HTTP 500
    mode = 'http-500';
    const httpError = await rejectsWithCode(
      () => devstats.fetchOverview('S_INFO=abc', { baseUrl }),
      'DEVDATA_HTTP',
      'HTTP 500 时抛 DEVDATA_HTTP'
    );
    ok(httpError !== null && httpError.message.includes('500'), 'HTTP 错误文案带上状态码');

    // 7.4 308：尾斜杠缺失的实测形态，必须显式报错而不是当成 JSON 解析
    mode = 'redirect';
    const redirectError = await rejectsWithCode(
      () => devstats.fetchOverview('S_INFO=abc', { baseUrl }),
      'DEVDATA_HTTP',
      'HTTP 308（尾斜杠缺失）时抛 DEVDATA_HTTP'
    );
    ok(redirectError !== null && redirectError.message.includes('308'), '308 错误文案带上状态码');

    // 7.5 非 JSON
    mode = 'bad-json';
    await rejectsWithCode(
      () => devstats.fetchOverview('S_INFO=abc', { baseUrl }),
      'DEVDATA_BAD_JSON',
      '响应不是 JSON 时抛 DEVDATA_BAD_JSON'
    );

    // 7.6 超时
    mode = 'slow';
    const startedAt = Date.now();
    await rejectsWithCode(
      () => devstats.fetchOverview('S_INFO=abc', { baseUrl, timeoutMs: 150 }),
      'DEVDATA_NETWORK',
      '服务端不响应时抛 DEVDATA_NETWORK'
    );
    const elapsed = Date.now() - startedAt;
    ok(elapsed >= 140 && elapsed < 3000, `超时按 timeoutMs 生效（耗时 ${elapsed} 毫秒）`);

    // 7.7 连接被拒绝：网络错误分支
    mode = 'success';
    await rejectsWithCode(
      () => devstats.fetchOverview('S_INFO=abc', { baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }),
      'DEVDATA_NETWORK',
      '连接被拒绝时抛 DEVDATA_NETWORK'
    );

    // 7.8 空 cookie：本地就拦下，不发请求
    requests.length = 0;
    await rejectsWithCode(
      () => devstats.fetchOverview('', { baseUrl }),
      'DEVDATA_NO_LOGIN',
      '空 Cookie 抛 DEVDATA_NO_LOGIN'
    );
    ok(requests.length === 0, `空 Cookie 时不发网络请求（实际 ${requests.length} 次）`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/* ─────────────────────────── 主流程 ─────────────────────────── */

async function main() {
  console.log('MCDevStudio 开发者数据概览自测');

  testExports();
  testBuildUrl();
  testStatusMapping();
  testFieldParsing();
  testShapeValidation();
  testErrorMessages();
  await testHttpRoundTrip();

  console.log(`\n${'-'.repeat(60)}`);
  console.log(`通过 ${passed} 项，失败 ${failures.length} 项`);
  if (failures.length > 0) {
    console.log('\n失败清单：');
    for (const item of failures) console.log(`  - ${item}`);
    process.exit(1);
  }
  console.log('全部通过');
  process.exit(0);
}

main().catch((error) => {
  console.error('\n测试脚本自身崩溃：', error);
  process.exit(1);
});
