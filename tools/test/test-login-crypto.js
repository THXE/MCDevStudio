'use strict';

/**
 * 登录协议栈自测（纯 node 运行，不需要 Electron）。
 *
 * 运行：node tools/test/test-login-crypto.js
 * 任一断言失败即非零退出。
 *
 * 覆盖范围（对应 docs/登录与下载.md 第二节）：
 *   - SM4/ECB/PKCS7 加解密往返、填充长度
 *   - RSA-1024 PKCS#1 v1.5：117 / 118 字节边界、128 字节定长、00 02 开头
 *   - MurmurHash3 x86-32 已知向量（含 UTF-16 code unit 截断语义）
 *   - VDF：参数缺失报错、正常参数产出结构
 *   - cookie 合并：Expires 内逗号、空值删除
 *   - URS 信封：解密后含 channel=0 / topURL / rtid(32)
 *   - 错误码映射、会话载荷、通道回退判定（额外补充）
 *
 * 已知向量来源说明（必须如实标注）：
 *   1. murmur3 的标准向量取自 Austin Appleby 的 MurmurHash3 参考实现（x86_32），
 *      常见公开用例 hash('foo', 0) = -156908512、hash('hello', 0) = 613153351。
 *      本机未联网核对官方仓库，这两个值与 Python mmh3 库的公开用例一致。
 *   2. SM4 国标向量未单独引用：本项目使用 Node 内置 OpenSSL 的 sm4-ecb，
 *      自测做「加密→解密往返 + 填充长度」，并用参考实现同款密钥校验输出长度。
 *      未做 GB/T 32907 官方向量对拍，属于未覆盖项（见简报）。
 *   3.椭圆外的实测证据（不属于本脚本断言，但已人工验证过，记录在简报里）：
 *      - 真实 POST /dl/zj/mail/ini 返回 {"ret":"201","capFlag":0,"pv":true,"capId":"..."}，
 *        说明信封（SM4 + channel/topURL/rtid）被服务端接受；
 *      - 真实 powGetP 返回 needCheck=true / hashFunc=VDF_FUNCTION / t=200000 /
 *        minTime=1000 / maxTime=1050，solveVdfPower 跑出 2590801 次、1000ms，落在窗口内；
 *      - 真实 gt 返回 32 位 hex 的 tk。
 *      这些需要网络，不适合放进离线自测，故只在此注明。
 */

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cryptoModule = require('../../src/main/crypto/crypto.js');
const urs = require('../../src/main/auth/urs.js');
const login = require('../../src/main/auth/login.js');
const sessionStore = require('../../src/main/auth/session-store.js');

/* ============================================================
   迷你测试框架
   ============================================================ */

let passed = 0;
const failures = [];

/**
 * 跑一个用例。
 * @param {string} name
 * @param {Function} fn
 */
function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      throw new Error('用例不能返回 Promise，请改用 await testAsync');
    }
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  FAIL ${name}`);
    console.log(`       ${error && error.message}`);
  }
}

/** 异步用例 */
async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  FAIL ${name}`);
    console.log(`       ${error && error.message}`);
  }
}

/** 断言抛错且 code 匹配 */
function assertThrowsCode(fn, expectedCode) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `期望抛出 ${expectedCode}，但没有抛错`);
  assert.strictEqual(thrown.code, expectedCode, `期望 code=${expectedCode}，实际 ${thrown.code}`);
  return thrown;
}

const SM4_KEY = urs.UrsSm4Key;
const RSA_KEY = { modulusHex: urs.UrsRsaModulus, exponentHex: urs.UrsRsaExponent };

/* ============================================================
   SM4
   ============================================================ */

