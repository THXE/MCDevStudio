/* 复现用户操作：点开测按钮 → 检查选中值 → 点开始测试 */
(async () => {
  const out = {};
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // 等内核数据
  await wait(1800);

  const projects = await window.mcdev.invoke('project.list', {});
  const games = await window.mcdev.invoke('game.list', {});
  out.projectCount = projects.length;
  out.gameCount = games.length;

  if (projects.length === 0) {
    out.error = '没有项目';
    return out;
  }

  // 真实模拟用户：点卡片上的「开发测试」
  window.MC_TEST('dev');
  await wait(300);

  const launchBtn = document.querySelector('.pcard-launch');
  if (launchBtn) {
    launchBtn.click();
  } else {
    window.MC_TEST('modal-test');
  }
  await wait(500);

  const select = document.getElementById('mtGame');
  out.selectValue = select ? select.value : null;
  out.selectOptions = select ? Array.from(select.options).map((o) => o.value) : [];

  const worldRows = document.querySelectorAll('#mtWorlds .subrow.selected');
  out.selectedWorld = worldRows.length ? worldRows[0].textContent.trim().slice(0, 20) : null;

  // 点「开始测试」
  const startBtn = document.getElementById('btnStartTest');
  out.startBtnExists = Boolean(startBtn);
  if (startBtn) {
    startBtn.click();
    await wait(2500);
  }

  // 收集 toast 文案，判断是否有报错
  const toasts = [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim());
  out.toasts = toasts;

  // 检查会话状态
  try {
    out.session = await window.mcdev.invoke('test.status', {});
  } catch (e) {
    out.sessionError = e.message;
  }

  // 收尾：停止测试
  await window.mcdev.invoke('test.stop', {}).catch(() => null);

  return out;
})();
