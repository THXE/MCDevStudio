/* 用模拟游戏环境跑通配置生成，核对 test.cppconfig 的关键字段 */
(async () => {
  const out = { steps: [] };
  const fakeRoot = 'D:\\MCProjects\\_fake_game';
  const fakeVersion = '3.99.0.000001';
  const fakePath = fakeRoot + '\\' + fakeVersion;

  let project = null;
  let imported = false;

  try {
    // 1. 导入模拟游戏
    const game = await window.mcdev.invoke('game.import', { path: fakePath });
    imported = true;
    out.gameStatus = game.status;
    out.gameEngines = game.engines;

    // 2. 建项目
    project = await window.mcdev.invoke('project.create', {
      displayName: '启动探针',
      folderName: 'LaunchProbe2',
      namespace: 'thlaunch',
      root: 'D:\\MCProjects\\_launch_probe'
    });

    // 3. 申请世界标识
    const { levelId } = await window.mcdev.invoke('world.newLevelId', {});

    // 4. 启动（会真实拉起那个假 exe，随即退出）
    let startResult = null;
    try {
      startResult = await window.mcdev.invoke('test.start', {
        projectId: project.id,
        gameId: fakeVersion,
        levelId,
        playerName: 'Steve',
        skin: 'steve',
        renderEngine: 0,
        freshWorld: true,
        world: { name: '启动探针世界', seed: '12345', gameType: 1, difficulty: 2 }
      });
      out.steps.push({ step: 'start', ok: true, pid: startResult.pid });
      out.configPath = startResult.configPath;
      out.worldDir = startResult.worldDir;
    } catch (error) {
      out.steps.push({ step: 'start', ok: false, message: error.message });
    }

    // 5. 再启动一次，应报冲突
    try {
      await window.mcdev.invoke('test.start', {
        projectId: project.id,
        gameId: fakeVersion,
        levelId,
        renderEngine: 0
      });
      out.duplicateBlocked = false;
    } catch (error) {
      out.duplicateBlocked = true;
      out.duplicateMessage = error.message;
    }

    // 6. 停止
    await window.mcdev.invoke('test.stop', {});
    out.stopped = true;
  } catch (error) {
    out.fatal = error.message;
  } finally {
    if (project) {
      await window.mcdev.invoke('project.remove', { id: project.id }).catch(() => null);
    }
    if (imported) {
      await window.mcdev.invoke('game.remove', { id: fakeVersion }).catch(() => null);
    }
    await window.mcdev.invoke('test.stop', {}).catch(() => null);
  }

  return out;
})();