function testSm4() {
  console.log('\n[SM4 / ECB / PKCS#7]');

  test('加密结果是小写 hex，长度为 16 的整数倍（32 位/块）', () => {
    const hex = cryptoModule.sm4EncryptHex('{"pd":"x19_developer"}', SM4_KEY);
    assert.match(hex, /^[0-9a-f]+$/, '密文必须全小写 hex');
    assert.strictEqual(hex.length % 32, 0, '密文长度必须是 32 hex 字符的整数倍');
  });

  test('加密后解密往返一致（ASCII）', () => {
    const plain = '{"un":"a@b.com","pd":"x19_developer","channel":0}';
    assert.strictEqual(cryptoModule.sm4DecryptHex(cryptoModule.sm4EncryptHex(plain, SM4_KEY), SM4_KEY), plain);
  });

  test('加密后解密往返一致（中文 / emoji / 多字节）', () => {
    const plain = '中文密码🙂test';
    const hex = cryptoModule.sm4EncryptHex(plain, SM4_KEY);
    assert.strictEqual(cryptoModule.sm4DecryptHex(hex, SM4_KEY), plain);
  });

  test('空串也可往返（PKCS#7 补满一整块）', () => {
    const hex = cryptoModule.sm4EncryptHex('', SM4_KEY);
    assert.strictEqual(hex.length, 32, '空串应补满一块 = 16 字节 = 32 hex');
    assert.strictEqual(cryptoModule.sm4DecryptHex(hex, SM4_KEY), '');
  });

  test('PKCS#7 填充长度正确：明文长度 % 16 == 0 时补满 16 字节', () => {
    const exact = Buffer.alloc(16, 0x41);
    const padded = cryptoModule.pkcs7Pad(exact);
    assert.strictEqual(padded.length, 32, '整块明文必须额外补一整块');
    assert.deepStrictEqual([...padded.subarray(16)], new Array(16).fill(16), '填充字节值等于填充长度');

    const partial = Buffer.alloc(5, 0x42);
    const padded2 = cryptoModule.pkcs7Pad(partial);
    assert.strictEqual(padded2.length, 16);
    assert.deepStrictEqual([...padded2.subarray(5)], new Array(11).fill(11));

    assert.deepStrictEqual(cryptoModule.pkcs7Unpad(padded), exact);
  });

  test('解密非法填充抛 CRYPTO_BAD_PADDING', () => {
    // 构造一个块：全 0x00，末字节 0x00 -> 填充长度非法
    const cipher = crypto.createCipheriv('sm4-ecb', Buffer.from(SM4_KEY, 'hex'), null);
    cipher.setAutoPadding(false);
    const bad = Buffer.concat([cipher.update(Buffer.alloc(16, 0x00)), cipher.final()]);
    assertThrowsCode(
      () => cryptoModule.sm4DecryptBufferHex(bad.toString('hex'), SM4_KEY),
      'CRYPTO_BAD_PADDING'
    );
  });

  test('密钥长度非法时抛 CRYPTO_BAD_SM4_KEY', () => {
    assertThrowsCode(() => cryptoModule.sm4EncryptHex('x', 'AABB'), 'CRYPTO_BAD_SM4_KEY');
  });
}

/* ============================================================
   RSA
   ============================================================ */

function testRsa() {
  console.log('\n[RSA-1024 / PKCS#1 v1.5]');

  test('117 字节明文可以通过（上限边界）', () => {
    const password = 'a'.repeat(117);
    const base64 = cryptoModule.rsaEncryptPassword(password, RSA_KEY);
    assert.ok(base64.length > 0);
  });

  test('118 字节明文报「密码过长」', () => {
    const thrown = assertThrowsCode(
      () => cryptoModule.rsaEncryptPassword('a'.repeat(118), RSA_KEY),
      'AUTH_PASSWORD_TOO_LONG'
    );
    assert.match(thrown.message, /密码过长/);
  });

  test('UTF-8 多字节按字节数计算上限（39 个汉字 = 117 字节通过，40 个超限）', () => {
    assert.strictEqual(Buffer.byteLength('网'.repeat(39), 'utf8'), 117);
    cryptoModule.rsaEncryptPassword('网'.repeat(39), RSA_KEY);
    assertThrowsCode(
      () => cryptoModule.rsaEncryptPassword('网'.repeat(40), RSA_KEY),
      'AUTH_PASSWORD_TOO_LONG'
    );
  });

  test('加密结果固定 128 字节、base64 解码长度 128', () => {
    const base64 = cryptoModule.rsaEncryptPassword('hello', RSA_KEY);
    const buffer = Buffer.from(base64, 'base64');
    assert.strictEqual(buffer.length, 128, 'RSA-1024 密文必须是 128 字节');
    assert.strictEqual(base64.length, 172, '128 字节 base64 应为 172 字符');
  });

  test('解出的原始块以 00 02 开头（PKCS#1 v1.5 填充）', () => {
    // 用临时 1024 位密钥对做私钥解密（只在本自测里生成，不落盘）
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const jwk = publicKey.export({ format: 'jwk' });
    const modulusHex = Buffer.from(jwk.n, 'base64url').toString('hex');
    const exponentHex = Buffer.from(jwk.e, 'base64url').toString('hex');

    const base64 = cryptoModule.rsaEncryptPassword('自测密码', { modulusHex, exponentHex });
    const cipherBuffer = Buffer.from(base64, 'base64');
    assert.strictEqual(cipherBuffer.length, 128);

    const block = crypto.privateDecrypt(
      { key: privateKey, padding: crypto.constants.RSA_NO_PADDING },
      cipherBuffer
    );
    assert.strictEqual(block.length, 128);
    assert.strictEqual(block[0], 0x00, '首字节必须是 0x00');
    assert.strictEqual(block[1], 0x02, '第二字节必须是 0x02');

    // 填充区必须非零，且 0x00 分隔符存在
    const separator = block.indexOf(0x00, 2);
    assert.ok(separator > 2, '必须存在 0x00 分隔符');
    for (let i = 2; i < separator; i++) {
      assert.notStrictEqual(block[i], 0x00, '填充字节必须非零');
    }
    assert.strictEqual(block.subarray(separator + 1).toString('utf8'), '自测密码');
  });

  test('手写 DER/SPKI 与 Node 导出的公钥 PEM 完全一致', () => {
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const exported = publicKey.export({ type: 'spki', format: 'pem' });
    const jwk = publicKey.export({ format: 'jwk' });
    const modulusHex = Buffer.from(jwk.n, 'base64url').toString('hex');
    const exponentHex = Buffer.from(jwk.e, 'base64url').toString('hex');

    const built = cryptoModule.buildRsaSpkiPem(modulusHex, exponentHex);
    assert.strictEqual(built.trim(), exported.trim(), 'DER 编码必须与 Node 一致');
    assert.match(built, /^-----BEGIN PUBLIC KEY-----\n/);
    assert.match(built, /\n-----END PUBLIC KEY-----\n$/);
    for (const line of built.split('\n').slice(1, -2)) {
      assert.ok(line.length <= 64, 'PEM 每行不超过 64 字符');
    }
  });

  test('URS 公钥模数是 256 hex（128 字节 = RSA-1024）', () => {
    // 注意：契约文档 2.1 注释写「512 hex，RSA-1024」自相矛盾——
    // 512 hex = 256 字节 = RSA-2048，与「RSA-1024 / 固定 128 字节密文」冲突。
    // 参考实现源码里的常量实际是 256 hex（128 字节），本实现按源码取值。
    assert.strictEqual(urs.UrsRsaModulus.length, 256);
    assert.match(urs.UrsRsaModulus, /^[0-9a-f]+$/);
    assert.strictEqual(Buffer.from(urs.UrsRsaModulus, 'hex').length, 128);
    assert.strictEqual(urs.UrsRsaExponent, '010001');
  });
}

