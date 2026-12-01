/* 截图前把日志字号设到指定值；不返回值，避免对象克隆问题 */
window.MC_TEST_ZOOM = async function (size) {
  const n = Number(size) || 12;
  const fire = (key) => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        ctrlKey: true,
        bubbles: true,
        cancelable: true
      })
    );
  };

  // 先压到下限，再逐级放大到目标值，与真实快捷键路径一致
  fire('0');
  for (let i = 0; i < 40; i += 1) fire('-');
  for (let i = 0; i < Math.max(0, n - 12); i += 1) fire('=');

  await new Promise((resolve) => setTimeout(resolve, 260));
  return true;
};
