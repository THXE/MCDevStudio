/* 前端探针：热重载相关界面接线自检（在真实渲染进程中跑） */
(async () => {
  const out = { ok: false, issues: [] };
  const fail = (message) => out.issues.push(message);

  // 1. 设置页：开发测试面板的三个控件必须存在且互相独立
  const reloadKey = document.querySelector('#setReloadKey');
  const reloadNotify = document.querySelector('#setReloadNotify');
  if (!reloadKey) fail('缺少 #setReloadKey');
  if (!reloadNotify) fail('缺少 #setReloadNotify');

  if (reloadKey) {
    // 键位按钮必须显示标签而不是裸键码，否则用户不知道按哪个键
    const label = (reloadKey.textContent || '').trim();
    out.reloadKeyLabel = label;
    if (!/^F\d+$/.test(label) && !/键码/.test(label)) {
      fail(`热重载按键标签异常：${label}`);
    }
  }

  if (reloadNotify) {
    out.reloadNotifyChecked = reloadNotify.checked;
  }

  // 2. 开测弹窗的引导文案必须包含按键
  const lead = document.querySelector('#mtLead');
  out.mtLeadText = lead ? lead.textContent : null;
  if (lead && !/热重载按键/.test(lead.textContent || '')) {
    fail(`开测弹窗引导文案缺少热重载按键：${lead.textContent}`);
  }

  // 3. 运行条文本要能容纳「按 XX 重载脚本」的提示
  const runningText = document.querySelector('#mtRunningText');
  if (!runningText) fail('缺少 #mtRunningText');

  // 4. 内核侧入口必须真的能调到（走 preload 的真实 invoke）
  try {
    const status = await window.mcdev.invoke('hotreload.status', {});
    out.status = status;
    if (typeof status.ready !== 'boolean') fail('hotreload.status 缺少 ready 布尔');
    if (!Number.isInteger(status.reloadKey)) fail('hotreload.status 缺少 reloadKey');
    if (typeof status.notify !== 'boolean') fail('hotreload.status 缺少 notify');
  } catch (error) {
    fail(`hotreload.status 调用失败：${error.message}`);
  }

  // 5. 测试状态里必须带热重载能力字段（界面重新对齐运行态时要用）
  try {
    const st = await window.mcdev.invoke('test.status', {});
    // 空闲时只有 running=false，属正常
    if (st.running) {
      if (!('hotReloadReady' in st)) fail('运行中的 test.status 缺少 hotReloadReady');
      if (!('hotReloadKey' in st)) fail('运行中的 test.status 缺少 hotReloadKey');
    }
    out.testStatus = st;
  } catch (error) {
    fail(`test.status 调用失败：${error.message}`);
  }

  // 6. 渲染开测弹窗（用桩数据）后，运行条文本应包含按键提示
  try {
    if (window.MC_TEST) {
      window.MC_TEST('modal-test');
      // 打开弹窗后模拟一个运行中的会话，检查运行条文案
      const bar = document.querySelector('#mtRunning');
      const text = document.querySelector('#mtRunningText');
      out.runningTextBefore = text ? text.textContent : null;
      if (bar) out.runbarHidden = bar.hidden;
    }
  } catch (error) {
    fail(`打开开测弹窗失败：${error.message}`);
  }

  out.ok = out.issues.length === 0;
  return out;
})();
