/* DOM 探针：核对「关于」页的字体回退说明与实际渲染字体 */
(() => {
  // 先切到「关于」页，否则 pane 处于 hidden，量到的全是 0。
  if (window.MC_TEST) window.MC_TEST('settings-about');

  const out = {};
  const root = getComputedStyle(document.documentElement);

  // 1. --font-mono 变量实际值
  out.fontMonoVar = root.getPropertyValue('--font-mono').trim().replace(/\s+/g, ' ');

  // 2. 关于页三条：键、值、许可说明
  const pane = document.getElementById('pane-about');
  out.aboutPaneExists = !!pane;

  const rows = [...(pane ? pane.querySelectorAll('.about-row') : [])].map((row) => ({
    key: row.querySelector('.about-key')?.textContent.trim() || '',
    val: row.querySelector('.about-val')?.textContent.trim() || '',
  }));
  out.aboutRows = rows;

  const note = pane?.querySelector('.license-note');
  out.licenseNoteText = note ? note.textContent.replace(/\s+/g, ' ').trim() : null;

  // 3. 说明是否溢出容器（横向 / 纵向）
  if (note) {
    const cs = getComputedStyle(note);
    out.licenseNoteBox = {
      scrollH: note.scrollHeight,
      clientH: note.clientHeight,
      scrollW: note.scrollWidth,
      clientW: note.clientWidth,
      lineHeight: cs.lineHeight,
      fontSize: cs.fontSize,
      whiteSpace: cs.whiteSpace,
      overflowY: note.scrollHeight > note.clientHeight + 1,
      overflowX: note.scrollWidth > note.clientWidth + 1,
    };
    // 4. 说明块是否与下方元素重叠、是否超出窗口
    const r = note.getBoundingClientRect();
    out.licenseNoteRect = {
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      height: Math.round(r.height),
      viewportH: window.innerHeight,
      withinViewport: r.bottom <= window.innerHeight && r.top >= 0,
    };
  }

  // 5. 是否还残留「随软件分发」这类与事实不符的措辞
  const bodyText = document.body.innerText || '';
  out.staleClaims = ['随本软件分发', '随安装包提供', '以 SIL Open Font License 1.1 授权随'].filter((s) =>
    bodyText.includes(s)
  );

  // 5.1 许可声明是否已在界面可见（MIT）
  out.licenseRow = rows.find((row) => row.key === '许可') || null;
  out.showsMit = /MIT/.test(bodyText);
  out.showsOldIsc = /\bISC\b/.test(bodyText);

  // 6. 控制台元素上实际生效的等宽字体（Chromium 会解析出真实可用者）
  const consoleEl = document.querySelector('.console, .log-area, .console-area');
  out.consoleFontFamily = consoleEl ? getComputedStyle(consoleEl).fontFamily : null;

  return out;
})()