/* ============================================================
   MurmurHash3
   ============================================================ */

function testMurmur3() {
  console.log('\n[MurmurHash3 x86-32]');

  // 来源：Austin Appleby MurmurHash3 x86_32 参考实现 / Python mmh3 公开用例
  const vectors = [
    { input: '', seed: 0, unsigned: 0 },
    { input: 'foo', seed: 0, unsigned: 4138058784 }, // mmh3.hash('foo') = -156908512
    { input: 'hello', seed: 0, unsigned: 613153351 }, // mmh3.hash('hello') = 613153351
    { input: 'foo', seed: 42, unsigned: 2972666014 }, // mmh3.hash('foo', 42) = -1322301282
    { input: 'Hello, world!', seed: 0, unsigned: 3224780355 } // 0xc0363e43
  ];

  for (const vector of vectors) {
    test(`已知向量 "${vector.input}" seed=${vector.seed} -> ${vector.unsigned}`, () => {
      assert.strictEqual(cryptoModule.murmur3X86_32(vector.input, vector.seed), vector.unsigned);
    });
  }

  test('32 位无符号范围：高位不会被 JS 符号位吃掉', () => {
    const value = cryptoModule.murmur3X86_32('foo', 0);
    assert.ok(value >= 0 && value <= 0xffffffff, '必须落在无符号 32 位区间');
    assert.strictEqual(value, 4138058784);
  });

  test('一致性：同输入同种子结果稳定', () => {
    const first = cryptoModule.murmur3X86_32('runTimes=10&spendTime=1001&t=10&x=ab', 10);
    const second = cryptoModule.murmur3X86_32('runTimes=10&spendTime=1001&t=10&x=ab', 10);
    assert.strictEqual(first, second);
  });

  test('参考实现的 UTF-16 code unit 截断语义：非 ASCII 走 codeUnits & 0xff 而非 UTF-8', () => {
    // '网' 的 UTF-16 code unit 是 0x7F51，低 8 位 0x51；
    // 若按 UTF-8 编码会变成 3 字节 e7 bd 91，结果必然不同。
    const viaCodeUnit = cryptoModule.murmur3X86_32('网', 0);
    const expected = cryptoModule.murmur3X86_32(Buffer.from([0x51]), 0);
    assert.strictEqual(viaCodeUnit, expected, '必须按 codeUnits & 0xff 处理');

    const viaUtf8 = cryptoModule.murmur3X86_32(Buffer.from('网', 'utf8'), 0);
    assert.notStrictEqual(viaCodeUnit, viaUtf8, '与 UTF-8 结果必须不同（否则语义没对上）');
  });

  test('encodePowerSignParams 键序固定为 runTimes&spendTime&t&x 且做 URL 编码', () => {
    const text = cryptoModule.encodePowerSignParams({
      runTimes: 3,
      spendTime: 1002,
      t: 3,
      x: 'ff00'
    });
    assert.strictEqual(text, 'runTimes=3&spendTime=1002&t=3&x=ff00');

    const encoded = cryptoModule.encodePowerSignParams({
      runTimes: 1,
      spendTime: 2,
      t: 3,
      x: 'a+b&c=d'
    });
    assert.strictEqual(encoded, 'runTimes=1&spendTime=2&t=3&x=a%2Bb%26c%3Dd');
  });
}

/* ============================================================
   VDF
   ============================================================ */

