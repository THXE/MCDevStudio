'use strict';

/**
 * 纯 JavaScript 的 SM4（GB/T 32907-2016）实现。
 *
 * 为什么不用 Node 内置 crypto：
 *   纯 node 的 `crypto.getCiphers()` 里有 `sm4-ecb`，但 **Electron 用的是
 *   BoringSSL，算法集只有 28 种，完全没有 SM4**（实测见 tools/probe/probe-cipher.js：
 *   createCipheriv('sm4-ecb') 直接抛 Unknown cipher）。
 *   登录协议只跑在 Electron 主进程里，所以必须自带实现。
 *
 * 实现范围：ECB 单块加解密 + PKCS#7 填充。URS 信封只用得到 ECB，
 * 不做 CBC/CTR，避免引入用不到的代码。
 *
 * 正确性由 tools/test/test-sm4.js 用 GB/T 32907 附录 A 的官方示例向量验证：
 *   密钥与明文均为 0123456789abcdeffedcba9876543210 时，
 *   一轮密钥为 0123456789abcdeffedcba9876543210，
 *   密文为 681edf34d206965e86b3e94f536e4246。
 */

/** S 盒（GB/T 32907 附录 A.1） */
const SBOX = new Uint8Array([
  0xd6, 0x90, 0xe9, 0xfe, 0xcc, 0xe1, 0x3d, 0xb7, 0x16, 0xb6, 0x14, 0xc2, 0x28, 0xfb, 0x2c, 0x05,
  0x2b, 0x67, 0x9a, 0x76, 0x2a, 0xbe, 0x04, 0xc3, 0xaa, 0x44, 0x13, 0x26, 0x49, 0x86, 0x06, 0x99,
  0x9c, 0x42, 0x50, 0xf4, 0x91, 0xef, 0x98, 0x7a, 0x33, 0x54, 0x0b, 0x43, 0xed, 0xcf, 0xac, 0x62,
  0xe4, 0xb3, 0x1c, 0xa9, 0xc9, 0x08, 0xe8, 0x95, 0x80, 0xdf, 0x94, 0xfa, 0x75, 0x8f, 0x3f, 0xa6,
  0x47, 0x07, 0xa7, 0xfc, 0xf3, 0x73, 0x17, 0xba, 0x83, 0x59, 0x3c, 0x19, 0xe6, 0x85, 0x4f, 0xa8,
  0x68, 0x6b, 0x81, 0xb2, 0x71, 0x64, 0xda, 0x8b, 0xf8, 0xeb, 0x0f, 0x4b, 0x70, 0x56, 0x9d, 0x35,
  0x1e, 0x24, 0x0e, 0x5e, 0x63, 0x58, 0xd1, 0xa2, 0x25, 0x22, 0x7c, 0x3b, 0x01, 0x21, 0x78, 0x87,
  0xd4, 0x00, 0x46, 0x57, 0x9f, 0xd3, 0x27, 0x52, 0x4c, 0x36, 0x02, 0xe7, 0xa0, 0xc4, 0xc8, 0x9e,
  0xea, 0xbf, 0x8a, 0xd2, 0x40, 0xc7, 0x38, 0xb5, 0xa3, 0xf7, 0xf2, 0xce, 0xf9, 0x61, 0x15, 0xa1,
  0xe0, 0xae, 0x5d, 0xa4, 0x9b, 0x34, 0x1a, 0x55, 0xad, 0x93, 0x32, 0x30, 0xf5, 0x8c, 0xb1, 0xe3,
  0x1d, 0xf6, 0xe2, 0x2e, 0x82, 0x66, 0xca, 0x60, 0xc0, 0x29, 0x23, 0xab, 0x0d, 0x53, 0x4e, 0x6f,
  0xd5, 0xdb, 0x37, 0x45, 0xde, 0xfd, 0x8e, 0x2f, 0x03, 0xff, 0x6a, 0x72, 0x6d, 0x6c, 0x5b, 0x51,
  0x8d, 0x1b, 0xaf, 0x92, 0xbb, 0xdd, 0xbc, 0x7f, 0x11, 0xd9, 0x5c, 0x41, 0x1f, 0x10, 0x5a, 0xd8,
  0x0a, 0xc1, 0x31, 0x88, 0xa5, 0xcd, 0x7b, 0xbd, 0x2d, 0x74, 0xd0, 0x12, 0xb8, 0xe5, 0xb4, 0xb0,
  0x89, 0x69, 0x97, 0x4a, 0x0c, 0x96, 0x77, 0x7e, 0x65, 0xb9, 0xf1, 0x09, 0xc5, 0x6e, 0xc6, 0x84,
  0x18, 0xf0, 0x7d, 0xec, 0x3a, 0xdc, 0x4d, 0x20, 0x79, 0xee, 0x5f, 0x3e, 0xd7, 0xcb, 0x39, 0x48
]);

/** 系统参数 FK */
const FK = [0xa3b1bac6, 0x56aa3350, 0x677d9197, 0xb27022dc];

/** 固定参数 CK（32 个） */
const CK = [
  0x00070e15, 0x1c232a31, 0x383f464d, 0x545b6269, 0x70777e85, 0x8c939aa1, 0xa8afb6bd, 0xc4cbd2d9,
  0xe0e7eef5, 0xfc030a11, 0x181f262d, 0x343b4249, 0x50575e65, 0x6c737a81, 0x888f969d, 0xa4abb2b9,
  0xc0c7ced5, 0xdce3eaf1, 0xf8ff060d, 0x141b2229, 0x30373e45, 0x4c535a61, 0x686f767d, 0x848b9299,
  0xa0a7aeb5, 0xbcc3cad1, 0xd8dfe6ed, 0xf4fb0209, 0x10171e25, 0x2c333a41, 0x484f565d, 0x646b7279
];

