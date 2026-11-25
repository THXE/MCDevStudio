/* 检查暗色下的文字对比度与主题实际取值 */
(() => {
  const lum = (c) => {
    const m = c.match(/\d+(\.\d+)?/g);
    if (!m) return null;
    const [r, g, b] = m.slice(0, 3).map(Number).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const la = lum(a);
    const lb = lum(b);
    if (la === null || lb === null) return null;
    const hi = Math.max(la, lb);
    const lo = Math.min(la, lb);
    return +((hi + 0.05) / (lo + 0.05)).toFixed(2);
  };
  // 取最底层不透明背景
  const bgOf = (node) => {
    let n = node;
    while (n) {
      const bg = getComputedStyle(n).backgroundColor;
      if (bg && !/rgba\([^)]*,\s*0\s*\)|transparent/.test(bg)) return bg;
      n = n.parentElement;
    }
    return getComputedStyle(document.body).backgroundColor;
  };

  const root = getComputedStyle(document.documentElement);
  const sample = (sel) => {
    const n = document.querySelector(sel);
    if (!n) return null;
    const cs = getComputedStyle(n);
    const bg = bgOf(n);
    const fg = cs.color;
    // 解析背景中的 rgba，若带透明度则叠到底色上（粗略取父级）
    return { sel, fg, bg, ratio: ratio(fg, bg), size: cs.fontSize };
  };

  return {
    theme: document.documentElement.dataset.theme,
    colorScheme: root.colorScheme,
    tokens: {
      paper: root.getPropertyValue('--paper').trim(),
      panel: root.getPropertyValue('--panel').trim(),
      raised: root.getPropertyValue('--raised').trim(),
      text: root.getPropertyValue('--text').trim(),
      text2: root.getPropertyValue('--text-2').trim(),
      text3: root.getPropertyValue('--text-3').trim()
    },
    samples: [
      sample('.log-line.mod .log-text'),
      sample('.log-line.game .log-text'),
      sample('.log-line.error .log-text'),
      sample('.log-line.warn .log-text'),
      sample('.log-line.system .log-text'),
      sample('.log-time'),
      sample('.log-src'),
      sample('.log-title'),
      sample('.log-foot'),
      sample('.log-toolbar .search input')
    ].filter(Boolean)
  };
})();