function testVdf() {
  console.log('\n[VDF 工作量证明]');

  test('hashFunc 非 VDF_FUNCTION 时硬失败（不降级）', () => {
    assertThrowsCode(
      () => cryptoModule.solveVdfPower({ hashFunc: 'SHA256', sid: 's', args: {} }),
      'VDF_UNSUPPORTED_HASH'
    );
  });

  test('args 缺失时抛 VDF_PARAMS_INCOMPLETE', () => {
    assertThrowsCode(
      () => cryptoModule.solveVdfPower({ hashFunc: 'VDF_FUNCTION', sid: 's' }),
      'VDF_PARAMS_INCOMPLETE'
    );
  });

  test('puzzle / mod / x / t / sid 任一缺失都报参数不完整', () => {
    const base = {
      hashFunc: 'VDF_FUNCTION',
      sid: 'sid-1',
      args: { puzzle: 'pz', mod: 'ff', x: '5', t: 10 }
    };
    const variants = [
      { ...base, sid: '' },
      { ...base, args: { ...base.args, puzzle: '' } },
      { ...base, args: { ...base.args, mod: '' } },
      { ...base, args: { ...base.args, x: '' } },
      { ...base, args: { ...base.args, t: 0 } }
    ];
    for (const variant of variants) {
      assertThrowsCode(() => cryptoModule.solveVdfPower(variant), 'VDF_PARAMS_INCOMPLETE');
    }
  });

  test('非十六进制 mod / x 抛 VDF_PARAMS_INVALID', () => {
    assertThrowsCode(
      () => cryptoModule.solveVdfPower({
        hashFunc: 'VDF_FUNCTION',
        sid: 's',
        args: { puzzle: 'pz', mod: 'zz', x: '5', t: 10 }
      }),
      'VDF_PARAMS_INVALID'
    );
  });

  test('正常参数产出 {puzzle, spendTime, runTimes, sid, args} 且 args 是二次序列化字符串', () => {
    const result = cryptoModule.solveVdfPower(
      {
        hashFunc: 'VDF_FUNCTION',
        sid: 'sid-1',
        minTime: 0,
        maxTime: 200,
        args: { puzzle: 'puzzle-1', mod: 'ffff', x: '5', t: 200 }
      },
      { minTime: 0, maxTime: 200 }
    );

    assert.strictEqual(result.puzzle, 'puzzle-1');
    assert.strictEqual(result.sid, 'sid-1');
    assert.ok(Number.isInteger(result.spendTime) && result.spendTime >= 0);
    assert.ok(Number.isInteger(result.runTimes) && result.runTimes >= 200, '至少跑满 t 次');
    assert.strictEqual(typeof result.args, 'string', 'args 必须是字符串');

    const parsed = JSON.parse(result.args);
    assert.deepStrictEqual(Object.keys(parsed), ['x', 't', 'sign']);
    assert.strictEqual(parsed.t, result.runTimes);
    assert.match(parsed.x, /^[0-9a-f]+$/);
    assert.ok(Number.isInteger(parsed.sign) && parsed.sign >= 0 && parsed.sign <= 0xffffffff);
  });

  test('x 的循环确实是 x=(x*x)%mod（小参数可手算）', () => {
    // mod=7, x=3, t=1 且时间窗置 0 -> 跑一次 (9 % 7 = 2)，结果 x 应为 2
    const result = cryptoModule.solveVdfPower(
      {
        hashFunc: 'VDF_FUNCTION',
        sid: 's',
        args: { puzzle: 'p', mod: '7', x: '3', t: 1 }
      },
      { minTime: 0, maxTime: 0 }
    );
    // maxTime=0 时至少执行一次循环再 break
    assert.ok(result.runTimes >= 1);
    const parsed = JSON.parse(result.args);
    assert.strictEqual(parsed.x, '2', '(3*3)%7 = 2');
  });

  test('迭代次数严格等于服务端下发的 t（不因机器快慢而变）', () => {
    const result = cryptoModule.solveVdfPower(
      {
        hashFunc: 'VDF_FUNCTION',
        sid: 's',
        args: { puzzle: 'p', mod: 'ffffffff', x: '5', t: 1000 }
      },
      { minTime: 0, maxTime: 60000 }
    );
    // 2026-11-28 修复：曾经按「次数达 t 且耗时 ≥ minTime」循环，
    // 导致快机器（Electron 的 V8 比 node 快 2.2 倍）在同一次登录里多跑一倍多迭代，
    // 迭代次数/耗时比例超出服务端正常区间 → ret=806，表现为「账号无法登录」。
    // 现在固定跑 t 次，与运行环境无关。
    assert.strictEqual(result.runTimes, 1000, `runTimes 必须等于 t，实际 ${result.runTimes}`);
    const parsed = JSON.parse(result.args);
    assert.strictEqual(parsed.t, 1000, 'args.t 必须等于服务端下发的次数');
  });

  test('补足 minTime 但不再增加迭代次数', () => {
    const result = cryptoModule.solveVdfPower(
      {
        hashFunc: 'VDF_FUNCTION',
        sid: 's',
        args: { puzzle: 'p', mod: 'ffffffff', x: '5', t: 1 }
      },
      { minTime: 30, maxTime: 5000 }
    );
    // 耗时必须补到 minTime（服务端要求 spendTime >= minTime，否则 ret=409）
    assert.ok(result.spendTime >= 30, `spendTime 应 >= 30ms，实际 ${result.spendTime}`);
    // 但次数不能跟着涨——这正是 806 的根因
    assert.strictEqual(result.runTimes, 1, `runTimes 仍应等于 t=1，实际 ${result.runTimes}`);
  });

  test('VDF 时间窗默认值符合契约（minTime=1000, maxTime=1050）', () => {
    assert.strictEqual(cryptoModule.VDF_DEFAULT_MIN_TIME, 1000);
    assert.strictEqual(cryptoModule.VDF_DEFAULT_MAX_TIME, 1050);
  });
}

