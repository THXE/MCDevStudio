(() => {
  const r = document.documentElement;
  const cs = getComputedStyle(r);
  return {
    colorScheme: r.dataset.theme,
    paper: cs.getPropertyValue('--paper').trim(),
    accent: cs.getPropertyValue('--accent').trim(),
    inlinePaper: r.style.getPropertyValue('--paper') || '(none)',
    inlineAccent: r.style.getPropertyValue('--accent') || '(none)'
  };
})()
