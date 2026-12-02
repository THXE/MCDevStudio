(async () => {
  await new Promise((r) => setTimeout(r, 800));
  const cs = getComputedStyle(document.documentElement);
  return {
    theme: document.documentElement.dataset.theme,
    paper: cs.getPropertyValue('--paper').trim(),
    accent: cs.getPropertyValue('--accent').trim(),
    accentHover: cs.getPropertyValue('--accent-hover').trim(),
    logPaper: cs.getPropertyValue('--log-paper').trim()
  };
})()