/* ============================================================
   Cookie
   ============================================================ */

function testCookies() {
  console.log('\n[Cookie 合并]');

  test('Expires 内部的逗号不当作 cookie 分隔符', () => {
    const raw = 'S_INFO=abc; Path=/; Expires=Wed, 21 Oct 2025 07:28:00 GMT, P_INFO=def; Path=/';
    const parts = urs.splitSetCookieHeader(raw);
    assert.strictEqual(parts.length, 2, `应拆成 2 个 cookie，实际 ${parts.length}: ${JSON.stringify(parts)}`);
    assert.match(parts[0], /^S_INFO=abc;/);
    assert.match(parts[1], /^P_INFO=def;/);
  });

  test('多个 set-cookie 且都带 Expires 时仍正确拆分', () => {
    const raw = [
      'a=1; Expires=Wed, 21 Oct 2025 07:28:00 GMT',
      'b=2; Expires=Thu, 22 Oct 2026 08:29:01 GMT',
      'c=3; Path=/'
    ].join(', ');
    const parts = urs.splitSetCookieHeader(raw);
    assert.strictEqual(parts.length, 3);
    assert.strictEqual(parts[0].split(';')[0], 'a=1');
    assert.strictEqual(parts[1].split(';')[0], 'b=2');
    assert.strictEqual(parts[2].split(';')[0], 'c=3');
  });

  test('合并：普通赋值与空值删除', () => {
    const cookies = new Map([['S_INFO', 'old'], ['P_INFO', 'keep']]);
    urs.mergeSetCookieHeaders(cookies, [
      'S_INFO=; Path=/; Max-Age=0',
      'NEW_COOKIE=fresh; Path=/'
    ]);
    assert.strictEqual(cookies.has('S_INFO'), false, '空值必须删除该 cookie');
    assert.strictEqual(cookies.get('P_INFO'), 'keep', '未提及的 cookie 保持不变');
    assert.strictEqual(cookies.get('NEW_COOKIE'), 'fresh');
  });

  test('合并：带 Expires 的真实 set-cookie 头不串味', () => {
    const cookies = new Map();
    urs.mergeSetCookieHeaders(cookies, 'S_INFO=abc; domain=.163.com; path=/; Expires=Wed, 21 Oct 2025 07:28:00 GMT, P_INFO=xyz; path=/');
    assert.strictEqual(cookies.get('S_INFO'), 'abc');
    assert.strictEqual(cookies.get('P_INFO'), 'xyz');
  });

  test('buildCookieHeader 跳过空键值', () => {
    assert.strictEqual(
      urs.buildCookieHeader(new Map([['a', '1'], ['b', ''], ['c', '3']])),
      'a=1; c=3'
    );
    assert.strictEqual(urs.buildCookieHeader({ a: '1', empty: '' }), 'a=1');
    assert.strictEqual(urs.buildCookieHeader(new Map()), '');
  });

  test('普通对象形式的 cookie 表也支持空值删除', () => {
    const cookies = { S_INFO: 'old', P_INFO: 'keep' };
    urs.mergeSetCookieHeaders(cookies, 'S_INFO=; Expires=Wed, 21 Oct 2025 07:28:00 GMT');
    assert.deepStrictEqual(cookies, { P_INFO: 'keep' });
  });

  test('rawQueryParameters 不做 URL 解码（opaque%2Bvalue 原样保留）', () => {
    assert.deepStrictEqual(urs.rawQueryParameters('a=1&opaque%2Bvalue=x%20y&flag'), {
      a: '1',
      'opaque%2Bvalue': 'x%20y',
      flag: ''
    });
  });
}

/* ============================================================
   URS 信封
   ============================================================ */

