'use strict';

/**
 * 面板截图准备：用与真实 IPC 同构的数据渲染「下载中」画面。
 *
 * 关键约束：prep 脚本必须**同步返回一个值**，不能挂着定时器——
 * 挂了定时器会让 executeJavaScript 一直不 resolve，表现为 PREP_FAIL。
 *
 * 让面板保持展开的办法：直接把 inline style 写死 display:block，
 * 并按真实 DOM 结构填好全部字段，不再依赖任何异步渲染。
 *
 * 用法：node node_modules\electron\cli.js . --prep=prep-orb-shot.js --shot=home
 */

(() => {
  const orb = document.getElementById('dlOrb');
  const panel = document.getElementById('dlPanel');
  if (!orb || !panel) return { error: '元素缺失' };

  const set = (id, text) => {
    const node = document.getElementById(id);
    if (node) node.textContent = text;
  };

  // 与真实进度事件同构：3.10 游戏包下载到 81%
  const total = 2_690_000_000;
  const received = 2_180_000_000;
  const fraction = received / total;

  // 球：隐藏（面板打开时球让位），环仍按进度设好
  orb.hidden = true;
  orb.style.display = 'none';
  const ring = document.getElementById('dlOrbRing');
  if (ring) {
    const circumference = 2 * Math.PI * 21;
    ring.setAttribute('stroke-dashoffset', String(circumference * (1 - fraction)));
  }

  // 面板：写 inline style 强制显示，避免被后续任何逻辑改回 hidden
  panel.hidden = false;
  panel.style.display = 'block';

  set('dlPanelTitle', '正在下载 3.10.0.467018');
  set('dlPanelStage', '正在下载游戏包');
  set('dlPanelPct', `${Math.round(fraction * 100)}%`);
  set('dlStatSpeed', '11.4 MB/s');
  set('dlStatReceived', '2.03 GB / 2.51 GB');
  set('dlStatEta', '约 31 秒');

  const fill = document.getElementById('dlPanelFill');
  if (fill) fill.style.width = `${Math.round(fraction * 100)}%`;

  // 曲线：造一段有起伏的速度序列（MB/s），算法与 app.js 的 renderSparkline 一致：
  // 对数刻度 + 按本次采样的最小~最大值归一化。
  const speeds = [
    62, 78, 95, 88, 104, 97, 112, 120, 108, 96, 101, 115, 124, 118, 109, 117, 122, 114,
    106, 111, 119, 113, 108, 116, 121, 110, 105, 112, 118, 114
  ];
  const width = 280;
  const height = 42;
  const padTop = 4;
  const padBottom = 4;
  const usable = height - padTop - padBottom;

  // 转成字节/秒后按实际范围归一化
  const values = speeds.map((mbps) => mbps * 1024 * 1024);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const logMin = Math.log(min);
  const logMax = Math.log(max);
  const logRange = logMax - logMin;
  const stepX = width / (values.length - 1);

  const points = values.map((value, index) => {
    const ratio = (Math.log(value) - logMin) / logRange;
    return {
      x: index * stepX,
      y: height - padBottom - Math.max(0, Math.min(1, ratio)) * usable
    };
  });

  const linePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ');

  const line = document.getElementById('dlSparkLine');
  const area = document.getElementById('dlSparkArea');
  if (line) line.setAttribute('d', linePath);
  if (area) area.setAttribute('d', `${linePath} L${width} ${height} L0 ${height} Z`);

  // 同步返回，不留定时器
  const rect = panel.getBoundingClientRect();
  return {
    ok: true,
    fraction: Math.round(fraction * 100),
    panelSize: [Math.round(rect.width), Math.round(rect.height)],
    sparkSize: (() => {
      const r = document.getElementById('dlSpark').getBoundingClientRect();
      return [Math.round(r.width), Math.round(r.height)];
    })()
  };
})();
