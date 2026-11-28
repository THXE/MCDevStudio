'use strict';

/**
 * 面板「曲线展开态」截图准备。
 *
 * 与 prep-panel.js 同样填数据，但额外展开速度曲线。
 * 单独一个文件是因为 main.js 只接一个 --prep 参数。
 *
 * 用法：node node_modules\electron\cli.js . --prep=prep-panel-expanded.js --shot=home
 */

(() => {
  const orb = document.getElementById('dlOrb');
  const panel = document.getElementById('dlPanel');
  if (!orb || !panel) return { error: '元素缺失' };

  const set = (id, text) => {
    const node = document.getElementById(id);
    if (node) node.textContent = text;
  };

  const total = 2_690_000_000;
  const received = 1_802_300_000;
  const fraction = received / total;

  orb.hidden = true;
  orb.style.display = 'none';
  panel.hidden = false;
  panel.style.display = 'block';

  set('dlPanelVersion', '版本 3.10.0.467018');
  set('dlPanelPct', `${Math.round(fraction * 100)}%`);
  set('dlPanelStage', '正在下载游戏包');
  set('dlStatSpeed', '11.4 MB/s');
  set('dlStatReceived', '1.68 GB / 2.51 GB');
  set('dlStatEta', '约 1 分 12 秒');

  const fill = document.getElementById('dlPanelFill');
  if (fill) fill.style.width = `${Math.round(fraction * 100)}%`;

  // 速度曲线（对数刻度 + 本次范围归一化，与 app.js 一致）
  const speeds = [
    62, 78, 95, 88, 104, 97, 112, 120, 108, 96, 101, 115, 124, 118, 109, 117, 122, 114,
    106, 111, 119, 113, 108, 116, 121, 110, 105, 112, 118, 114
  ];
  const width = 280;
  const height = 52;
  const padTop = 6;
  const padBottom = 6;
  const usable = height - padTop - padBottom;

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

  // 展开曲线
  const wrap = document.getElementById('dlSparkWrap');
  const toggle = document.getElementById('dlSparkToggle');
  if (wrap) wrap.hidden = false;
  if (toggle) toggle.setAttribute('aria-expanded', 'true');

  const rect = panel.getBoundingClientRect();
  return {
    ok: true,
    panelSize: [Math.round(rect.width), Math.round(rect.height)],
    sparkHidden: wrap ? wrap.hidden : null,
    sparkSize: (() => {
      const r = document.getElementById('dlSpark').getBoundingClientRect();
      return [Math.round(r.width), Math.round(r.height)];
    })()
  };
})();