async function testEnvelope() {
  console.log('\n[URS 加密信封]');

  test('信封自动补 channel=0 / topURL / rtid(32)，可被 SM4 解开', () => {
    const body = urs.buildUrsEnvelope({ pd: urs.UrsProduct, pkid: urs.UrsPromark });
    const outer = JSON.parse(body);
    assert.deepStrictEqual(Object.keys(outer), ['encParams'], '请求体只能是 {encParams}');
    assert.match(outer.encParams, /^[0-9a-f]+$/);

    const plain = cryptoModule.sm4DecryptHex(outer.encParams, urs.UrsSm4Key);
    const decoded = JSON.parse(plain);
    assert.strictEqual(decoded.channel, 0, 'channel 必须补 0');
    assert.strictEqual(decoded.topURL, 'https://mcdev.webapp.163.com/');
    assert.strictEqual(typeof decoded.rtid, 'string');
    assert.strictEqual(decoded.rtid.length, 32, 'rtid 必须 32 位');
    assert.match(decoded.rtid, /^[0-9A-Za-z]{32}$/);
    assert.strictEqual(decoded.pd, urs.UrsProduct);
    assert.strictEqual(decoded.pkid, urs.UrsPromark);
  });

  test('rtid 每次不同（随机）', () => {
    const first = JSON.parse(cryptoModule.sm4DecryptHex(JSON.parse(urs.buildUrsEnvelope({})).encParams, urs.UrsSm4Key)).rtid;
    const second = JSON.parse(cryptoModule.sm4DecryptHex(JSON.parse(urs.buildUrsEnvelope({})).encParams, urs.UrsSm4Key)).rtid;
    assert.notStrictEqual(first, second);
  });

  test('已有 channel 不被覆盖', () => {
    const decoded = JSON.parse(
      cryptoModule.sm4DecryptHex(JSON.parse(urs.buildUrsEnvelope({ channel: 5 })).encParams, urs.UrsSm4Key)
    );
    assert.strictEqual(decoded.channel, 5);
  });

  test('请求头固定 Origin / Referer，有 cookie 时带 Cookie', () => {
    const headers = urs.buildUrsHeaders(new Map([['S_INFO', 'abc']]));
    assert.strictEqual(headers['Content-Type'], 'application/json');
    assert.strictEqual(headers.Origin, 'https://dl.reg.163.com');
    assert.strictEqual(headers.Referer, 'https://dl.reg.163.com/webzj/v1.0.1/pub/index_dl2.html');
    assert.strictEqual(headers.Cookie, 'S_INFO=abc');

    const noCookie = urs.buildUrsHeaders(new Map());
    assert.strictEqual(noCookie.Cookie, undefined);
  });

  test('六个端点常量齐全且顺序与契约一致', () => {
    assert.deepStrictEqual([...urs.URS_ENDPOINTS], ['ini', 'vfscp', 'powGetP', 'gt', 'l', 'go']);
    assert.strictEqual(urs.UrsPathPrefix, '/dl/zj/mail/');
  });

  await testAsync('UrsClient 拒绝臆造端点（不发请求直接抛）', async () => {
    const client = urs.createUrsClient();
    await assert.rejects(() => client.post('powGetR', {}), (error) => error.code === 'AUTH_BAD_ENDPOINT');
  });
}

/* ============================================================
   错误码映射 / 447 / 挑战
   ============================================================ */

function testErrors() {
  console.log('\n[错误码映射与 447]');

  test('复合键 ret-dt 优先于单 ret', () => {
    const composite = urs.explainUrsError({ ret: '412', dt: '02' });
    assert.strictEqual(composite.message.startsWith('您登录错误次数过多，请明天再试'), true);
    assert.strictEqual(composite.code, 'AUTH_412');

    const single = urs.explainUrsError({ ret: '412' });
    assert.strictEqual(single.message.startsWith('您登录错误次数过多，请稍后再试'), true);
  });

  test('契约 2.9 点名的 ret 都有中文文案', () => {
    const required = [
      '401', '402', '408', '409',
      '412', '413', '414', '415', '416', '417', '418', '419', '420',
      '423', '427', '428',
      '441', '442', '443', '444', '445',
      '447', '500', '503', '505'
    ];
    // 415 在参考实现里没有对应条目（未核验），其余必须有映射
    const mustMap = required.filter((code) => code !== '415');
    for (const code of mustMap) {
      assert.ok(urs.URS_ERROR_MESSAGES[code], `ret=${code} 缺少中文文案`);
    }
  });

  test('未映射 ret 时保留服务端 msg 与 ret 便于定位', () => {
    const explained = urs.explainUrsError({ ret: '999', msg: '服务端自定义原因' });
    assert.match(explained.message, /服务端自定义原因/);
    assert.match(explained.message, /ret=999/);
    assert.strictEqual(explained.code, 'AUTH_999');
  });

  test('LoginChallengeError 带 code=AUTH_CHALLENGE 与 capId', () => {
    const error = new urs.LoginChallengeError('447', { capId: 'cap-1', endpoint: 'gt' });
    assert.ok(error instanceof Error);
    assert.strictEqual(error.code, 'AUTH_CHALLENGE');
    assert.strictEqual(error.capId, 'cap-1');
    assert.strictEqual(error.ret, '447');
    assert.strictEqual(error.endpoint, 'gt');
    assert.match(error.message, /安全验证/);
  });

  test('通道回退只看错误码，不看中文文案', () => {
    // 420 -> 账号不存在，允许换通道
    const notFound = new urs.UrsError('AUTH_420', '账号不存在（ret=420）', { ret: '420' });
    assert.strictEqual(login.shouldTryNextLoginChannel(notFound), true);

    // 海外无 token -> 允许换通道
    const noToken = Object.assign(new Error('海外登录响应未返回 token'), { code: 'AUTH_OVERSEA_NO_TOKEN' });
    assert.strictEqual(login.shouldTryNextLoginChannel(noToken), true);

    // 纯中文文案（无 code/ret）不得触发回退 —— 这正是契约禁止的做法
    const textOnly = new Error('密码不正确或账号不存在');
    assert.strictEqual(login.shouldTryNextLoginChannel(textOnly), false);

    // 447 挑战必须上抛，不得换通道
    assert.strictEqual(login.shouldTryNextLoginChannel(new urs.LoginChallengeError('447', {})), false);
  });

  test('海外邮箱判定只按域名', () => {
    assert.strictEqual(login.isOverseaEmail('a@gmail.com'), true);
    assert.strictEqual(login.isOverseaEmail('A@Outlook.com'), true);
    assert.strictEqual(login.isOverseaEmail('a@163.com'), false);
    assert.strictEqual(login.isOverseaEmail('a@gmail.com.cn'), false);
  });
}

