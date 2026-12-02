(async () => {
  window.MC_TEST && window.MC_TEST('settings-appearance');
  const ui = document.getElementById('setUiFont');
  const mono = document.getElementById('setMonoFont');
  const root = document.documentElement;

  const before = {
    ui: getComputedStyle(root).getPropertyValue('--font-ui').trim().slice(0, 60),
    mono: getComputedStyle(root).getPropertyValue('--font-mono').trim().slice(0, 60)
  };

  ui.value = 'Source Han Sans SC, Microsoft YaHei';
  ui.dispatchEvent(new Event('input'));
  mono.value = 'Fira Code';
  mono.dispatchEvent(new Event('input'));
  await new Promise((r) => setTimeout(r, 200));

  const afterInline = {
    ui: root.style.getPropertyValue('--font-ui'),
    mono: root.style.getPropertyValue('--font-mono')
  };

  // 清空回到内置默认
  ui.value = '';
  ui.dispatchEvent(new Event('input'));
  mono.value = '';
  mono.dispatchEvent(new Event('input'));
  await new Promise((r) => setTimeout(r, 200));

  const afterClear = {
    uiInline: root.style.getPropertyValue('--font-ui') || '(empty)',
    uiComputed: getComputedStyle(root).getPropertyValue('--font-ui').trim().slice(0, 50)
  };

  return { before, afterInline, afterClear };
})()
