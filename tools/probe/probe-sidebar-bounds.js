/* 校验宽度夹取、键盘微调、折叠态行为 —— 测量时禁用过渡以取终值 */
(async () => {
  // 注入一次性样式：禁用过渡与动画，避免读到中间帧
  const kill = document.createElement('style');
  kill.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;}';
  document.head.append(kill);

  const app = document.getElementById('app');
  const resizer = document.getElementById('sidebarResizer');
  const sidebar = document.querySelector('.sidebar');
  const item = document.querySelector('.nav-item');

  const w = () => Math.round(sidebar.getBoundingClientRect().width);
  const iw = () => Math.round(item.getBoundingClientRect().width);
  const ih = () => Math.round(item.getBoundingClientRect().height);
  const tick = () => new Promise((r) => requestAnimationFrame(r));

  const drag = async (dx) => {
    const r = resizer.getBoundingClientRect();
    const x = r.width > 0 ? r.left + r.width / 2 : 200;
    resizer.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, clientX: x, clientY: 200,
      pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1
    }));
    await tick();
    window.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, clientX: x + dx, clientY: 200,
      pointerId: 1, pointerType: 'mouse', buttons: 1
    }));
    await tick();
    window.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, clientX: x + dx, clientY: 200,
      pointerId: 1, pointerType: 'mouse', button: 0
    }));
    await tick();
  };

  const click = async (sel) => {
    document.querySelector(sel).click();
    await tick();
    await tick();
  };

  const out = {};

  // 起点归一到最小宽度
  await drag(-999);
  out.start = { sidebarW: w(), itemW: iw(), fill: iw() === w() };

  // 1. 拖到远超上限 → 应夹在 360
  await drag(999);
  out.dragToMax = { sidebarW: w(), itemW: iw(), clamped: w() === 360, fill: iw() === w() };

  // 2. 拖到远超下限 → 应夹在 168
  await drag(-999);
  out.dragToMin = { sidebarW: w(), itemW: iw(), clamped: w() === 168, fill: iw() === w() };

  // 3. 键盘微调（每次 +8）
  resizer.focus();
  resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await tick();
  out.arrowRight = { sidebarW: w(), expected: 176, fill: iw() === w() };

  resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  await tick();
  out.endKey = { sidebarW: w(), atMax: w() === 360 };

  resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  await tick();
  out.homeKey = { sidebarW: w(), atMin: w() === 168 };

  // 4. 折叠：侧边栏宽 = 按钮宽 = 按钮高 = 56
  await click('#collapseBtn');
  out.collapsed = {
    sidebarW: w(),
    itemW: iw(),
    itemH: ih(),
    square: iw() === ih(),
    fill: iw() === w(),
    widthEqualsSidebar: iw() === w(),
    resizerHidden: getComputedStyle(resizer).display === 'none'
  };

  // 5. 折叠态拖拽必须无效
  const beforeDrag = w();
  await drag(150);
  out.dragWhileCollapsed = { before: beforeDrag, after: w(), ignored: w() === beforeDrag };

  // 6. 展开：恢复折叠前的宽度
  await click('#collapseBtn');
  out.expanded = {
    sidebarW: w(),
    itemW: iw(),
    fill: iw() === w(),
    restoredTo168: w() === 168
  };

  // 7. 展开态按钮不是正方形（高度固定 34）
  out.expandedNotSquare = ih() === 34;

  kill.remove();
  return out;
})();
