(async () => {
  await new Promise((r) => setTimeout(r, 500));
  const sprite = document.getElementById('icon-sprite');
  const symbols = sprite ? sprite.querySelectorAll('symbol').length : 0;
  const uses = [...document.querySelectorAll('use')];
  const dangling = uses.filter((u) => {
    const href = u.getAttribute('href') || '';
    return href.startsWith('#') && !document.getElementById(href.slice(1));
  });
  const rendered = uses.filter((u) => {
    try { return u.getBBox().width > 0; } catch { return false; }
  }).length;
  return {
    spriteInjected: Boolean(sprite),
    symbolCount: symbols,
    totalUse: uses.length,
    danglingUse: dangling.length,
    renderedUse: rendered,
    danglingIds: [...new Set(dangling.map((u) => u.getAttribute('href')))].slice(0, 8)
  };
})()
