'use strict';

/**
 * 前端按钮在「准备阶段取消」后的恢复验证。
 *
 * 用户症状：点取消后按钮变灰、退不出来。
 * 这里直接走界面按钮（等清单就绪后再点），验证取消后按钮是否恢复可点。
 *
 * 用法：node node_modules\electron\cli.js . --eval=auth --eval-file=probe-cancel-ui.js
 */

(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(1500);

  const status = await window.mcdev.auth.status();
  if (status.state !== 'signed') return { error: '未登录' };

  const events = [];
  const off = window.mcdev.download.onProgress((p) => events.push(p.stage));

  // 打开弹窗并**等清单真的就绪**（否则按钮是禁用的，点了没用）
  window.MC_TEST('modal-download');
  const deadline = Date.now() + 20000;
  let ready = false;
  while (Date.now() < deadline) {
    await sleep(500);
    const btn = document.getElementById('btnStartDownload');
    const select = document.getElementById('mdVersion');
    const notice = document.getElementById('mdNotice');
    if (
      btn &&
      !btn.hasAttribute('aria-disabled') &&
      select &&
      select.options.length > 0 &&
      notice &&
      notice.classList.contains('hidden')
    ) {
      ready = true;
      break;
    }
  }

  const btn = document.getElementById('btnStartDownload');
  const snap = (label) => ({
    label,
    btnText: btn.textContent.trim(),
    btnDisabled: btn.hasAttribute('aria-disabled'),
    events: events.length,
    lastStage: events.length ? events[events.length - 1] : null
  });

  const beforeStart = snap('清单就绪');

  // 点开始
  btn.click();
  await sleep(1200);
  const afterStart = snap('开始后 1.2s');

  // 点取消（此时按钮应为「取消下载」）
  const clickedCancel = btn.textContent.trim() === '取消下载';
  if (clickedCancel) btn.click();

  const after = [];
  for (let i = 0; i < 6; i += 1) {
    await sleep(1000);
    after.push(snap(`取消后 ${i + 1}s`));
  }

  off();

  const last = after[after.length - 1];
  return {
    catalogReady: ready,
    beforeStart,
    afterStart,
    clickedCancel,
    after,
    sawCancelled: events.includes('cancelled'),
    buttonRecovered: last.btnText === '开始下载' && last.btnDisabled === false
  };
})();
