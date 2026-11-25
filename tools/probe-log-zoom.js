/* 校验 Ctrl +/- 缩放：字号、上限下限、复位、持久化、滚动补偿 */
(async () => {
  const consoleEl = document.getElementById('console');
  const area = consoleEl.querySelector('.log-text');
  const hint = document.getElementById('zoomLevel');

  const frame = () => new Promise((r) => requestAnimationFrame(r));

  const size = () => parseFloat(getComputedStyle(consoleEl).fontSize);
  const textSize = () => (area ? parseFloat(getComputedStyle(area).fontSize) : null);
  const varValue = () =>
    getComputedStyle(document.documentElement).getPropertyValue('--log-font-size').trim();

  const key = async (k, opts = {}) => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: k,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
        ...opts
      })
    );
    await frame();
    await frame();
  };

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // 复位到默认
  await key('0');
  await wait(40);
  const initial = { console: size(), text: textSize(), hint: hint.textContent, variable: varValue() };

  // 放大 3 次
  await key('=');
  await key('=');
  await key('=');
  const zoomed = { console: size(), text: textSize(), hint: hint.textContent, variable: varValue() };

  // 缩小 1 次
  await key('-');
  const afterMinus = { console: size(), hint: hint.textContent };

  // 缩到下限
  for (let i = 0; i < 40; i += 1) await key('-');
  const atMin = { console: size(), hint: hint.textContent };

  // 放到上限
  for (let i = 0; i < 60; i += 1) await key('=');
  const atMax = { console: size(), hint: hint.textContent };

  // Ctrl+Shift+= 也应放大（多数键盘 + 需 Shift）
  await key('0');
  await key('=', { shiftKey: true });
  const shiftPlus = { console: size(), hint: hint.textContent };

  // 数字键盘 Add / Subtract
  await key('0');
  await key('Add');
  const numpadAdd = { console: size(), hint: hint.textContent };
  await key('Subtract');
  const numpadSub = { console: size(), hint: hint.textContent };

  // 无 Ctrl 时不应缩放
  await key('0');
  await wait(40);
  const beforePlain = size();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', bubbles: true }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', bubbles: true }));
  await frame();
  const afterPlain = size();

  // 复位并检查持久化
  await key('=');
  await key('=');
  const beforeReload = size();
  const stored = window.localStorage.getItem('mcdev.logFontSize');

  // 滚动补偿：验证缩放后仍贴近底部
  consoleEl.scrollTop = consoleEl.scrollHeight;
  await frame();
  await key('=');
  await wait(40);
  const distanceAfterZoom =
    consoleEl.scrollHeight - consoleEl.scrollTop - consoleEl.clientHeight;

  await key('0');

  return {
    initial,
    zoomed,
    afterMinus,
    atMin,
    atMax,
    checks: {
      zooms: zoomed.console > initial.console,
      // 正文与容器字号同步
      textMatchesContainer: zoomed.text === zoomed.console,
      // 变量被正确写入
      variableUpdated: zoomed.variable === `${zoomed.console}px`,
      // 提示文字同步
      hintUpdated: zoomed.hint === `${zoomed.console}px`,
      minusWorks: afterMinus.console === zoomed.console - 1,
      clampsMin: atMin.console === 12,
      clampsMax: atMax.console === 28,
      shiftPlusWorks: shiftPlus.console === 13,
      numpadWorks: numpadAdd.console === 13 && numpadSub.console === 12,
      plainKeysIgnored: beforePlain === afterPlain,
      persists: stored === String(Math.round(beforeReload)),
      // 缩放后保持贴底
      keepsBottom: distanceAfterZoom <= 2
    }
  };
})();
