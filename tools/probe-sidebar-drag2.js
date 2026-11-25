/* 逐步诊断拖拽：每一步读取 CSS 变量与按钮宽度 */
(async () => {
  const log = [];
  const root = document.documentElement;
  const sidebar = document.querySelector('.sidebar');
  const item = document.querySelector('.nav-item');
  const resizer = document.getElementById('sidebarResizer');

  const snap = (tag) => {
    log.push({
      tag,
      varW: root.style.getPropertyValue('--sidebar-w').trim(),
      computed: getComputedStyle(root).getPropertyValue('--sidebar-w').trim(),
      sidebarW: +sidebar.getBoundingClientRect().width.toFixed(1),
      itemW: +item.getBoundingClientRect().width.toFixed(1),
      resizing: document.getElementById('app').classList.contains('resizing')
    });
  };

  snap('initial');

  const r = resizer.getBoundingClientRect();
  const baseX = r.left + r.width / 2;

  const pe = (type, x, target, extra = {}) =>
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: r.top + 60,
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        ...extra
      })
    );

  // 第一次拖拽
  pe('pointerdown', baseX, resizer);
  snap('after pointerdown #1');

  pe('pointermove', baseX + 50, window);
  snap('after move +50 #1');

  pe('pointerup', baseX + 50, window);
  snap('after up #1');

  // 第二次拖拽
  const r2 = resizer.getBoundingClientRect();
  const baseX2 = r2.left + r2.width / 2;
  pe('pointerdown', baseX2, resizer);
  snap('after pointerdown #2');

  pe('pointermove', baseX2 - 80, window);
  snap('after move -80 #2');

  pe('pointerup', baseX2 - 80, window);
  snap('after up #2');

  return {
    log,
    localStorage: window.localStorage.getItem('mcdev.sidebar')
  };
})();
