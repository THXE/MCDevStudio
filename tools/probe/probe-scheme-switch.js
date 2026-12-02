(async () => {
  window.MC_TEST && window.MC_TEST('settings-appearance');
  const sel = document.getElementById('setColorScheme');
  const read = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const snap = () => ({ paper: read('--paper'), accent: read('--accent'), accentHover: read('--accent-hover') });

  const original = sel.value;
  const custom = snap();

  sel.value = 'light';
  sel.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 250));
  const lightSnap = snap();

  sel.value = 'dark';
  sel.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 250));
  const darkSnap = snap();

  // 还原
  sel.value = original;
  sel.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 250));
  const restored = snap();

  return {
    original,
    custom,
    lightSnap,
    darkSnap,
    restored,
    lightClean: lightSnap.paper === '#f2f0ec' && lightSnap.accent === '#2f6b52',
    darkClean: darkSnap.paper === '#1a1917' && darkSnap.accent === '#58967a',
    restoredOk: restored.paper === custom.paper
  };
})()
