/* 量用户区与首个导航项之间的间距 */
(() => {
  const box = (sel) => {
    const n = document.querySelector(sel);
    if (!n) return null;
    const b = n.getBoundingClientRect();
    return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) };
  };

  const user = box('.side-user');
  const first = box('.nav-item');
  const foot = box('.nav-foot');
  const sidebar = box('.sidebar');

  return {
    user,
    first,
    foot,
    sidebar,
    gapUserToFirst: user && first ? first.top - user.bottom : null,
    navFlex: getComputedStyle(document.querySelector('.nav')).flex
  };
})();
