'use strict';

/**
 * 探针：确认 Electron 运行时到底有没有 SM4 与中国国密算法的 cipher。
 *
 * 背景：架构曾假设「Node 内置 crypto 支持 sm4-ecb」。纯 node 下确实支持，
 * 但 Electron 用的是 BoringSSL，算法集与 OpenSSL 不同。必须以 Electron
 * 运行时为准验证，否则登录会在 Unknown cipher 处直接失败。
 *
 * 用法：node node_modules\electron\cli.js tools\probe-cipher.js
 */

const { app } = require('electron');

app.whenReady().then(() => {
  const crypto = require('node:crypto');

  const all = crypto.getCiphers();
  const report = {
    node: process.versions.node,
    electron: process.versions.electron,
    openssl: process.versions.openssl,
    total: all.length,
    sm4: all.filter((name) => /sm4/i.test(name)),
    hasSm4: all.some((name) => /sm4/i.test(name)),
    hasSm3: all.filter((name) => /sm3/i.test(name)),
    // 对照：AES-128-ECB 必然存在，用来确认 cipher 机制本身可用
    aes128ecb: all.includes('aes-128-ecb'),
    // 国密常用的 ecb 变体
    ecbSample: all.filter((name) => /ecb/.test(name)).slice(0, 12)
  };

  // 实测能不能真的建出 SM4 与 AES 的 cipher
  const tryCipher = (name) => {
    try {
      crypto.createCipheriv(name, Buffer.alloc(16), null);
      return 'ok';
    } catch (error) {
      return `fail: ${error.message}`;
    }
  };
  report.trySm4Ecb = tryCipher('sm4-ecb');
  report.trySm4EcbLower = tryCipher('SM4-ECB');
  report.tryAes128Ecb = tryCipher('aes-128-ecb');

  console.log('CIPHER_PROBE ' + JSON.stringify(report, null, 2) + '\nCIPHER_PROBE_END');
  app.exit(0);
});
