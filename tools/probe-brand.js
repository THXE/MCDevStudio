'use strict';

// 品牌图跨主题 / 折叠态探针。
// 折叠态必须保持 21×21 且居中，颜色不受主题影响（位图不自适应）。

(async () => {
  const image = document.querySelector('.brand-mark');
  const brand = document.querySelector('.titlebar-brand');
  const text = document.querySelector('.brand-text');

  const measure = () => {
    const box = image.getBoundingClientRect();
    const brandBox = brand.getBoundingClientRect();
    return {
      rendered: `${Math.round(box.width)}×${Math.round(box.height)}`,
      // 元素中心与容器中心的水平偏差，折叠时应接近 0
      offsetX: Math.round(
        box.left + box.width / 2 - (brandBox.left + brandBox.width / 2)
      ),
      textVisible: getComputedStyle(text).display !== 'none'
    };
  };

  if (window.MC_TEST) await window.MC_TEST('appearance-dark');
  const dark = {
    theme: document.documentElement.dataset.theme,
    ...measure()
  };

  if (window.MC_TEST) await window.MC_TEST('appearance-light');
  const light = {
    theme: document.documentElement.dataset.theme,
    ...measure()
  };

  // 收起侧边栏 / 标题栏品牌区
  document.querySelector('#app').classList.add('collapsed');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const collapsed = measure();
  document.querySelector('#app').classList.remove('collapsed');

  return {
    dark,
    light,
    collapsed,
    pass:
      dark.rendered === '21×21' &&
      light.rendered === '21×21' &&
      collapsed.rendered === '21×21' &&
      Math.abs(collapsed.offsetX) <= 1 &&
      collapsed.textVisible === false
  };
})();
