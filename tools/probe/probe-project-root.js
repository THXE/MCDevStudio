/* 默认项目目录 → 新建项目弹窗「存放位置」联动探针 */

(async () => {
  const settingsInput = document.querySelector('#setProjectRoot');
  const pickBtn = document.querySelector('#btnPickDefaultProjectRoot');
  const settingsValue = settingsInput ? settingsInput.value : null;

  document.querySelector('[data-open="modal-newproject"]').click();
  await new Promise((resolve) => setTimeout(resolve, 60));

  const npLocation = document.querySelector('#npLocation');
  const overlay = document.querySelector('#modal-newproject');

  return {
    settingsInputExists: Boolean(settingsInput),
    pickButtonExists: Boolean(pickBtn),
    settingsValue,
    modalOpen: Boolean(overlay) && overlay.hidden === false,
    npLocationValue: npLocation ? npLocation.value : null,
    npLocationPlaceholder: npLocation ? npLocation.placeholder : null,
    matched: Boolean(npLocation) && npLocation.value === settingsValue
  };
})()
