/* 检查折叠侧边栏状态与滚动槽位稳定性 */
(() => {
  const out = {};
  const app = document.getElementById('app');
  const btn = document.getElementById('collapseBtn');

  // 折叠
  btn.click();
  out.collapsedBasis = getComputedStyle(document.querySelector('.sidebar')).flexBasis;
  out.brandHidden = getComputedStyle(document.querySelector('.brand-text')).display;
  out.navLabelHidden = getComputedStyle(document.querySelector('.nav-item span')).display;
  out.userMetaHidden = getComputedStyle(document.querySelector('.side-user-meta')).display;
  btn.click();

  // 弹窗打开时的滚动槽位稳定性（对比 open 前后内容宽度）
  const probe = document.querySelector('#page-dev .page-body') || document.body;
  const before = probe.getBoundingClientRect().width;
  const overlay = document.getElementById('modal-newproject');
  overlay.hidden = false;
  const after = probe.getBoundingClientRect().width;
  overlay.hidden = true;
  out.gutterShield = { before: Math.round(before), after: Math.round(after), stable: before === after };

  // 滚动槽位属性
  out.gutter = getComputedStyle(probe).scrollbarGutter;

  // 焦点环是否可达
  out.focusable = document.querySelectorAll('button, input, select, [tabindex="0"]').length;

  return out;
})();
