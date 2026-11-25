/* 诊断开测弹窗的 gameId 状态 */
(async () => {
  const out = {};

  // 等待内核数据加载
  await new Promise((r) => setTimeout(r, 1500));

  const games = await window.mcdev.invoke('game.list', {});
  const projects = await window.mcdev.invoke('project.list', {});
  const config = await window.mcdev.invoke('core.config.get', {});

  out.coreGames = games.map((g) => ({ id: g.id, version: g.version, status: g.status, default: g.default }));
  out.coreProjects = projects.map((p) => ({ id: p.id, name: p.displayName, gameId: p.gameId }));
  out.configDefault = config.defaultGameId;

  // 打开开测弹窗，读取内部状态
  const project = projects[0];
  if (project) {
    window.MC_TEST('modal-test');

    await new Promise((r) => setTimeout(r, 400));

    const select = document.getElementById('mtGame');
    out.domOptionCount = select ? select.options.length : 0;
    out.domOptionValues = select
      ? Array.from(select.options).map((o) => ({ value: o.value, text: o.text, selected: o.selected, disabled: o.disabled }))
      : [];
    out.domSelectedValue = select ? select.value : null;

    // 读侧边栏与统计，确认 state 里有多少游戏
    out.navGameCount = document.getElementById('navGameCount')?.textContent;
  }

  return out;
})();
