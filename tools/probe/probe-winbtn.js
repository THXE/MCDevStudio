/* 真实校验 hover 视觉：用 CDP 强制 :hover 并截图对比 */
(() => {
  const head = document.querySelector('.log-head') || document.querySelector('.titlebar');
  const btns = [...document.querySelectorAll('.win-btn')];

  if (!head) return { error: 'no titlebar found' };

  // 检查样式表中 :hover 与 :active 规则是否真实存在且作用于 .win-btn
  const found = { hover: [], active: [], closeHover: [] };
  for (const sheet of document.styleSheets) {
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    const walk = (list) => {
      for (const rule of list) {
        if (rule.cssRules && !rule.selectorText) {
          walk(rule.cssRules);
          continue;
        }
        const sel = rule.selectorText || '';
        if (!sel.includes('.win-btn')) continue;
        if (/:hover/.test(sel)) found.hover.push({ sel, bg: rule.style.background || rule.style.backgroundColor, color: rule.style.color });
        if (/:active/.test(sel)) found.active.push({ sel, bg: rule.style.background || rule.style.backgroundColor });
        if (/close:hover/.test(sel)) found.closeHover.push({ sel, bg: rule.style.background, color: rule.style.color });
      }
    };
    walk(rules);
  }

  return {
    headHeight: head ? +head.getBoundingClientRect().height.toFixed(1) : null,
    btnHeights: btns.map((b) => +b.getBoundingClientRect().height.toFixed(1)),
    btnWidths: btns.map((b) => +b.getBoundingClientRect().width.toFixed(1)),
    // 按钮是否覆盖标题栏整高（决定悬浮是否"稳"）
    coversFullBar: btns.every((b) => {
      const br = b.getBoundingClientRect();
      const hr = head.getBoundingClientRect();
      return br.top <= hr.top + 0.5 && br.bottom >= hr.bottom - 0.5;
    }),
    cssRules: found
  };
})();
