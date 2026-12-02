/**
 * 颜色工具：解析、混合、派生。
 *
 * 用途：配色方案里用户往往只写几个主色（`--paper` / `--accent` / `--text`），
 * 其余几十个令牌若都沿用底色，会出现「粉色按钮悬停变绿」这类割裂。
 * 这里按主色自动推导出派生色，让少量输入得到整体协调的结果。
 *
 * 只处理 CSS 写法的颜色：`#rgb` / `#rrggbb` / `#rrggbbaa` / `rgb()` / `rgba()`。
 * 具名颜色（`red` 等）无法参与运算，遇到时由调用方跳过推导。
 */

/**
 * 解析颜色。
 * @param {string} value CSS 颜色
 * @returns {{r:number,g:number,b:number,a:number}|null} 解析失败返回 null
 */
export function parseColor(value) {
  const text = String(value || '').trim();

  if (text.startsWith('#')) {
    const hex = text.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      if ([r, g, b].some(Number.isNaN)) return null;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b].some(Number.isNaN)) return null;
      return { r, g, b, a };
    }
    return null;
  }

  const match = /^rgba?\(([^)]+)\)$/i.exec(text);
  if (!match) return null;
  const parts = match[1].split(/[,/\s]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const [r, g, b] = parts.slice(0, 3).map((p) => Number.parseFloat(p));
  const a = parts.length > 3 ? Number.parseFloat(parts[3]) : 1;
  if ([r, g, b, a].some((n) => !Number.isFinite(n))) return null;
  return { r: Math.round(r), g: Math.round(g), b: Math.round(b), a: Number.isFinite(a) ? a : 1 };
}

/** 把颜色转成 CSS 文本；带透明度时输出 rgba() */
export function formatColor(color) {
  const { r, g, b, a } = color;
  if (a >= 1) {
    const hex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}`;
  }
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${Number(a.toFixed(3))})`;
}

/**
 * 按比例混合两个颜色。
 * @param {{r,g,b,a}} c1
 * @param {{r,g,b,a}} c2
 * @param {number} ratio 0 = 全 c1，1 = 全 c2
 */
export function mixColor(c1, c2, ratio) {
  const t = Math.max(0, Math.min(1, ratio));
  return {
    r: c1.r + (c2.r - c1.r) * t,
    g: c1.g + (c2.g - c1.g) * t,
    b: c1.b + (c2.b - c1.b) * t,
    a: c1.a + (c2.a - c1.a) * t
  };
}

/** 变暗（与黑混合） */
export function darken(color, amount) {
  return mixColor(color, { r: 0, g: 0, b: 0, a: color.a }, amount);
}

/** 变亮（与白混合） */
export function lighten(color, amount) {
  return mixColor(color, { r: 255, g: 255, b: 255, a: color.a }, amount);
}

/** 只改透明度 */
export function withAlpha(color, alpha) {
  return { r: color.r, g: color.g, b: color.b, a: alpha };
}

/**
 * 相对亮度（WCAG）。
 * @returns {number} 0（黑）~ 1（白）
 */
export function luminance(color) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

/**
 * 在给定底色上选一个可读的前景色（黑或白）。
 * @param {{r,g,b,a}} background
 * @returns {string} `#ffffff` 或 `#141210`
 */
export function readableInk(background) {
  return luminance(background) > 0.45 ? '#141210' : '#ffffff';
}
