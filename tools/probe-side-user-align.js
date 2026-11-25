/* 测量侧边栏用户区两行文字的左边缘是否对齐 */
(() => {
  const left = (n) => (n ? +n.getBoundingClientRect().left.toFixed(1) : null);
  const right = (n) => (n ? +n.getBoundingClientRect().right.toFixed(1) : null);
  const top = (n) => (n ? +n.getBoundingClientRect().top.toFixed(1) : null);

  const user = document.querySelector('.side-user');
  const avatar = document.querySelector('.avatar');
  const meta = document.querySelector('.side-user-meta');
  const name = document.querySelector('.side-user-name');
  const sub = document.querySelector('.side-user-sub');
  const subText = document.querySelector('#sideUserState');
  const dot = document.querySelector('#sideUserDot');
  const action = document.querySelector('.side-user-action');

  return {
    boxes: {
      user: { left: left(user), right: right(user), top: top(user) },
      avatar: { left: left(avatar), right: right(avatar) },
      meta: { left: left(meta), right: right(meta) },
      name: { left: left(name), right: right(name), top: top(name) },
      sub: { left: left(sub), right: right(sub), top: top(sub) },
      dot: { left: left(dot), right: right(dot) },
      subText: { left: left(subText), right: right(subText) }
    },
    // 关键：两行文字的左边缘
    nameLeft: left(name),
    subInnerLeft: left(sub),
    dotLeft: left(dot),
    subTextLeft: left(subText),
    // 若 sub 内首元素是圆点，文字实际视觉起点在圆点处
    visualSubLeft: left(dot) ?? left(subText),
    checks: {
      nameVsSubInner: left(name) !== null && left(sub) !== null
        ? +(left(sub) - left(name)).toFixed(1)
        : null,
      nameVsDot: left(name) !== null && left(dot) !== null
        ? +(left(dot) - left(name)).toFixed(1)
        : null,
      nameVsSubText: left(name) !== null && left(subText) !== null
        ? +(left(subText) - left(name)).toFixed(1)
        : null
    },
    metaDisplay: getComputedStyle(meta).display,
    metaAlignItems: getComputedStyle(meta).alignItems,
    subGap: getComputedStyle(sub).gap,
    userPaddingLeft: getComputedStyle(user).paddingLeft,
    avatarGap: getComputedStyle(user).gap
  };
})();