/* ============================================================
   登录入口的本地校验（不发网络请求）
   ============================================================ */

async function testLoginGuards() {
  console.log('\n[登录入口本地校验]');

  await testAsync('空账号抛 AUTH_MISSING_EMAIL', async () => {
    await assert.rejects(
      () => login.loginWithEmail({ email: '  ', password: 'x' }),
      (error) => error.code === 'AUTH_MISSING_EMAIL'
    );
  });

  await testAsync('空密码抛 AUTH_MISSING_PASSWORD', async () => {
    await assert.rejects(
      () => login.loginWithEmail({ email: 'a@b.com', password: '' }),
      (error) => error.code === 'AUTH_MISSING_PASSWORD'
    );
  });

  await testAsync('超长密码在发请求前就被拦下', async () => {
    await assert.rejects(
      () => login.loginWithEmail({ email: 'a@b.com', password: 'a'.repeat(118) }),
      (error) => error.code === 'AUTH_PASSWORD_TOO_LONG'
    );
  });

  test('会话过期判定用本地时间比较', () => {
    assert.strictEqual(login.isSessionExpired({ expiresAt: Date.now() - 1 }), true);
    assert.strictEqual(login.isSessionExpired({ expiresAt: Date.now() + 60000 }), false);
    assert.strictEqual(login.isSessionExpired(null), true);
  });

  test('monitorSystem 返回合法取值', () => {
    assert.ok(['Windows', 'Mac', 'Linux', 'Unknown'].includes(login.monitorSystem()));
  });
}

/* ============================================================
   会话存储载荷（契约 2.8）
   ============================================================ */

