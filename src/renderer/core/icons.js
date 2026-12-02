/**
 * 图标：从独立 svg 文件加载并组装成 sprite。
 *
 * ## 为什么是「运行时组装 sprite」而不是直接 `<img src>`
 *
 * 图标靠 CSS 的 `currentColor` 继承文字颜色——用 `<img>` 会切断继承，
 * 图标就固定成一个颜色，主题切换与配色方案全失效。所以必须内联渲染，
 * 即 `<svg><use href="#i-xxx"/></svg>` 配合一个 sprite。
 *
 * ## 为什么走 IPC 而不是 fetch
 *
 * 页面是 `file://` 加载的，`fetch('icons/home.svg')` 会被 CORS 挡掉。
 * 由主进程读盘（`icons:load`）绕开这个限制，打包态也能读 asar 内部。
 *
 * ## 悬空 `<use>` 会不会不刷新
 *
 * 会刷新。实测：`<use>` 引用尚不存在的 `#id` 时 `getBBox()` 为 0，
 * sprite 稍后插入 DOM 后浏览器会重新解析，`getBBox()` 恢复。
 * 因此 index.html 里写死的 `<use>` 不必等 sprite 先存在。
 */

/** sprite 容器 id：注入到 body 末尾的隐藏 svg */
const SPRITE_ID = 'icon-sprite';

/** 是否已加载完成（避免重复注入） */
let loaded = false;

/**
 * 把单个 svg 源码转成 `<symbol>`。
 *
 * 图标文件是标准 `<svg xmlns viewBox>`，sprite 里需要的是
 * `<symbol id viewBox>`：把根标签换掉、去掉 xmlns（同一文档内不需要）。
 *
 * @param {string} name 图标名（不含 .svg）
 * @param {string} source svg 源码
 * @returns {string}
 */
function toSymbol(name, source) {
  const viewBox = /viewBox="([^"]+)"/.exec(source);
  const body = source
    .replace(/<\?xml[^>]*\?>/g, '')
    .replace(/<svg[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '')
    .trim();

  return `<symbol id="i-${name}" viewBox="${viewBox ? viewBox[1] : '0 0 16 16'}">${body}</symbol>`;
}

/**
 * 加载全部图标并注入 sprite。
 *
 * 幂等：重复调用只会注入一次。
 *
 * @returns {Promise<number>} 加载到的图标数量
 */
export async function loadIcons() {
  if (loaded) return 0;

  const icons = await window.mcdev?.icons?.load();
  if (!icons) return 0;

  const names = Object.keys(icons).sort();
  const symbols = names.map((name) => toSymbol(name, icons[name])).join('');

  // 已有容器就复用（理论上不会发生，防御重复脚本注入）
  let sprite = document.getElementById(SPRITE_ID);
  if (!sprite) {
    sprite = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    sprite.setAttribute('id', SPRITE_ID);
    sprite.setAttribute('width', '0');
    sprite.setAttribute('height', '0');
    sprite.setAttribute('aria-hidden', 'true');
    sprite.style.position = 'absolute';
    document.body.append(sprite);
  }
  sprite.innerHTML = symbols;

  loaded = true;
  return names.length;
}

/**
 * 图标是否已就绪。
 * @returns {boolean}
 */
export function iconsReady() {
  return loaded;
}
