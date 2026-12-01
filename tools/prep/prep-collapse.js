/* 截图前把折叠按钮定位到指定状态 */
window.MC_TEST_PREP = async (target) => {
  const app = document.getElementById('app');
  const btn = document.getElementById('collapseBtn');
  const want = target === 'collapsed';

  // 归一到展开态
  if (app.classList.contains('collapsed')) {
    btn.click();
    await new Promise((r) => setTimeout(r, 320));
  }

  if (want) {
    btn.click();
    await new Promise((r) => setTimeout(r, 320));
  }

  return app.classList.contains('collapsed') ? 'collapsed' : 'expanded';
};
