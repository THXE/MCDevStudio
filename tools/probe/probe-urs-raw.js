'use strict';

/**
 * URS 原始响应探针（纯 Node 运行，不开窗口）。
 *
 * 目的：看清每个端点的**原始返回体**，判定协议层是否被服务端接受。
 *
 * 判据：
 *   - 若返回里出现「解密失败 / encParams 非法 / 参数缺失」类错误 → 协议实现有问题
 *   - 若返回业务码（账号不存在、密码错误、风控等）→ 协议层已通过，实现可信
 *
 * 用法：node tools/probe/probe-urs-raw.js [账号] [密码]
 *   不带参数时用随机假账号，只会得到业务错误，不会产生任何真实登录。
 */

const urs = require('../../src/main/auth/urs');
const crypto = require('../../src/main/crypto/crypto');

const email = process.argv[2] || `mcdevstudio-probe-${Date.now()}@163.com`;
const password = process.argv[3] || 'Not-A-Real-Password-5f2b';

function show(label, value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  console.log(`\n[${label}] ${text}`);
}

(async () => {
  console.log('探针账号：', email);
  console.log('说明：这是假账号，期望得到业务错误而非协议错误。\n');

  const client = urs.createUrsClient();

  // ① ini —— 验证 SM4 信封与三字段
  let init;
  try {
    init = await client.post('ini', {
      pd: urs.UrsProduct,
      pkid: urs.UrsPromark,
      pkht: urs.MCDevHost
    });
    show('ini 成功', init);
  } catch (error) {
    show('ini 失败', `${error.code || ''} ${error.message}`);
    if (error.ret) console.log('   ret =', error.ret, ' dt =', error.dt);
    return;
  }

  console.log('  → capFlag =', init.capFlag, ' capId =', init.capId);

  // ② powGetP —— 取 VDF 参数
  let powerData = null;
  try {
    const p = await client.post('powGetP', {
      pd: urs.UrsProduct,
      pkid: urs.UrsPromark,
      un: email
    });
    show('powGetP 成功', p);

    const info = p && p.pVInfo;
    if (info && info.needCheck && info.hashFunc === 'VDF_FUNCTION') {
      console.log(
        `  → VDF 参数：t=${info.args && info.args.t}, minTime=${info.minTime}, maxTime=${info.maxTime}`
      );
      const started = Date.now();
      powerData = crypto.solveVdfPower(info);
      console.log(
        `  → VDF 求解完成：runTimes=${powerData.runTimes}, spendTime=${powerData.spendTime}ms, 实际耗时=${Date.now() - started}ms`
      );
    } else {
      console.log('  → 本次不需要 VDF 校验');
    }
  } catch (error) {
    show('powGetP 失败', `${error.code || ''} ${error.message}`);
  }

  // ③ gt —— 一次性票据
  let tk = null;
  try {
    const t = await client.post('gt', {
      un: email,
      pkid: urs.UrsPromark,
      pd: urs.UrsProduct
    });
    tk = t.tk;
    show('gt 成功', { tk: tk ? `${String(tk).slice(0, 8)}…（${String(tk).length} 位）` : null });
  } catch (error) {
    show('gt 失败', `${error.code || ''} ${error.message}`);
  }

  if (!tk) {
    console.log('\n结论：拿不到票据，后续步骤无法进行。');
    return;
  }

  // ④ l —— 提交登录（假账号，必失败；关键看错误类型）
  try {
    const result = await client.post('l', {
      un: email,
      pw: crypto.rsaEncryptPassword(password, {
        modulusHex: urs.UrsRsaModulus,
        exponentHex: urs.UrsRsaExponent
      }),
      pd: urs.UrsProduct,
      l: 0,
      d: 10,
      t: Date.now(),
      pkid: urs.UrsPromark,
      domains: '',
      tk,
      pwdKeyUp: 0,
      ...(powerData ? { pVParam: powerData } : {})
    });
    show('l 意外成功', result);
  } catch (error) {
    show('l 失败（预期）', `${error.code || ''} ${error.message}`);
    if (error.ret !== undefined) {
      console.log('   ret =', error.ret, ' dt =', error.dt);
      if (error.serverMessage) console.log('   服务端原文 =', error.serverMessage);
      if (error.raw) console.log('   完整响应 =', JSON.stringify(error.raw));
    }
  }

  console.log('\n判读方法：');
  console.log('  · 出现 ret=420 / 806 / 413 等业务码 → 协议层（SM4/RSA/VDF/信封）已被服务端接受');
  console.log('  · 出现「解密」「encParams」「参数」类错误 → 协议实现需要修');
})().catch((error) => {
  console.error('探针异常：', error);
  process.exit(1);
});
