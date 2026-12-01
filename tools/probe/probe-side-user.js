/* 校验折叠态用户区隐藏、导航无空洞 */
(async () => {
  const app = document.getElementById('app');
  const btn = document.getElementById('collapseBtn');
  const user = document.querySelector('.side-user');
  const avatar = document.querySelector('.avatar');
  const nav = document.querySelector('.nav');
  const items = [...document.querySelectorAll('.nav-item')];
  const sidebar = document.querySelector('.sidebar');
  const tick = () => new Promise((r) => requestAnimationFrame(r));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const visible = (n) => {
    if (!n) return false;
    const cs = getComputedStyle(n);
    const r = n.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  };

  const snap = () => ({
    collapsed: app.classList.contains('collapsed'),
    userVisible: visible(user),
    avatarVisible: visible(avatar),
    navTop: Math.round(nav.getBoundingClientRect().top),
    firstItemTop: Math.round(items[0].getBoundingClientRect().top),
    sidebarTop: Math.round(sidebar.getBoundingClientRect().top),
    itemBoxes: items.map((n) => {
      const r = n.getBoundingClientRect();
      return { page: n.dataset.page, w: Math.round(r.width), h: Math.round(r.height) };
    }),
    // 导航项之间是否有异常大的空隙
    gaps: items.slice(1).map((n, i) => {
      const prev = items[i].getBoundingClientRect();
      const cur = n.getBoundingClientRect();
      return Math.round(cur.top - prev.bottom);
    })
  });

  // 归一到展开态
  if (app.classList.contains('collapsed')) {
    btn.click();
    await wait(320);
  }
  await tick();
  const expanded = snap();

  // 折叠
  btn.click();
  await wait(320);
  await tick();
  const collapsed = snap();

  // 展开回来
  btn.click();
  await wait(320);
  await tick();
  const back = snap();

  return {
    expanded,
    collapsed,
    back,
    checks: {
      // 展开态头像必须可见
      avatarVisibleWhenExpanded: expanded.avatarVisible,
      // 折叠态用户区整体隐藏
      userHiddenWhenCollapsed: !collapsed.userVisible,
      avatarHiddenWhenCollapsed: !collapsed.avatarVisible,
      // 折叠态导航贴顶，无用户区残留空白
      navStartsAtTop:
        Math.abs(collapsed.firstItemTop - collapsed.sidebarTop) <= 8,
      // 折叠态按钮仍是正方形 44
      collapsedStillSquare: collapsed.itemBoxes.every(
        (b) => b.w === 44 && b.h === 44
      ),
      // 导航项之间无空洞（末项与「设置」之间的空隙是 margin-top:auto
      // 撑出的弹性区，属设计预期，不参与判断）
      noGapsCollapsed: collapsed.gaps.slice(0, -1).every((g) => g <= 1),
      // 展开后头像恢复
      avatarRestored: back.avatarVisible,
      // 展开态仍有用户区
      userVisibleOnReturn: back.userVisible
    }
  };
})();
