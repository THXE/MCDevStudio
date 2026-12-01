/* 前端探针：热重载按键「任意单键」录入与落盘（在真实渲染进程中跑） */
(async () => {
  const out = { ok: false, issues: [] };
  const fail = (message) => out.issues.push(message);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const button = document.querySelector('#setReloadKey');
  if (!button) {
    return { ok: false, issues: ['缺少 #setReloadKey'] };
  }

  /** 模拟一次真实按键（捕获态下 window 上挂了 capture 级 keydown） */
  const press = (init) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ...init
    });
    // KeyboardEvent 构造器不接受 keyCode，需要显式定义
    if (init.keyCode !== undefined) {
      Object.defineProperty(event, 'keyCode', { value: init.keyCode });
    }
    window.dispatchEvent(event);
    return event;
  };

  const enterCapture = async () => {
    button.click();
    await sleep(30);
    return button.classList.contains('capturing');
  };

  // 1. 进入捕获态
  if (!(await enterCapture())) {
    fail('点击后未进入捕获态');
  }
  out.capturePlaceholder = button.textContent;

  // 2. 录制一个非 F 键：R（键码 82）
  press({ key: 'r', keyCode: 82, code: 'KeyR' });
  await sleep(150);
  out.afterR = { label: button.textContent, capturing: button.classList.contains('capturing') };
  if (out.afterR.capturing) fail('录入 R 后未退出捕获态');
  if (out.afterR.label !== 'R') fail(`录制 R 后标签应为 R，实际 ${out.afterR.label}`);

  // 3. 落盘校验：内核里读回来必须是 82
  try {
    const cfg = await window.mcdev.invoke('core.config.get', {});
    out.persistedR = cfg.hotReloadKey;
    if (cfg.hotReloadKey !== 82) fail(`R 未落盘，内核里是 ${cfg.hotReloadKey}`);
  } catch (error) {
    fail(`读配置失败：${error.message}`);
  }

  // 4. 开测弹窗引导文案要同步
  out.mtLead = (document.querySelector('#mtLead') || {}).textContent;
  if (!/热重载按键 R/.test(out.mtLead || '')) {
    fail(`开测弹窗文案未同步：${out.mtLead}`);
  }

  // 5. 录制长标签键：Page Down（34），并检查按钮不溢出容器
  await enterCapture();
  press({ key: 'PageDown', keyCode: 34, code: 'PageDown' });
  await sleep(150);
  out.afterPageDown = button.textContent;
  if (out.afterPageDown !== 'Page Down') {
    fail(`录制 Page Down 后标签异常：${out.afterPageDown}`);
  }
  const btnRect = button.getBoundingClientRect();
  const row = button.closest('.setting-row');
  const rowRect = row ? row.getBoundingClientRect() : null;
  out.fits = rowRect ? btnRect.right <= rowRect.right + 0.5 && btnRect.width <= 148.5 : null;
  if (out.fits === false) fail('长标签按键按钮溢出设置行');

  // 6. 组合键必须被拒，且给出原因
  await enterCapture();
  press({ key: 'r', keyCode: 82, code: 'KeyR', ctrlKey: true });
  await sleep(80);
  out.afterCombo = { text: button.textContent, capturing: button.classList.contains('capturing') };
  if (out.afterCombo.text !== '按单键，不支持组合键') {
    fail(`组合键提示异常：${out.afterCombo.text}`);
  }
  if (!out.afterCombo.capturing) fail('组合键被拒后应仍留在捕获态');

  // 7. 修饰键本身必须被拒
  press({ key: 'Shift', keyCode: 16, code: 'ShiftLeft', shiftKey: true });
  await sleep(80);
  out.afterShift = button.textContent;
  if (out.afterShift !== '按单键，不支持组合键') {
    fail(`修饰键提示异常：${out.afterShift}`);
  }

  // 8. Esc 取消，且不改动已保存的键
  press({ key: 'Escape', keyCode: 27, code: 'Escape' });
  await sleep(120);
  out.afterEscape = { text: button.textContent, capturing: button.classList.contains('capturing') };
  if (out.afterEscape.capturing) fail('Esc 未退出捕获态');
  if (out.afterEscape.text !== 'Page Down') {
    fail(`Esc 取消后应恢复原标签，实际 ${out.afterEscape.text}`);
  }

  // 9. 恢复原值，不污染用户设置
  try {
    await window.mcdev.invoke('core.config.set', { config: { hotReloadKey: 119 } });
    await window.mcdev.invoke('core.config.set', { config: { hotReloadKey: out.originalKey } });
  } catch {
    /* 忽略 */
  }

  out.ok = out.issues.length === 0;
  return out;
})();
