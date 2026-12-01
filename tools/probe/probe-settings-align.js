/* 测量设置页标题与左侧导航按钮的水平对齐 */
(() => {
  const pageHead = document.querySelector('#page-settings .page-head');
  const title = document.querySelector('#page-settings .page-title');
  const layout = document.querySelector('.settings-layout');
  const nav = document.querySelector('.settings-nav');
  const firstBtn = document.querySelector('.settings-nav button');
  const panes = document.querySelector('.settings-panes');
  const paneTitle = document.querySelector('.pane-title');
  const body = document.querySelector('#page-settings .page-body');

  const left = (n) => (n ? +n.getBoundingClientRect().left.toFixed(1) : null);
  const pad = (n, side) =>
    n ? getComputedStyle(n)[`padding${side}`] : null;

  return {
    // 各层左边缘
    positions: {
      pageHead: left(pageHead),
      title: left(title),
      body: left(body),
      layout: left(layout),
      nav: left(nav),
      firstButton: left(firstBtn),
      panes: left(panes),
      paneTitle: left(paneTitle)
    },
    // 内边距，用于识别是否重复叠加
    paddings: {
      pageHeadLeft: pad(pageHead, 'Left'),
      bodyLeft: pad(body, 'Left'),
      layoutLeft: pad(layout, 'Left'),
      layoutRight: pad(layout, 'Right'),
      navButtonPadding: firstBtn ? getComputedStyle(firstBtn).paddingLeft : null
    },
    deltas: {
      // 标题文字 vs 导航按钮左边缘
      titleVsButton: left(firstBtn) !== null && left(title) !== null
        ? +(left(firstBtn) - left(title)).toFixed(1)
        : null,
      // 标题文字 vs 右侧面板标题
      titleVsPane: left(paneTitle) !== null && left(title) !== null
        ? +(left(paneTitle) - left(title)).toFixed(1)
        : null,
      // 导航文字左边缘（按钮左边缘 + 内边距）
      navTextLeft: firstBtn
        ? +(firstBtn.getBoundingClientRect().left + parseFloat(getComputedStyle(firstBtn).paddingLeft)).toFixed(1)
        : null
    }
  };
})();
