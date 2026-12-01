/* 验证前端已从业务内核加载真实数据 */
(async () => {
  // 等内核数据到位（最多 5 秒）
  const waitFor = async (predicate, timeout = 5000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (predicate()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  const readStats = () => ({
    projects: document.getElementById('statProjects')?.textContent.trim(),
    games: document.getElementById('statGames')?.textContent.trim(),
    worlds: document.getElementById('statWorlds')?.textContent.trim(),
    defaultGame: document.getElementById('statDefault')?.textContent.trim()
  });

  const before = readStats();

  // 触发一次真实加载后读取
  await waitFor(() => {
    const worlds = document.getElementById('statWorlds')?.textContent || '';
    return parseInt(worlds, 10) > 0;
  }, 6000);

  await new Promise((r) => setTimeout(r, 500));
  const after = readStats();

  // 直接查内核
  const coreStatus = await window.mcdev.coreStatus();
  const worlds = await window.mcdev.invoke('world.list', {});
  const config = await window.mcdev.invoke('core.config.get', {});

  return {
    coreRunning: coreStatus.running,
    coreBinary: coreStatus.binary ? coreStatus.binary.replace(/.*[\\/]/, '') : null,
    statsBefore: before,
    statsAfter: after,
    // 内核直查
    realWorldCount: worlds.length,
    realWorldNames: worlds.slice(0, 4).map((w) => w.displayName),
    configVersion: config.version,
    checks: {
      coreIsRunning: coreStatus.running === true,
      // 界面显示的存档数应与内核返回一致
      uiMatchesCore:
        parseInt(after.worlds, 10) === worlds.length,
      // 存档名是中文真名，不是占位
      hasRealWorldNames: worlds.some((w) => /[\u4e00-\u9fa5]/.test(w.displayName))
    }
  };
})();
