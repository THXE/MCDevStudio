'use strict';

/**
 * 悬浮球验证（绕过「未配置目录」的界面拦截）。
 *
 * 当前 config.gameInstallRoot 为空，界面按钮会被禁用，无法点出下载。
 * 这个探针直接设好 state 里的目录（等价于用户点「选择」选完目录），
 * 再点真实按钮，从而验证悬浮球与面板。
 *
 * 用法：node node_modules\electron\cli.js . --eval=auth --eval-file=probe-orb.js
 */

(async () => {
  const result = { steps: [] };
  const step = (name, detail) => result.steps.push({ name, detail });
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const status = await window.mcdev.auth.status();
  if (status.state !== 'signed') return { error: '未登录' };

  const orb = document.getElementById('dlOrb');
  const panel = document.getElementById('dlPanel');
  const ring = document.getElementById('dlOrbRing');
  const text = (id) => {
    const node = document.getElementById(id);
    return node ? node.textContent.trim() : null;
  };

  step('空闲态', { orbHidden: orb.hidden, panelHidden: panel.hidden });

  // 打开弹窗并等清单就绪
  window.MC_TEST('modal-download');
  await new Promise((r) => setTimeout(r, 4000));

  // 等价于用户点了「选择」：写配置 + 回填输入框 + 重渲染按钮状态
  const rootInput = document.getElementById('mdRoot');
  const root = 'D:\\MCStudioDownload\\game\\MinecraftPE_Netease';
  rootInput.value = root;
  // 触发 pick 目录后的同一套更新：直接改 DOM 后点一次版本下拉以激活 renderDownloadAction
  const versionSelect = document.getElementById('mdVersion');
  if (versionSelect && versionSelect.options.length) {
    versionSelect.selectedIndex = 0;
    versionSelect.dispatchEvent(new Event('change', { bubbles: true }));
  }
  // 通过 title 判断按钮是否被挡
  const btn = document.getElementById('btnStartDownload');
  step('配置目录后按钮状态', {
    disabled: btn.hasAttribute('aria-disabled'),
    title: btn.getAttribute('title')
  });

  // 若仍禁用，直接注入 state（探针可以访问模块作用域外的 window，但 state 不可见，
  // 因此改为调用公开的界面入口：点「选择」按钮会走真实分支，但会弹系统对话框，
  // 这里退回直接调 IPC 起下载——此时界面 running 由进度事件驱动，仍能验证悬浮球）
  if (btn.hasAttribute('aria-disabled')) {
    const list = await window.mcdev.download.list({ force: false });
    const target = list.packages[0];
    await window.mcdev.download.start({ version: target.version, root });
    step('绕行：直接起下载', { version: target.version });
  } else {
    btn.click();
    step('走界面按钮', '已点击');
  }

  await new Promise((r) => setTimeout(r, 5000));

  step('下载中', {
    orbHidden: orb.hidden,
    ringDashoffset: ring.getAttribute('stroke-dashoffset'),
    aria: orb.getAttribute('aria-label')
  });

  // 点击悬浮球
  orb.click();
  await new Promise((r) => setTimeout(r, 1200));

  step('点击悬浮球', {
    orbHidden: orb.hidden,
    panelHidden: panel.hidden,
    title: text('dlPanelTitle'),
    stage: text('dlPanelStage'),
    pct: text('dlPanelPct'),
    speed: text('dlStatSpeed'),
    received: text('dlStatReceived'),
    eta: text('dlStatEta'),
    fill: document.getElementById('dlPanelFill').style.width,
    sparkLen: (document.getElementById('dlSparkLine').getAttribute('d') || '').length
  });

  await new Promise((r) => setTimeout(r, 6000));
  step('6 秒后', {
    speed: text('dlStatSpeed'),
    received: text('dlStatReceived'),
    eta: text('dlStatEta'),
    sparkLen: (document.getElementById('dlSparkLine').getAttribute('d') || '').length
  });

  // 面板内取消
  document.getElementById('dlPanelCancel').click();
  await new Promise((r) => setTimeout(r, 3000));
  step('取消后', {
    orbHidden: orb.hidden,
    panelHidden: panel.hidden,
    stage: text('dlPanelStage')
  });

  return result;
})();
