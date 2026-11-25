/* 模拟真实拖拽：派发 pointerdown → pointermove → pointerup，检查按钮是否跟随 */
(async () => {
  const app = document.getElementById('app');
  const resizer = document.getElementById('sidebarResizer');
  const sidebar = document.querySelector('.sidebar');
  const item = document.querySelector('.nav-item');

  const snap = () => ({
    sidebarW: +sidebar.getBoundingClientRect().width.toFixed(1),
    itemW: +item.getBoundingClientRect().width.toFixed(1),
    itemH: +item.getBoundingClientRect().height.toFixed(1)
  });

  const rect = resizer.getBoundingClientRect();
  const startX = rect.left + rect.width / 2;

  const fire = (type, clientX) => {
    resizer.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY: rect.top + 100,
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        buttons: 1
      })
    );
  };

  const before = snap();

  // 按下
  fire('pointerdown', startX);
  const afterDown = { resizingClass: app.classList.contains('resizing') };

  // 拖到 +84px
  window.dispatchEvent(
    new PointerEvent('pointermove', {
      bubbles: true,
      clientX: startX + 84,
      clientY: rect.top + 100,
      pointerId: 1,
      pointerType: 'mouse',
      buttons: 1
    })
  );
  const during = snap();

  // 松开
  window.dispatchEvent(
    new PointerEvent('pointerup', {
      bubbles: true,
      clientX: startX + 84,
      clientY: rect.top + 100,
      pointerId: 1,
      pointerType: 'mouse',
      button: 0
    })
  );
  const afterUp = { resizingClass: app.classList.contains('resizing') };

  const final = snap();

  return {
    before,
    afterDown,
    during,
    afterUp,
    final,
    // 拖拽中按钮是否仍与侧边栏等宽
    fillsDuring: Math.abs(during.itemW - during.sidebarW) < 1,
    // 宽度是否随拖拽增长
    grew: during.sidebarW > before.sidebarW,
    // 松手后保持
    persisted: Math.abs(final.sidebarW - during.sidebarW) < 1,
    // 松手后按钮仍填满
    fillsAfter: Math.abs(final.itemW - final.sidebarW) < 1
  };
})();
