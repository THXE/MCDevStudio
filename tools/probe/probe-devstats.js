/* DOM 探针：首页「开发者数据」区的结构、字号、分隔符与溢出
   供 --eval-file=probe-devstats.js 使用，格式对齐 probe-typography.js：
   返回一个对象，由主进程打印为 EVAL_RESULT。
   口径：只检查本区块，不重复全局排版探针（probe-typography.js）的职责。 */
(() => {
  const out = {};
  const block = document.getElementById('homeDevStats');

  // 1. 区块是否存在（缺了说明 index.html 的结构被破坏）
  out.blockPresent = Boolean(block);
  if (!block) return out;

  // 2. 指标卡数量：正常情况下恒为 6，多一个少一个都说明渲染逻辑与设计不符
  const cells = block.querySelectorAll('.ds-cell');
  out.metricCount = cells.length;

  // 3. 本区块实际字号集合：必须落在 12/13/15/20 四档内
  const sizes = new Set();
  block.querySelectorAll('*').forEach((node) => {
    if (node.children.length > 0) return;
    const text = (node.textContent || '').trim();
    if (!text) return;
    sizes.add(getComputedStyle(node).fontSize);
  });
  out.fontSizes = [...sizes].sort((a, b) => parseFloat(a) - parseFloat(b));
  const allowed = ['12px', '13px', '15px', '20px'];
  out.fontSizesValid = out.fontSizes.every((size) => allowed.includes(size));

  // 4. 中点与竖线分隔符：设计规范禁用，必须为空
  const middot = [];
  block.querySelectorAll('*').forEach((node) => {
    if (node.children.length > 0) return;
    const text = node.textContent || '';
    if (text.includes('·') || text.includes('｜')) middot.push(text.slice(0, 40));
  });
  out.middot = middot;

  // 5. 横向溢出：区块内容不得超出自身宽度
  out.overflowX = block.scrollWidth - block.clientWidth;

  // 6. 各指标卡主数值文本（含单位），用于目视核对千分位与占位符
  out.numbers = [...cells].map((cell) => {
    const value = cell.querySelector('.ds-value');
    return value ? value.textContent.trim() : '';
  });

  // 7. 指标卡标签，用于核对六项口径齐全
  out.labels = [...cells].map((cell) => {
    const label = cell.querySelector('.ds-label');
    return label ? label.textContent.trim() : '';
  });

  // 8. 三种状态互斥：有卡片时状态行应隐藏，反之亦然
  const status = block.querySelector('#devStatsStatus');
  out.statusHidden = status ? status.hidden : null;
  out.statusText = status && !status.hidden ? status.textContent.trim() : '';

  // 9. 刷新按钮与「上次更新」说明是否就位
  out.refreshPresent = Boolean(block.querySelector('#devStatsRefresh'));
  const updated = block.querySelector('#devStatsUpdated');
  out.updatedText = updated ? updated.textContent.trim() : '';

  // 10. 单位合规：不得出现货币符号或「元」字样（钻石不是人民币）
  const text = block.textContent || '';
  out.hasYuan = text.includes('元') || text.includes('￥') || text.includes('¥');
  out.hasHuanbi = text.includes('环比');

  // 11. 数字是否使用等宽数字（tabular-nums），避免刷新时左右跳动
  const valueNodes = [...cells].map((cell) => cell.querySelector('.ds-value')).filter(Boolean);
  out.tabularNums = valueNodes.length > 0
    && valueNodes.every((node) => {
      const style = getComputedStyle(node);
      return style.fontVariantNumeric.includes('tabular-nums');
    });

  // 12. 每张卡的图标与涨跌徽标：图标必须存在；徽标方向只能 up/down，
  //     且必须同时带箭头图形（不能只靠颜色表达方向）
  out.icons = [...cells].map((cell) => Boolean(cell.querySelector('.ds-glyph svg')));
  out.trends = [...cells].map((cell) => {
    const badge = cell.querySelector('.ds-trend');
    if (!badge) return null;
    const dir = badge.classList.contains('up') ? 'up' : badge.classList.contains('down') ? 'down' : 'none';
    return {
      dir,
      hasArrow: Boolean(badge.querySelector('svg')),
      text: (badge.querySelector('.ds-trend-text') || {}).textContent || '',
      color: getComputedStyle(badge).color,
      label: badge.getAttribute('aria-label') || ''
    };
  });

  // 13. 趋势色必须落在令牌上（涨红跌绿）
  const upBadge = block.querySelector('.ds-trend.up');
  const downBadge = block.querySelector('.ds-trend.down');
  out.trendColors = {
    up: upBadge ? getComputedStyle(upBadge).color : '',
    down: downBadge ? getComputedStyle(downBadge).color : ''
  };

  // 14. 徽标只能带箭头，不得重复绝对差额，也不得给增量卡编造百分比。
  //     曾经的缺陷：徽标显示「↘ -479」（与主数值重复）或「100.0%」（479/479 的巧合）。
  out.trendTextsEmpty = out.trends
    .filter(Boolean)
    .every((trend) => trend.text.trim() === '');

  // 15. 主数值不得出现负号。
  //     增量字段（day*Diff）为负时表示「减少」，读数应是正值 + 方向徽标；
  //     直接显示 -479 会被理解成「负的收益」。这是本次修复的核心断言。
  out.negativeValues = [...cells]
    .map((cell) => (cell.querySelector('.ds-value') || {}).textContent || '')
    .filter((text) => text.includes('-'));

  // 16. 增量卡必须带方向徽标：绝对值化之后，方向信息只能由徽标承载，
  //     缺了徽标就等于「丢掉了涨跌」。
  out.signedCardsHaveTrend = [...cells].every((cell) => {
    const label = (cell.querySelector('.ds-label') || {}).textContent || '';
    const isSigned = label.startsWith('今日新增');
    return isSigned ? Boolean(cell.querySelector('.ds-trend')) : true;
  });

  return out;
})();
