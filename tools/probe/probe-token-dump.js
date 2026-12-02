(async () => {
  const cs = getComputedStyle(document.documentElement);
  const read = (n) => cs.getPropertyValue(n).trim();
  const keys = ['--paper','--panel','--raised','--text','--text-2','--text-3',
    '--accent','--accent-hover','--accent-ink','--accent-soft','--accent-ring',
    '--line','--line-strong','--hover','--selected','--track','--scroll-thumb',
    '--sunken','--badge-bg','--knob','--overlay-bg','--log-paper'];
  return { scheme: window.__schemeId || '?', values: Object.fromEntries(keys.map((k) => [k, read(k)])) };
})()
