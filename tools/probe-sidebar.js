/* 校验侧边栏按钮的填充契约 */
(() => {
  const box = (n) => {
    const r = n.getBoundingClientRect();
    return {
      w: +r.width.toFixed(1),
      h: +r.height.toFixed(1),
      left: +r.left.toFixed(1),
      right: +r.right.toFixed(1)
    };
  };

  const app = document.getElementById('app');
  const sidebar = document.querySelector('.sidebar');
  const sb = sidebar.getBoundingClientRect();
  const cs = getComputedStyle(sidebar);
  const collapsed = app.classList.contains('collapsed');

  const items = [...document.querySelectorAll('.nav-item')];
  const resizer = document.querySelector('.sidebar-resizer');

  const rows = items.map((n) => {
    const b = box(n);
    return {
      page: n.dataset.page,
      w: b.w,
      h: b.h,
      // 左右边缘与侧边栏边缘的距离
      gapLeft: +(b.left - sb.left).toFixed(1),
      gapRight: +(sb.right - b.right).toFixed(1),
      // 是否铺满整个侧边栏宽度（含内边距区域）
      fillsSidebar: Math.abs(b.w - sb.width) < 1,
      // 折叠态是否为正方形
      isSquare: Math.abs(b.w - b.h) < 1,
      // 折叠态按钮宽是否等于侧边栏宽
      matchesCollapsed: collapsed ? Math.abs(b.w - sb.width) < 1 : null
    };
  });

  const titlebarBrand = document.querySelector('.titlebar-brand');
  const tb = titlebarBrand ? titlebarBrand.getBoundingClientRect() : null;

  return {
    collapsed,
    sidebar: { ...box(sidebar), width: +sb.width.toFixed(1) },
    sidebarPadding: { left: cs.paddingLeft, right: cs.paddingRight },
    itemHeightVar: getComputedStyle(document.documentElement)
      .getPropertyValue('--side-item-h')
      .trim(),
    cssVars: {
      sidebarW: getComputedStyle(document.documentElement)
        .getPropertyValue('--sidebar-w')
        .trim(),
      collapsedW: getComputedStyle(document.documentElement)
        .getPropertyValue('--sidebar-w-collapsed')
        .trim()
    },
    allFillSidebar: rows.every((r) => r.fillsSidebar),
    allSquareWhenCollapsed: collapsed ? rows.every((r) => r.isSquare) : null,
    titlebarBrandMatches: tb ? Math.abs(tb.width - sb.width) < 1 : null,
    resizer: resizer
      ? {
          visible: getComputedStyle(resizer).display !== 'none',
          left: +resizer.getBoundingClientRect().left.toFixed(1),
          width: +resizer.getBoundingClientRect().width.toFixed(1),
          // 手柄中心应贴近侧边栏右缘
          atEdge: Math.abs(
            resizer.getBoundingClientRect().left + resizer.getBoundingClientRect().width / 2 -
              sb.right
          ) < 2
        }
      : null,
    rows
  };
})();
