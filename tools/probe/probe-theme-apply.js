/**
 * 配色方案应用链路自检。
 *
 * 走**真实设置流程**：切到设置页 → 改下拉 → 派发 change → 读计算样式。
 * 验证三件事：
 *   1. 自定义方案出现在下拉里
 *   2. 应用后颜色令牌真的变了（--paper / --accent 取自定义值）
 *   3. 字号阶梯**不受影响**（--fs-xs 仍是 12px，证明白名单生效）
 *
 * 用法：
 *   node node_modules\electron\cli.js . --eval=settings-appearance --eval-file=probe/probe-theme-apply.js
 *
 * 需要 themes 目录里至少有一个自定义方案；没有时如实返回 note。
 */

(async () => {
  window.MC_TEST && window.MC_TEST('settings-appearance');

  const list = await window.mcdev.theme.list();
  const schemes = list.schemes || [];
  const select = document.getElementById('setColorScheme');
  const root = document.documentElement;

  if (schemes.length === 0) {
    return {
      options: [...select.options].map((o) => o.value),
      note: 'themes 目录为空，无法验证自定义方案的应用。放入一个 .json 后重跑。'
    };
  }

  const target = schemes[0];
  const readVar = (name) => getComputedStyle(root).getPropertyValue(name).trim();

  const before = { paper: readVar('--paper'), accent: readVar('--accent'), fsXs: readVar('--fs-xs') };
  // 记下原方案：探针会走真实的 change 流程，那会落盘，跑完必须还原，
  // 否则一次验收就把用户自己的配色改掉了。
  const original = select.value;

  select.value = target.id;
  select.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 300));

  const after = {
    paper: readVar('--paper'),
    accent: readVar('--accent'),
    fsXs: readVar('--fs-xs'),
    themeAttr: root.dataset.theme
  };

  // 该方案声明要覆盖的颜色令牌，逐个核对是否真的生效
  const expect = target.colors || {};
  const mismatches = Object.entries(expect).filter(([token, value]) => {
    // rgba/具名色在不同浏览器归一化后文本可能不同，只比对自定义的十六进制
    if (!/^#[0-9a-f]{3,8}$/i.test(value)) return false;
    return readVar(token).toLowerCase() !== value.toLowerCase();
  });

  const result = {
    scheme: target.id,
    options: [...select.options].map((o) => o.value),
    before,
    after,
    expect,
    mismatches: mismatches.map(([k, v]) => ({ token: k, expected: v, actual: readVar(k) })),
    // 字号不应被自定义方案改动
    fontSizeUnchanged: before.fsXs === after.fsXs,
    pass: mismatches.length === 0 && before.fsXs === after.fsXs
  };

  // 还原用户原来的配色方案
  select.value = original;
  select.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 200));

  return result;
})()
