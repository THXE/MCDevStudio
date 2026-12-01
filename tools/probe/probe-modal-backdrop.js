'use strict';

/**
 * 遮罩点击不关闭弹窗的验证（走真实打开路径）。
 *
 * 上一版探针用 `overlay.hidden = false` 打开，虽然能验证「不会被关掉」，
 * 但更严谨的做法是走真实 openOverlay 链路，确保栈状态也正常。
 *
 * 用法：node node_modules\electron\cli.js . --eval=home --eval-file=probe-modal-backdrop.js
 */

(async () => {
  await new Promise((resolve) => setTimeout(resolve, 2000));

  /** 在遮罩角落按一次鼠标（落在遮罩本身，不是弹窗内容） */
  const clickBackdrop = (overlay) => {
    const options = {
      bubbles: true,
      cancelable: true,
      clientX: 2,
      clientY: 2
    };
    overlay.dispatchEvent(new MouseEvent('mousedown', options));
    overlay.dispatchEvent(new MouseEvent('mouseup', options));
    overlay.dispatchEvent(new MouseEvent('click', options));
  };

  const testable = [
    'modal-newproject',
    'modal-importproject',
    'modal-download',
    'modal-login'
  ];
  const results = [];

  for (const id of testable) {
    const overlay = document.getElementById(id);
    if (!overlay) continue;

    window.MC_TEST(id);
    await new Promise((r) => setTimeout(r, 200));
    if (overlay.hidden) {
      results.push({ id, opened: false });
      continue;
    }

    clickBackdrop(overlay);
    await new Promise((r) => setTimeout(r, 150));

    const stillOpen = !overlay.hidden;

    // 确认 Esc 仍能关闭（证明弹窗没被卡死）
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    );
    await new Promise((r) => setTimeout(r, 150));
    const escWorks = overlay.hidden === true;

    if (!escWorks) overlay.hidden = true;

    results.push({ id, opened: true, backdropKeepsOpen: stillOpen, escWorks });
    await new Promise((r) => setTimeout(r, 60));
  }

  const opened = results.filter((r) => r.opened);
  return {
    results,
    allBackdropBlocked: opened.every((r) => r.backdropKeepsOpen === true),
    allEscStillWorks: opened.every((r) => r.escWorks === true)
  };
})();
