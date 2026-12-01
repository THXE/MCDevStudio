'use strict';

/**
 * 登录协议用到的密码学原语（纯函数，不持有任何状态）。
 *
 * 实现契约：docs/登录与下载.md 第二节（2.4 密码 RSA、2.5 VDF 工作量证明）
 * 证据来源：.temp/mcdev_income/lib/core/login_service.dart（参考实现源码直读）
 *
 * 设计边界：
 *   - 本文件只管算法，不写端点、不写常量、不碰网络；
 *     URS 的 SM4 密钥与 RSA 公钥在 urs.js 里，由调用方显式传入。
 *   - **SM4 用本仓库自带的纯 JS 实现（./sm4.js）**。不能用 Node 内置的
 *     'sm4-ecb'：纯 node 有该 cipher，但 Electron 用的 BoringSSL 完全没有
 *     SM4（实测 createCipheriv('sm4-ecb') 抛 Unknown cipher，见
 *     tools/probe/probe-cipher.js），而登录协议只跑在 Electron 主进程里。
 *   - RSA 只做 PKCS#1 v1.5 公钥加密，DER/SPKI 手写编码，不引第三方库。
 *
 * 未核验项：
 *   - MurmurHash3 与 VDF 的「服务端是否真按此校验」只能靠真实登录验证，
 *     本项目按参考实现逐字节移植，见各函数注释。
 */

const crypto = require('node:crypto');
const sm4 = require('./sm4');

/** SM4 分组长度（字节） */
const SM4_BLOCK_BYTES = 16;

/** RSA-1024 模长（字节） */
const RSA_KEY_BYTES = 128;

/** PKCS#1 v1.5 单块最大明文长度：128 - 11 = 117 字节 */
const RSA_MAX_PLAINTEXT_BYTES = RSA_KEY_BYTES - 11;

/** VDF 必须匹配的哈希算法名 */
const VDF_HASH_FUNC = 'VDF_FUNCTION';

/** VDF 默认时间窗（毫秒） */
const VDF_DEFAULT_MIN_TIME = 1000;
const VDF_DEFAULT_MAX_TIME = 1050;

/**
 * 构造带 code 的协议错误。
 * 各模块错误码统一用「大类_细节」：CRYPTO_* / VDF_* / AUTH_*。
 */
