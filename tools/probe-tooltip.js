/* 逐个触发 tooltip，确认文案归属正确、未被裁切、未越出视口 */
(async () => {
  const results = [];
  const hints = [...document.querySelectorAll('[data-tip]')];

  for (const hint of hints) {
    hint.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    const tip = document.querySelector('.tooltip');
    if (!tip) {
      results.push({ label: hint.getAttribute('aria-label') || '(none)', error: 'no tooltip' });
      continue;
    }

    const box = tip.getBoundingClientRect();
    const rect = hint.getBoundingClientRect();
    results.push({
      label: (hint.getAttribute('aria-label') || '').slice(0, 12),
      text: tip.textContent,
      visible: tip.classList.contains('visible'),
      opacity: getComputedStyle(tip).opacity,
      inViewport:
        box.left >= -0.5 &&
        box.top >= -0.5 &&
        box.right <= window.innerWidth + 0.5 &&
        box.bottom <= window.innerHeight + 0.5,
      // 浮层必须真的在触发元素附近，而不是错位到别处
      near: Math.abs(box.left + box.width / 2 - (rect.left + rect.width / 2)) < 140,
      above: box.bottom <= rect.top + 2 || box.top >= rect.bottom - 2
    });

    hint.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
  }

  return { count: results.length, results };
})();
