/* 端到端验证：真实创建项目 → 读回 → 移除 */
(async () => {
  const root = 'D:\\MCProjects\\_e2e_test';
  const folder = 'E2EProj';

  const out = { steps: [] };

  try {
    // 1. 确认内核就绪
    const status = await window.mcdev.coreStatus();
    out.coreRunning = status.running;

    // 2. 创建项目（真实写盘）
    let created = null;
    try {
      created = await window.mcdev.invoke('project.create', {
        displayName: '端到端测试',
        folderName: folder,
        namespace: 'the2e',
        root
      });
      out.steps.push({ step: 'create', ok: true, path: created.path });
    } catch (error) {
      out.steps.push({ step: 'create', ok: false, message: error.message });
    }

    // 3. 列出项目，确认已登记
    const list = await window.mcdev.invoke('project.list', {});
    out.projectCountAfterCreate = list.length;
    out.createdFound = list.some((p) => p.folderName === folder);

    // 4. 确认清单文件真的写出来了
    if (created) {
      out.manifestUuid = created.packs && created.packs.length > 0 ? created.packs[0].uuid : null;
      out.packCount = created.packs ? created.packs.length : 0;
    }

    // 5. 幂等性：同名再建应报冲突
    try {
      await window.mcdev.invoke('project.create', {
        displayName: '端到端测试',
        folderName: folder,
        namespace: 'the2e',
        root
      });
      out.duplicateRejected = false;
    } catch (error) {
      out.duplicateRejected = true;
      out.duplicateKind = error.kind;
    }

    // 6. 清理：移除登记
    if (created) {
      await window.mcdev.invoke('project.remove', { id: created.id });
      const after = await window.mcdev.invoke('project.list', {});
      out.removedOk = !after.some((p) => p.id === created.id);
    }
  } catch (error) {
    out.fatal = error.message;
  }

  return out;
})();
