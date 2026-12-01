/* 校验 44px 契约：展开态按钮高 44、折叠态按钮 44×44 正方形 */
(async () => {
  const app = document.getElementById('app');
  const btn = document.getElementById('collapseBtn');
  const sidebar = document.querySelector('.sidebar');
  const items = [...document.querySelectorAll('.nav-item')];
  const resizer = document.getElementById('sidebarResizer');
  const tick = () => new Promise((r) => requestAnimationFrame(r));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const box = (n) => {
    const r = n.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  };

  // 归一到展开态
  if (app.classList.contains('collapsed')) {
    btn.click();
    await wait(340);
  }
  await tick();

  const expanded = {
    sidebarW: Math.round(sidebar.getBoundingClientRect().width),
    items: items.map((n) => ({ page: n.dataset.page, ...box(n) })),
    varValue: getComputedStyle(document.documentElement)
      .getPropertyValue('--side-item-h')
      .trim()
  };

  // 折叠
  btn.click();
  await wait(340);
  await tick();

  const collapsed = {
    sidebarW: Math.round(sidebar.getBoundingClientRect().width),
    items: items.map((n) => ({ page: n.dataset.page, ...box(n) })),
    varValue: getComputedStyle(document.documentElement)
      .getPropertyValue('--sidebar-w-collapsed')
      .trim(),
    // 折叠态必须读取此刻的手柄状态
    resizerHidden: getComputedStyle(resizer).display === 'none'
  };

  // 展开回来
  btn.click();
  await wait(340);
  await tick();

  const back = {
    sidebarW: Math.round(sidebar.getBoundingClientRect().width),
    items: items.map((n) => ({ page: n.dataset.page, ...box(n) }))
  };

  return {
    expanded,
    collapsed,
    back,
    checks: {
      // 展开态：按钮高 44，宽铺满侧边栏
      expandedHeightIs44: expanded.items.every((i) => i.h === 44),
      expandedFillsWidth: expanded.items.every((i) => i.w === expanded.sidebarW),
      // 折叠态：侧边栏宽 44，按钮 44×44
      collapsedWidthIs44: collapsed.sidebarW === 44,
      collapsedItems44: collapsed.items.every((i) => i.w === 44 && i.h === 44),
      // 展开后恢复
      restored: back.items.every((i) => i.h === 44 && i.w === back.sidebarW),
      // 折叠态拖拽手柄隐藏（该状态在 collapsed 时读取）
      resizerHidden: collapsed.resizerHidden
    }
  };
})();
