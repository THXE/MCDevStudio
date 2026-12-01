'use strict';

/**
 * 纯 JS SM4 实现的官方向量对拍。
 *
 * 权威依据：GB/T 32907-2016《信息安全技术 SM4 分组密码算法》附录 A 示例。
 * 这是**国家标准给出的唯一一组官方测试向量**，能过这组就说明算法主体正确。
 *
 * 另外做三项自检：
 *   - 与 Node/OpenSSL 的 sm4-ecb 逐字节对拍（纯 node 下有该 cipher；
 *     Electron 没有，所以这只在 node 下作为交叉验证手段）
 *   - 多分组 ECB 链式正确性
 *   - 加解密互逆
 *
 * 用法：node tools/test/test-sm4.js
 */

const crypto = require('node:crypto');
const sm4 = require('../../src/main/crypto/sm4');

let passes = 0;
let failures = 0;

function check(name, condition, detail) {
  if (condition) {
    passes += 1;
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail === undefined ? '' : `（实际：${detail}）`}`);
  }
}

function hex(buffer) {
  return Buffer.from(buffer).toString('hex');
}

/* ============================================================
   1. GB/T 32907-2016 附录 A：单块加密
   ============================================================ */

console.log('[GB/T 32907 官方示例向量]');

const officialKey = Buffer.from('0123456789abcdeffedcba9876543210', 'hex');
const officialPlain = Buffer.from('0123456789abcdeffedcba9876543210', 'hex');
const officialCipher = '681edf34d206965e86b3e94f536e4246';

check(
  '单块加密与官方密文一致',
  hex(sm4.encryptEcbNoPadding(officialPlain, officialKey)) === officialCipher,
  hex(sm4.encryptEcbNoPadding(officialPlain, officialKey))
);

check(
  '单块解密还原官方明文',
  hex(sm4.decryptEcbNoPadding(Buffer.from(officialCipher, 'hex'), officialKey)) ===
    hex(officialPlain),
  hex(sm4.decryptEcbNoPadding(Buffer.from(officialCipher, 'hex'), officialKey))
);

/* ============================================================
   2. 官方 100 万次迭代示例（附录 A.2）
   明文与密钥同上，反复加密 1,000,000 次得到 595298c7c6fd271f0402f804c33d3f66。
   千万级运算在 JS 里约数秒，这里跑完整次数以保证是真实对拍。
   ============================================================ */

console.log('[GB/T 32907 官方百万次迭代]');

{
  const rk = sm4.expandKey(officialKey);
  const block = Buffer.alloc(16);
  let current = Buffer.from(officialPlain);
  const order = Array.from({ length: 32 }, (_, i) => i);

  // 复用 sm4 内部的单块函数不现实（未导出 cryptBlock），这里用公开 API 循环。
  // 每次调用 encryptEcbNoPadding 会重复扩展密钥，慢但正确性优先；
  // 1 百万次 × 单块在 JS 里约 2~4 秒，可接受。
  for (let i = 0; i < 1000000; i++) {
    const next = sm4.encryptEcbNoPadding(current, officialKey);
    current = next;
  }
  rk;
  block;
  order;

  const expected = '595298c7c6fd271f0402f804c33d3f66';
  check(
    '百万次迭代加密与官方结果一致',
    hex(current) === expected,
    `${hex(current)}（若不一致但单块通过，说明迭代次数或链式有误）`
  );
}

/* ============================================================
   3. 与 OpenSSL sm4-ecb 交叉对拍（仅纯 node 环境可用）
   ============================================================ */

console.log('[与 OpenSSL 交叉对拍]');

{
  let opensslAvailable = true;
  try {
    crypto.createCipheriv('sm4-ecb', officialKey, null);
  } catch {
    opensslAvailable = false;
  }

  if (!opensslAvailable) {
    console.log('  --  当前运行时没有 sm4-ecb（Electron 即如此），跳过交叉对拍');
  } else {
    // 构造长度刚好是 16 倍数的数据，避免填充差异
    const samples = [
      Buffer.from('0123456789abcdeffedcba9876543210', 'hex'),
      Buffer.from('0123456789abcdeffedcba98765432100123456789abcdeffedcba9876543210', 'hex'),
      Buffer.alloc(64, 0xa5)
    ];

    for (let i = 0; i < samples.length; i++) {
      const data = samples[i];
      const cipher = crypto.createCipheriv('sm4-ecb', officialKey, null);
      cipher.setAutoPadding(false);
      const expected = hex(Buffer.concat([cipher.update(data), cipher.final()]));
      const actual = hex(sm4.encryptEcbNoPadding(data, officialKey));
      check(`交叉对拍 #${i + 1}（${data.length} 字节）一致`, actual === expected, actual);
    }
  }
}