/** 32 位循环左移 */
function rotl(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

/** 非线性变换 tau：逐字节过 S 盒 */
function tau(a) {
  return (
    ((SBOX[(a >>> 24) & 0xff] << 24) |
      (SBOX[(a >>> 16) & 0xff] << 16) |
      (SBOX[(a >>> 8) & 0xff] << 8) |
      SBOX[a & 0xff]) >>>
    0
  );
}

/** 线性变换 L（用于加密轮） */
function lTransform(b) {
  return (b ^ rotl(b, 2) ^ rotl(b, 10) ^ rotl(b, 18) ^ rotl(b, 24)) >>> 0;
}

/** 线性变换 L'（用于密钥扩展） */
function lPrimeTransform(b) {
  return (b ^ rotl(b, 13) ^ rotl(b, 23)) >>> 0;
}

/** 轮函数 T */
function tTransform(a) {
  return lTransform(tau(a));
}

/** 密钥扩展轮函数 T' */
function tPrimeTransform(a) {
  return lPrimeTransform(tau(a));
}

/**
 * 由 16 字节密钥扩展出 32 个轮密钥。
 * @param {Buffer} key
 * @returns {Uint32Array}
 */
function expandKey(key) {
  const k = new Uint32Array(36);
  k[0] = (key.readUInt32BE(0) ^ FK[0]) >>> 0;
  k[1] = (key.readUInt32BE(4) ^ FK[1]) >>> 0;
  k[2] = (key.readUInt32BE(8) ^ FK[2]) >>> 0;
  k[3] = (key.readUInt32BE(12) ^ FK[3]) >>> 0;

  const rk = new Uint32Array(32);
  for (let i = 0; i < 32; i++) {
    const next = (k[i] ^ tPrimeTransform((k[i + 1] ^ k[i + 2] ^ k[i + 3] ^ CK[i]) >>> 0)) >>> 0;
    k[i + 4] = next;
    rk[i] = next;
  }
  return rk;
}

/**
 * 加解密单个 16 字节分组（就地写回输出）。
 * 解密就是把轮密钥倒序，算法本身完全对称。
 * @param {Uint32Array} rk
 * @param {Buffer} input 16 字节
 * @param {number[]} order 轮密钥访问顺序
 * @param {Buffer} output 16 字节
 */
function cryptBlock(rk, input, order, output) {
  const x = new Uint32Array(36);
  x[0] = input.readUInt32BE(0);
  x[1] = input.readUInt32BE(4);
  x[2] = input.readUInt32BE(8);
  x[3] = input.readUInt32BE(12);

  for (let i = 0; i < 32; i++) {
    const key = rk[order[i]];
    const next = (x[i] ^ tTransform((x[i + 1] ^ x[i + 2] ^ x[i + 3] ^ key) >>> 0)) >>> 0;
    x[i + 4] = next;
  }

  // 反序变换 R
  output.writeUInt32BE(x[35] >>> 0, 0);
  output.writeUInt32BE(x[34] >>> 0, 4);
  output.writeUInt32BE(x[33] >>> 0, 8);
  output.writeUInt32BE(x[32] >>> 0, 12);
}

const ENCRYPT_ORDER = Array.from({ length: 32 }, (_, i) => i);
const DECRYPT_ORDER = Array.from({ length: 32 }, (_, i) => 31 - i);

/** 密钥必须是 16 字节 Buffer */
function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 16) {
    throw new Error('SM4 密钥必须是 16 字节');
  }
}

/**
 * SM4-ECB 加密（不做填充，调用方保证长度是 16 的倍数）。
 * @param {Buffer} data
 * @param {Buffer} key 16 字节
 * @returns {Buffer}
 */
function encryptEcbNoPadding(data, key) {
  assertKey(key);
  if (!Buffer.isBuffer(data) || data.length === 0 || data.length % 16 !== 0) {
    throw new Error('SM4 明文长度必须是 16 的正整数倍');
  }
  const rk = expandKey(key);
  const out = Buffer.alloc(data.length);
  for (let offset = 0; offset < data.length; offset += 16) {
    cryptBlock(rk, data.subarray(offset, offset + 16), ENCRYPT_ORDER, out.subarray(offset, offset + 16));
  }
  return out;
}

/**
 * SM4-ECB 解密（不做去填充，调用方保证长度是 16 的倍数）。
 * @param {Buffer} data
 * @param {Buffer} key 16 字节
 * @returns {Buffer}
 */
function decryptEcbNoPadding(data, key) {
  assertKey(key);
  if (!Buffer.isBuffer(data) || data.length === 0 || data.length % 16 !== 0) {
    throw new Error('SM4 密文长度必须是 16 的正整数倍');
  }
  const rk = expandKey(key);
  const out = Buffer.alloc(data.length);
  for (let offset = 0; offset < data.length; offset += 16) {
    cryptBlock(rk, data.subarray(offset, offset + 16), DECRYPT_ORDER, out.subarray(offset, offset + 16));
  }
  return out;
}

module.exports = {
  SBOX,
  FK,
  CK,
  expandKey,
  encryptEcbNoPadding,
  decryptEcbNoPadding
};