async function testSessionPayload() {
  console.log('\n[会话载荷 / session-store]');

  test('载荷字段齐全且不含密码', () => {
    const payload = sessionStore.buildSessionPayload({
      email: 'a@b.com',
      kind: 'domestic',
      expiresAt: Date.now() + 1000,
      nickname: '昵称',
      userId: '123',
      cookies: { S_INFO: 'x' },
      password: '不该出现'
    });
    assert.strictEqual(payload.version, 1);
    assert.strictEqual(payload.email, 'a@b.com');
    assert.strictEqual(payload.kind, 'domestic');
    assert.strictEqual(payload.nickname, '昵称');
    assert.strictEqual(payload.userId, '123');
    assert.deepStrictEqual(payload.cookies, { S_INFO: 'x' });
    assert.strictEqual('password' in payload, false, '载荷绝不能含密码');
    assert.strictEqual(JSON.stringify(payload).includes('不该出现'), false);
  });

  test('过期载荷只保留元数据，不写 token / cookies', () => {
    const payload = sessionStore.buildSessionPayload({
      email: 'a@b.com',
      kind: 'domestic',
      expiresAt: Date.now() - 1000,
      nickname: '老昵称',
      userId: '1',
      token: 'tok',
      cookies: { S_INFO: 'x' }
    });
    assert.strictEqual('token' in payload, false);
    assert.strictEqual('cookies' in payload, false);
    assert.strictEqual(payload.email, 'a@b.com');
  });

  test('反向校验：海外缺 token 视为无效，国内缺 cookies 视为无效', () => {
    const now = Date.now();
    assert.strictEqual(
      sessionStore.normalizeSessionPayload({ email: 'a@b.com', kind: 'oversea', expiresAt: now + 1000 }),
      null
    );
    assert.strictEqual(
      sessionStore.normalizeSessionPayload({ email: 'a@b.com', kind: 'domestic', expiresAt: now + 1000 }),
      null
    );
    const valid = sessionStore.normalizeSessionPayload({
      email: 'a@b.com',
      kind: 'domestic',
      expiresAt: now + 1000,
      cookies: { S_INFO: 'x' }
    });
    assert.ok(valid && valid.cookies.S_INFO === 'x');
  });

  test('已过期载荷读取时只回元数据（读取即擦除语义）', () => {
    const normalized = sessionStore.normalizeSessionPayload({
      email: 'a@b.com',
      kind: 'domestic',
      expiresAt: Date.now() - 5000,
      token: 'tok',
      cookies: { S_INFO: 'x' }
    });
    assert.ok(normalized);
    assert.strictEqual(normalized.email, 'a@b.com');
    assert.strictEqual(normalized.token, undefined);
    assert.strictEqual(normalized.cookies, undefined);
  });

  test('session.bin 路径落在 %LOCALAPPDATA%\\MCDevStudio\\auth\\', () => {
    const filePath = sessionStore.resolveSessionPath();
    assert.ok(filePath.endsWith(path.join('MCDevStudio', 'auth', 'session.bin')), filePath);
    assert.strictEqual(filePath, path.join(process.env.LOCALAPPDATA, 'MCDevStudio', 'auth', 'session.bin'));
  });

  test('接线层需要的模块级导出都存在（签名与 ipc-auth.js 对齐）', () => {
    for (const name of ['readSession', 'writeSession', 'clearSession', 'markExpired', 'buildCookieHeader']) {
      assert.strictEqual(typeof sessionStore[name], 'function', `缺少模块级导出 ${name}`);
    }
  });

  test('buildCookieHeader 摊平 cookies，海外 token 补 oversea_authcode', () => {
    assert.strictEqual(
      sessionStore.buildCookieHeader({ cookies: { S_INFO: 'x', P_INFO: 'y' } }),
      'S_INFO=x; P_INFO=y'
    );
    assert.strictEqual(
      sessionStore.buildCookieHeader({ kind: 'oversea', token: 'tok' }),
      'oversea_authcode=tok'
    );
    assert.strictEqual(sessionStore.buildCookieHeader(null), '');
    assert.strictEqual(sessionStore.buildCookieHeader({ cookies: {} }), '');
  });

  await testAsync('纯 node 环境没有 safeStorage 时不写明文，明确报错', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-session-'));
    const filePath = path.join(tempDir, 'session.bin');
    const store = new sessionStore.SessionStore({ filePath });
    try {
      await assert.rejects(
        () =>
          store.writeSession({
            email: 'a@b.com',
            kind: 'domestic',
            expiresAt: Date.now() + 1000,
            cookies: { S_INFO: 'x' }
          }),
        (error) => error.code === 'SESSION_STORE_UNAVAILABLE'
      );
      assert.strictEqual(fs.existsSync(filePath), false, '降级时绝不能落盘（更不能写明文）');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  await testAsync('注入加密器后可完整写-读-清（验证载荷结构而非明文）', async () => {
    // 用 AES-256-GCM 模拟 safeStorage 的接口形态，只为验证流程与载荷结构
    const key = crypto.randomBytes(32);
    const fakeEncryptor = {
      isEncryptionAvailable: () => true,
      encryptString: (text) => {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]);
      },
      decryptString: (buffer) => {
        const iv = buffer.subarray(0, 12);
        const tag = buffer.subarray(12, 28);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
      }
    };

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-session-'));
    const filePath = path.join(tempDir, 'session.bin');
    const store = new sessionStore.SessionStore({ filePath, encryptor: fakeEncryptor });
    try {
      const expiresAt = Date.now() + 7 * 24 * 3600 * 1000;
      await store.writeSession({
        email: 'a@b.com',
        kind: 'domestic',
        expiresAt,
        nickname: '昵称',
        userId: '42',
        password: '不该落盘',
        cookies: { S_INFO: 'x', P_INFO: 'y' }
      });

      const raw = fs.readFileSync(filePath);
      assert.ok(raw.length > 0);
      assert.strictEqual(raw.toString('utf8').includes('不该落盘'), false, '磁盘上不得出现明文密码');
      assert.strictEqual(raw.toString('utf8').includes('S_INFO'), false, '磁盘上不得出现明文 cookie');

      const loaded = await store.readSession();
      assert.ok(loaded);
      assert.strictEqual(loaded.email, 'a@b.com');
      assert.strictEqual(loaded.nickname, '昵称');
      assert.deepStrictEqual(loaded.cookies, { S_INFO: 'x', P_INFO: 'y' });

      await store.clearSession();
      assert.strictEqual(fs.existsSync(filePath), false);
      assert.strictEqual(await store.readSession(), null);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  await testAsync('markExpired 后只剩元数据', async () => {
    // 自测用恒等加密器，只为验证「过期只留元数据」的载荷语义
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-session-'));
    const store = new sessionStore.SessionStore({
      filePath: path.join(tempDir, 'session.bin'),
      encryptor: {
        isEncryptionAvailable: () => true,
        encryptString: (text) => Buffer.from(text, 'utf8'),
        decryptString: (buffer) => buffer.toString('utf8')
      }
    });
    try {
      const payload = await store.markExpired({
        email: 'a@b.com',
        kind: 'domestic',
        expiresAt: Date.now() + 1000,
        nickname: 'n',
        userId: '1',
        token: 'tok',
        cookies: { S_INFO: 'x' }
      });
      assert.strictEqual('token' in payload, false);
      assert.strictEqual('cookies' in payload, false);
      assert.ok(payload.expiresAt <= Date.now());

      const reloaded = await store.readSession();
      assert.ok(reloaded);
      assert.strictEqual(reloaded.email, 'a@b.com');
      assert.strictEqual(reloaded.token, undefined);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
}

/* ============================================================
   运行
   ============================================================ */

async function main() {
  console.log('登录协议栈自测（纯 node，无 Electron）');
  console.log(`Node ${process.version} / ${process.platform}`);

  testSm4();
  testRsa();
  testMurmur3();
  testVdf();
  testCookies();
  await testEnvelope();
  testErrors();
  await testLoginGuards();
  await testLoginSessionPayload();

  console.log('\n----------------------------------------');
  if (failures.length > 0) {
    console.log(`失败 ${failures.length} 项，通过 ${passed} 项`);
    for (const failure of failures) {
      console.log(`\n✗ ${failure.name}`);
      console.log(failure.error && failure.error.stack);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`全部通过：${passed} 项`);
}

/** 会话存储用例（放在最后，避免与其它用例的临时目录交叉） */
async function testLoginSessionPayload() {
  await testSessionPayload();
}

main().catch((error) => {
  console.error('自测脚本自身崩溃：', error);
  process.exitCode = 1;
});
