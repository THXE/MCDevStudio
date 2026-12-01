/* DOM 探针：检查字号阶梯、中点分隔符、点击热区与横向溢出 */
(() => {
  const out = {};

  // 1. 实际出现的字号（px）
  const sizes = new Map();
  document.querySelectorAll('body *').forEach((node) => {
    if (!node.textContent || !node.textContent.trim()) return;
    if (node.children.length > 0) return;
    const size = getComputedStyle(node).fontSize;
    sizes.set(size, (sizes.get(size) || 0) + 1);
  });
  out.fontSizes = [...sizes.entries()].sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]));

  // 2. 中点分隔符检查
  const middot = [];
  document.querySelectorAll('body *').forEach((node) => {
    if (node.children.length > 0) return;
    const text = node.textContent || '';
    if (text.includes('·') || text.includes('｜')) middot.push(text.slice(0, 40));
  });
  out.middot = middot;

  // 3. 横向溢出
  out.overflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;

  // 4. 视口内被折叠控件统计
  out.hiddenBtns = [...document.querySelectorAll('.btn, .icon-btn')].filter((btn) => {
    const cs = getComputedStyle(btn);
    return cs.display !== 'none' && btn.offsetParent === null;
  }).length;

  // 5. 滚动容器溢出
  const scroll = document.querySelector('#page-dev .page-body');
  out.devScroll = scroll
    ? { scrollH: scroll.scrollHeight, clientH: scroll.clientHeight }
    : null;

  return out;
})();