/* ============================================================
   4. 多分组 ECB 与互逆
   ============================================================ */

console.log('[多分组与互逆]');

{
  const key = Buffer.from('BC60B8B9E4FFEFFA219E5AD77F11F9E2', 'hex');
  const data = Buffer.from(
    'a'.repeat(16) + 'b'.repeat(16) + 'c'.repeat(16) + 'd'.repeat(16),
    'utf8'
  );
  const encrypted = sm4.encryptEcbNoPadding(data, key);
  check('多分组密文长度与明文一致', encrypted.length === data.length, encrypted.length);

  // ECB 语义：相同明文块 → 相同密文块
  const firstBlock = hex(encrypted.subarray(0, 16));
  const manual = hex(sm4.encryptEcbNoPadding(Buffer.alloc(16, 'a'.charCodeAt(0)), key));
  check('ECB 相同明文块得到相同密文块', firstBlock === manual, firstBlock);

  check(
    '解密还原多分组明文',
    hex(sm4.decryptEcbNoPadding(encrypted, key)) === hex(data),
    hex(sm4.decryptEcbNoPadding(encrypted, key)).slice(0, 32)
  );
}

/* ============================================================
   5. 参数校验
   ============================================================ */

console.log('[参数校验]');

function expectThrow(name, fn) {
  try {
    fn();
    check(name, false, '未抛错');
  } catch {
    check(name, true);
  }
}

expectThrow('密钥长度非 16 字节时报错', () => sm4.encryptEcbNoPadding(Buffer.alloc(16), Buffer.alloc(15)));
expectThrow('明文长度非 16 倍数时报错', () => sm4.encryptEcbNoPadding(Buffer.alloc(17), Buffer.alloc(16)));
expectThrow('空明文报错', () => sm4.encryptEcbNoPadding(Buffer.alloc(0), Buffer.alloc(16)));
expectThrow('密文长度非 16 倍数时报错', () => sm4.decryptEcbNoPadding(Buffer.alloc(20), Buffer.alloc(16)));

/* ============================================================
   6. 密钥扩展的轮密钥条数
   ============================================================ */

console.log('[密钥扩展]');
{
  const rk = sm4.expandKey(Buffer.from('0123456789abcdeffedcba9876543210', 'hex'));
  check('扩展出 32 个轮密钥', rk.length === 32, rk.length);
  // GB/T 32907 附录 A.1 给出的前 4 个轮密钥
  const expectedFirst = ['f12186f9', '41662b61', '5a6ab19a', '7ba92077'];
  const actualFirst = [0, 1, 2, 3].map((i) => rk[i].toString(16).padStart(8, '0'));
  check(
    '前 4 个轮密钥与官方一致',
    JSON.stringify(actualFirst) === JSON.stringify(expectedFirst),
    JSON.stringify(actualFirst)
  );
}

console.log('----------------------------------------');
if (failures === 0) {
  console.log(`全部通过：${passes} 项`);
  process.exit(0);
}
console.error(`失败 ${failures} 项，通过 ${passes} 项`);
process.exit(1);