function createProtocolError(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

/* ============================================================
   MD5
   ============================================================ */

/**
 * 计算 MD5，返回小写 hex。
 * 下载链路的 CDN 签名与文件校验复用此函数（见契约 3.6 / 3.8）。
 * @param {string|Buffer} input
 * @returns {string}
 */
function md5Hex(input) {
  return crypto.createHash('md5').update(input).digest('hex').toLowerCase();
}

/* ============================================================
   SM4 / ECB / PKCS#7
   ============================================================ */

/** 校验并解析 SM4 密钥（32 位 hex = 16 字节） */
function normalizeSm4Key(keyHex) {
  if (typeof keyHex !== 'string' || !/^[0-9a-fA-F]{32}$/.test(keyHex)) {
    throw createProtocolError('CRYPTO_BAD_SM4_KEY', 'SM4 密钥必须是 16 字节（32 位十六进制）');
  }
  return Buffer.from(keyHex, 'hex');
}

/**
 * PKCS#7 填充。
 * 长度恰好为 16 的倍数时补满一整块（16 字节），这是 PKCS#7 的强制语义，
 * 也是参考实现 `padding = 16 - data.length % 16` 的行为。
 * @param {Buffer} data
 * @returns {Buffer}
 */
function pkcs7Pad(data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const padLength = SM4_BLOCK_BYTES - (buffer.length % SM4_BLOCK_BYTES);
  return Buffer.concat([buffer, Buffer.alloc(padLength, padLength)]);
}

/**
 * 去掉 PKCS#7 填充，填充不合法即硬失败（不静默返回残缺数据）。
 * @param {Buffer} padded
 * @returns {Buffer}
 */
function pkcs7Unpad(padded) {
  if (!Buffer.isBuffer(padded) || padded.length === 0 || padded.length % SM4_BLOCK_BYTES !== 0) {
    throw createProtocolError('CRYPTO_BAD_PADDING', 'SM4 密文长度不是 16 的整数倍');
  }
  const padLength = padded[padded.length - 1];
  if (padLength < 1 || padLength > SM4_BLOCK_BYTES) {
    throw createProtocolError('CRYPTO_BAD_PADDING', 'SM4 明文填充长度非法');
  }
  for (let i = padded.length - padLength; i < padded.length; i++) {
    if (padded[i] !== padLength) {
      throw createProtocolError('CRYPTO_BAD_PADDING', 'SM4 明文填充内容非法');
    }
  }
  return padded.subarray(0, padded.length - padLength);
}

/** SM4 加密 Buffer，返回小写 hex（自动 PKCS#7 填充） */
function sm4EncryptBufferHex(data, keyHex) {
  const key = normalizeSm4Key(keyHex);
  const plain = pkcs7Pad(Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'));
  const encrypted = sm4.encryptEcbNoPadding(plain, key);
  return encrypted.toString('hex').toLowerCase();
}

/** SM4 解密小写/大写 hex，返回 Buffer（去 PKCS#7 填充后） */
function sm4DecryptBufferHex(cipherHex, keyHex) {
  const key = normalizeSm4Key(keyHex);
  if (typeof cipherHex !== 'string' || !/^[0-9a-fA-F]+$/.test(cipherHex) || cipherHex.length % 2 !== 0) {
    throw createProtocolError('CRYPTO_BAD_SM4_CIPHER', 'SM4 密文必须是偶数长度的十六进制串');
  }
  const decoded = Buffer.from(cipherHex, 'hex');
  if (decoded.length === 0 || decoded.length % SM4_BLOCK_BYTES !== 0) {
    throw createProtocolError('CRYPTO_BAD_SM4_CIPHER', 'SM4 密文长度必须是 16 字节的整数倍');
  }
  const padded = sm4.decryptEcbNoPadding(decoded, key);
  return pkcs7Unpad(padded);
}

/**
 * SM4/ECB/PKCS7 加密 UTF-8 文本，返回全小写 hex。
 * 契约 2.2：URS 信封的 encParams 就是这个值。
 * @param {string} plainText
 * @param {string} keyHex
 * @returns {string}
 */
function sm4EncryptHex(plainText, keyHex) {
  return sm4EncryptBufferHex(Buffer.from(String(plainText), 'utf8'), keyHex);
}

/**
 * SM4/ECB/PKCS7 解密 hex，按 UTF-8 还原文本。
 * 仅用于自测与排障（真实响应不加密），因此文本解码失败即抛错。
 * @param {string} cipherHex
 * @param {string} keyHex
 * @returns {string}
 */
function sm4DecryptHex(cipherHex, keyHex) {
  return sm4DecryptBufferHex(cipherHex, keyHex).toString('utf8');
}

/* ============================================================
   RSA-1024 / PKCS#1 v1.5
   ============================================================ */

/** DER 长度字段编码 */
function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** 组装一个 DER TLV */
function derTlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

/** DER INTEGER：去掉多余前导零，最高位为 1 时补 0x00（正整数编码） */
function derIntegerFromHex(hex) {
  let text = String(hex || '').replace(/^0x/i, '').trim();
  if (!/^[0-9a-fA-F]+$/.test(text)) {
    throw createProtocolError('CRYPTO_BAD_RSA_KEY', 'RSA 公钥参数必须是十六进制串');
  }
  if (text.length % 2 !== 0) text = '0' + text;
  let bytes = Buffer.from(text, 'hex');
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0x00) start++;
  bytes = bytes.subarray(start);
  if (bytes.length === 0) bytes = Buffer.from([0x00]);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
  return derTlv(0x02, bytes);
}

/** OID 1.2.840.113549.1.1.1（rsaEncryption），已按 DER 编码 */
const RSA_ENCRYPTION_OID = Buffer.from('06092a864886f70d010101', 'hex');

/** PEM 每行 base64 字符数 */
const PEM_LINE_WIDTH = 64;

/** 已构造的 SPKI PEM 缓存：modulus 是静态常量，登录时只算一次 */
const spkiPemCache = new Map();

/**
 * 由 modulus + exponent 构造 SubjectPublicKeyInfo PEM。
 *
 * DER 结构（契约 2.4）：
 *   SEQUENCE {
 *     SEQUENCE { OID rsaEncryption, NULL }
 *     BIT STRING { SEQUENCE { INTEGER modulus, INTEGER exponent } }
 *   }
 *
 * @param {string} modulusHex
 * @param {string} exponentHex
 * @returns {string} PEM 文本
 */
function buildRsaSpkiPem(modulusHex, exponentHex) {
  const cacheKey = `${String(modulusHex).toLowerCase()}:${String(exponentHex).toLowerCase()}`;
  const cached = spkiPemCache.get(cacheKey);
  if (cached) return cached;

  const algorithm = derTlv(0x30, Buffer.concat([
    RSA_ENCRYPTION_OID,
    // NULL
    Buffer.from('0500', 'hex')
  ]));
  const rsaPublicKey = derTlv(0x30, Buffer.concat([
    derIntegerFromHex(modulusHex),
    derIntegerFromHex(exponentHex)
  ]));
  // BIT STRING：首个字节 0x00 表示「无未使用位」
  const subjectPublicKey = derTlv(0x03, Buffer.concat([Buffer.from([0x00]), rsaPublicKey]));
  const spki = derTlv(0x30, Buffer.concat([algorithm, subjectPublicKey]));

  const base64 = spki.toString('base64');
  const lines = [];
  for (let offset = 0; offset < base64.length; offset += PEM_LINE_WIDTH) {
    lines.push(base64.slice(offset, offset + PEM_LINE_WIDTH));
  }
  const pem = `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n`;
  spkiPemCache.set(cacheKey, pem);
  return pem;
}

/**
 * 密码 RSA 加密（契约 2.4）。
 *
 * 预处理只有 UTF-8，无哈希无盐；PKCS#1 v1.5 填充交给 Node（publicEncrypt 默认即
 * RSA_PKCS1_PADDING），不自己拼填充；结果固定 128 字节，转 base64。
 *
 * @param {string} password 明文密码（UTF-8）
 * @param {{modulusHex: string, exponentHex: string}} key
 * @returns {string} base64 密文
 */
function rsaEncryptPassword(password, key) {
  const modulusHex = key && key.modulusHex;
  const exponentHex = key && key.exponentHex;
  if (!modulusHex || !exponentHex) {
    throw createProtocolError('CRYPTO_MISSING_RSA_KEY', '缺少 RSA 公钥参数，无法加密密码');
  }
  const plain = Buffer.from(String(password == null ? '' : password), 'utf8');
  if (plain.length > RSA_MAX_PLAINTEXT_BYTES) {
    // 契约 2.4：上限 117 字节，超出报「密码过长」
    throw createProtocolError('AUTH_PASSWORD_TOO_LONG', '密码过长，无法完成网易登录加密', {
      byteLength: plain.length,
      limitBytes: RSA_MAX_PLAINTEXT_BYTES
    });
  }

  const pem = buildRsaSpkiPem(modulusHex, exponentHex);
  const encrypted = crypto.publicEncrypt(
    { key: pem, padding: crypto.constants.RSA_PKCS1_PADDING },
    plain
  );
  if (encrypted.length !== RSA_KEY_BYTES) {
    // 理论上不可能：写出来是为了让「公钥不是 1024 位」立刻暴露，而不是静默送错密文
    throw createProtocolError('CRYPTO_BAD_RSA_OUTPUT', `RSA 密文长度异常（${encrypted.length} 字节）`);
  }
  return encrypted.toString('base64');
}

/* ============================================================
   MurmurHash3 x86-32
   ============================================================ */

/**
 * 把字符串转换成参考实现使用的「字节序列」。
 *
 * 参考实现 `_powSign` 里是 `key.codeUnits`，即 UTF-16 code unit 序列，
 * 再逐个 `& 0xff` 截断到低 8 位。这不是 UTF-8，非 ASCII 字符会丢高位。
 * 该行为看起来像移植副作用，但为了让签名与服务端/参考实现完全一致，
 * 这里刻意复刻，不做「修正」。
 *
 * @param {string} text
 * @returns {Buffer}
 */
function toPowerSignBytes(text) {
  const source = String(text);
  const bytes = Buffer.alloc(source.length);
  for (let i = 0; i < source.length; i++) {
    bytes[i] = source.charCodeAt(i) & 0xff;
  }
  return bytes;
}

/**
 * MurmurHash3 x86-32（Austin Appleby 参考算法）。
 *
 * 块常量 0xcc9e2d51 / 0x1b873593，尾部用 0x85ebca6b / 0xc2b2ae35 混淆；
 * 返回值按无符号 32 位返回（与参考实现 `_u32` 的语义一致，签名会以正数进 JSON）。
 *
 * @param {string|Buffer} input 字符串按 UTF-16 code unit 截断处理；Buffer 按原字节
 * @param {number} seed 种子，VDF 签名里传循环次数
 * @returns {number} 0 ~ 4294967295
 */
function murmur3X86_32(input, seed = 0) {
  const bytes = Buffer.isBuffer(input) ? input : toPowerSignBytes(input);
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;

  let h1 = seed >>> 0;
  const blockBytes = bytes.length - (bytes.length & 3);

  for (let offset = 0; offset < blockBytes; offset += 4) {
    let k1 = (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
    k1 = Math.imul(k1, c1) >>> 0;
    k1 = ((k1 << 15) | (k1 >>> 17)) >>> 0;
    k1 = Math.imul(k1, c2) >>> 0;

    h1 = (h1 ^ k1) >>> 0;
    h1 = ((h1 << 13) | (h1 >>> 19)) >>> 0;
    h1 = (Math.imul(h1, 5) + 0xe6546b64) >>> 0;
  }

  const remainder = bytes.length & 3;
  let tail = 0;
  if (remainder >= 3) tail ^= bytes[blockBytes + 2] << 16;
  if (remainder >= 2) tail ^= bytes[blockBytes + 1] << 8;
  if (remainder >= 1) {
    tail ^= bytes[blockBytes];
    tail = Math.imul(tail >>> 0, c1) >>> 0;
    tail = ((tail << 15) | (tail >>> 17)) >>> 0;
    tail = Math.imul(tail, c2) >>> 0;
    h1 = (h1 ^ tail) >>> 0;
  }

  h1 = (h1 ^ bytes.length) >>> 0;
  h1 = (h1 ^ (h1 >>> 16)) >>> 0;
  h1 = Math.imul(h1, 0x85ebca6b) >>> 0;
  h1 = (h1 ^ (h1 >>> 13)) >>> 0;
  h1 = Math.imul(h1, 0xc2b2ae35) >>> 0;
  h1 = (h1 ^ (h1 >>> 16)) >>> 0;
  return h1 >>> 0;
}

/* ============================================================
   VDF 工作量证明（契约 2.5）
   ============================================================ */

/**
 * 签名原文，键序固定为 runTimes & spendTime & t & x（顺序敏感）。
 * @param {{runTimes:number, spendTime:number, t:number, x:string}} values
 * @returns {string}
 */
function encodePowerSignParams(values) {
  return ['runTimes', 'spendTime', 't', 'x']
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(values[key]))}`)
    .join('&');
}

/** 宽松取整：参考实现用 `_intFromDynamic`，服务端可能下发字符串 */
function intFromUnknown(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10);
  return 0;
}

/** 宽松取串，null/undefined 归一为空串 */
function stringFromUnknown(value) {
  return value == null ? '' : String(value);
}

/**
 * 同步睡眠。
 *
 * 为什么不用 `await new Promise(setTimeout)`：`solveVdfPower` 是同步 API，
 * 调用方（login.js）按同步方式使用它，改成异步会波及整条调用链。
 * VDF 补时只在登录时发生一次、最多约 1 秒，用忙等 + Atomics.wait 是划算的。
 *
 * `Atomics.wait` 需要 SharedArrayBuffer；不可用时退回忙等，
 * 虽然费 CPU，但只持续约 1 秒且只在登录时发生。
 */
const sleepBuffer = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(ms) {
  const duration = Math.max(0, Math.floor(ms));
  if (duration === 0) return;
  if (sleepBuffer) {
    try {
      Atomics.wait(sleepBuffer, 0, 0, duration);
      return;
    } catch {
      /* 环境不支持时退回忙等 */
    }
  }
  const until = Date.now() + duration;
  while (Date.now() < until) {
    /* 忙等：仅在补足 minTime 时使用，最多约 1 秒 */
  }
}

/**
 * 解析时间窗参数：显式覆盖值 > 服务端下发 > 默认值。
 * 注意不能写成 `intFromUnknown(x) || DEFAULT`，否则 0（自测里合法的窗口）会被吞成默认值。
 * @param {number|undefined} override
 * @param {*} fromServer
 * @param {number} fallback
 * @returns {number}
 */
function resolveTimeWindow(override, fromServer, fallback) {
  if (override != null) return Number(override);
  const parsed = intFromUnknown(fromServer);
  return parsed > 0 ? parsed : fallback;
}

/**
 * 求解 URS 的 VDF 工作量证明。
 *
 * 规则（契约 2.5，逐条对齐参考实现 login_service.dart:505-563）：
 *   1. 只有 hashFunc === 'VDF_FUNCTION' 才执行，否则硬失败（不降级）；
 *   2. args.puzzle / mod / x / t 与 pVInfo.sid 任一缺失即硬失败；
 *   3. mod、x 按十六进制解析为 BigInt，循环 x = (x * x) % mod；
 *   4. 退出：次数达 t 且耗时 ≥ minTime；耗时 > maxTime 立即 break；
 *   5. 签名原文键序固定，seed = 实际循环次数；
 *   6. args 是二次序列化后的 JSON 字符串。
 *
 * @param {object} info powGetP 返回的 pVInfo
 * @param {{minTime?:number, maxTime?:number}} [options] 仅自测需要覆盖时间窗
 * @returns {{puzzle:string, spendTime:number, runTimes:number, sid:string, args:string}}
 */
function solveVdfPower(info, options = {}) {
  if (!info || typeof info !== 'object') {
    throw createProtocolError('VDF_PARAMS_INCOMPLETE', '网易登录安全验证参数缺失');
  }
  const hashFunc = stringFromUnknown(info.hashFunc);
  if (hashFunc !== VDF_HASH_FUNC) {
    throw createProtocolError('VDF_UNSUPPORTED_HASH', `网易登录要求暂未支持的安全验证：${hashFunc || 'unknown'}`);
  }

  const args = info.args;
  if (!args || typeof args !== 'object') {
    throw createProtocolError('VDF_PARAMS_INCOMPLETE', '网易登录安全验证参数缺失');
  }

  const puzzle = stringFromUnknown(args.puzzle);
  const modulusHex = stringFromUnknown(args.mod);
  const xHex = stringFromUnknown(args.x);
  const iterations = intFromUnknown(args.t);
  const sid = stringFromUnknown(info.sid);
  if (!puzzle || !modulusHex || !xHex || iterations <= 0 || !sid) {
    throw createProtocolError('VDF_PARAMS_INCOMPLETE', '网易登录安全验证参数不完整');
  }
  if (!/^[0-9a-fA-F]+$/.test(modulusHex) || !/^[0-9a-fA-F]+$/.test(xHex)) {
    throw createProtocolError('VDF_PARAMS_INVALID', '网易登录安全验证参数格式非法');
  }

  let modulus;
  let x;
  try {
    modulus = BigInt(`0x${modulusHex}`);
    x = BigInt(`0x${xHex}`);
  } catch {
    throw createProtocolError('VDF_PARAMS_INVALID', '网易登录安全验证参数格式非法');
  }
  if (modulus <= 1n) {
    throw createProtocolError('VDF_PARAMS_INVALID', '网易登录安全验证模数非法');
  }

  const minTime = resolveTimeWindow(options.minTime, info.minTime, VDF_DEFAULT_MIN_TIME);
  const maxTime = resolveTimeWindow(options.maxTime, info.maxTime, VDF_DEFAULT_MAX_TIME);

  // ── 迭代次数与耗时的确定（实测结论，2026-11-28）──
  //
  // 参考实现用「次数达 t 且耗时 ≥ minTime」循环，这个写法在本项目会失败：
  //   Electron 主进程的 V8 比纯 node 快约 2.2 倍（实测 650 万次/秒 vs 310 万次/秒），
  //   同样等到 minTime=1000ms 时 Electron 多跑了一倍多迭代，
  //   「迭代次数/耗时」的比例落在服务端正常区间外 → ret=806（表现为登录失败）。
  //
  // 服务端校验规则（逐条实测）：
  //   1. 按 pVParam.runTimes **独立重算 x** 并比对 → 伪造次数得 ret=409；
  //   2. spendTime < minTime 判失败（实测 spendTime=12 得 ret=409）；
  //   3. spendTime > maxTime 判失败（实测 spendTime=1200 > maxTime=1050 得 ret=803）；
  //   4. 次数与耗时的比例异常 → ret=806。
  //
  // 正确的组合：**迭代恰好 t 次**（次数由服务端指定，x 必然自洽），
  // **再等到 minTime** 才返回（满足最低耗时），但不在这段时间里继续迭代。
  // 这样 runTimes = t 恒定、spendTime ≈ minTime，两个量都与客户端快慢无关。
  //
  // 等待用同步忙等 + sleep 混合：太短的 sleep 精度不够，所以直接轮询到点。
  const startedAt = Date.now();
  let count = 0;
  for (; count < iterations; count += 1) {
    x = (x * x) % modulus;
  }

  // 补足最低耗时，但**不增加迭代次数**（保持 runTimes = t）
  let now = Date.now();
  while (now - startedAt < minTime) {
    const remain = minTime - (now - startedAt);
    if (remain > 5) {
      sleepSync(remain - 2);
    }
    now = Date.now();
  }

  const spendTime = Math.min(now - startedAt, maxTime);

  const resultHex = x.toString(16);
  const sign = murmur3X86_32(
    encodePowerSignParams({ runTimes: count, spendTime, t: count, x: resultHex }),
    count
  );

  return {
    puzzle,
    spendTime,
    runTimes: count,
    sid,
    // 注意：args 是字符串，会被当作 l 的一个字段再被外层 SM4 加密
    args: JSON.stringify({ x: resultHex, t: count, sign })
  };
}

module.exports = {
  SM4_BLOCK_BYTES,
  RSA_KEY_BYTES,
  RSA_MAX_PLAINTEXT_BYTES,
  VDF_HASH_FUNC,
  VDF_DEFAULT_MIN_TIME,
  VDF_DEFAULT_MAX_TIME,
  createProtocolError,
  md5Hex,
  pkcs7Pad,
  pkcs7Unpad,
  sm4EncryptBufferHex,
  sm4DecryptBufferHex,
  sm4EncryptHex,
  sm4DecryptHex,
  buildRsaSpkiPem,
  rsaEncryptPassword,
  toPowerSignBytes,
  murmur3X86_32,
  encodePowerSignParams,
  solveVdfPower
};
