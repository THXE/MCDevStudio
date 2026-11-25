/* 校验折叠按钮：图标方向、旋转过渡、布局稳定性 */
(async () => {
  const app = document.getElementById('app');
  const btn = document.getElementById('collapseBtn');
  const svg = btn.querySelector('svg');
  const center = document.querySelector('.titlebar-center');

  const frame = () => new Promise((r) => requestAnimationFrame(r));

  // 等待 transform 过渡结束（最多 600ms）
  const waitTransition = () =>
    new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      svg.addEventListener('transitionend', finish, { once: true });
      setTimeout(finish, 600);
    });

  const angleOf = (m) => {
    if (!m || m === 'none') return 0;
    const nums = m.match(/-?[\d.]+/g);
    if (!nums || nums.length < 4) return 0;
    const [a, b] = nums.map(Number);
    return Math.round((Math.atan2(b, a) * 180) / Math.PI);
  };

  const angle = () => angleOf(getComputedStyle(svg).transform);

  const layoutSnapshot = () => ({
    titlebarCenterLeft: Math.round(center.getBoundingClientRect().left),
    brandWidth: Math.round(
      document.querySelector('.titlebar-brand').getBoundingClientRect().width
    ),
    btnWidth: Math.round(btn.getBoundingClientRect().width),
    btnHeight: Math.round(btn.getBoundingClientRect().height),
    btnLeft: Math.round(btn.getBoundingClientRect().left)
  });

  // 归一到展开态
  if (app.classList.contains('collapsed')) {
    btn.click();
    await waitTransition();
  }
  await frame();
  const expanded = { angle: angle(), layout: layoutSnapshot(), title: btn.title };

  // 收起：采样中间帧
  btn.click();
  await frame();
  await frame();
  const midAngle = angle();
  await waitTransition();
  await frame();
  const collapsed = { angle: angle(), layout: layoutSnapshot(), title: btn.title };

  // 展开：再采一次中间帧
  btn.click();
  await frame();
  await frame();
  const midAngle2 = angle();
  await waitTransition();
  await frame();
  const back = { angle: angle(), layout: layoutSnapshot(), title: btn.title };

  return {
    expanded,
    collapseMidAngle: midAngle,
    collapsed,
    expandMidAngle: midAngle2,
    backToExpanded: back,
    checks: {
      // 展开态箭头朝左
      expandedIsLeft: Math.abs(expanded.angle) === 0,
      // 收起态箭头朝右（180°）
      collapsedIsRight: Math.abs(collapsed.angle) === 180,
      // 两次点击都存在真实中间帧
      collapseAnimates: Math.abs(midAngle) > 0 && Math.abs(midAngle) < 180,
      expandAnimates: Math.abs(midAngle2) > 0 && Math.abs(midAngle2) < 180,
      // 动画结束后回到朝左
      returnsLeft: Math.abs(back.angle) === 0,
      // 按钮自身尺寸不因图标旋转而抖动
      // （titlebarCenter 位置变化是折叠的正常结果，不参与比较）
      buttonBoxStable:
        expanded.layout.btnWidth === collapsed.layout.btnWidth &&
        expanded.layout.btnHeight === collapsed.layout.btnHeight &&
        expanded.layout.btnWidth === 26 &&
        expanded.layout.btnHeight === 26,
      // 展开态与折叠态的品牌区宽度应分别等于 216 / 44
      brandFollowsSidebar:
        expanded.layout.brandWidth === 216 && collapsed.layout.brandWidth === 44,
      titlesCorrect: expanded.title === '收起侧边栏' && collapsed.title === '展开侧边栏'
    }
  };
})();
