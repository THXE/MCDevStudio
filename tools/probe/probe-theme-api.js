/**
 * 配色方案通道自检。
 *
 * 验证三件事：
 *   1. `theme.list` 能拿到方案目录与方案列表（目录不存在时自动创建）
 *   2. `theme.get` 能读出方案，且**非颜色令牌被过滤**进 ignored
 *   3. 不依赖特定测试文件：没有自定义方案时如实报告空列表
 *
 * 用法：
 *   node node_modules\electron\cli.js . --eval=settings-appearance --eval-file=probe/probe-theme-api.js
 *
 * 若要验证「覆盖生效」的完整链路，先在 themes 目录放一个 .json
 * （格式见 docs/前端规范.md 3.5.3），再跑 probe-theme-apply.js。
 */

(async () => {
  const list = await window.mcdev.theme.list();
  const schemes = list.schemes || [];

  const summary = schemes.map((s) => ({
    id: s.id,
    name: s.name,
    base: s.base,
    colorCount: Object.keys(s.colors || {}).length,
    ignored: s.ignored || []
  }));

  // 没有任何自定义方案时，get 无从验证；如实返回，不构造假数据
  if (schemes.length === 0) {
    return {
      dir: list.dir,
      schemes: [],
      note: 'themes 目录为空，theme.get 未验证。放入一个 .json 后可跑 probe-theme-apply.js 验证完整链路。'
    };
  }

  const first = schemes[0];
  const detail = await window.mcdev.theme.get({ id: first.id });

  // 白名单自检：colors 里不应出现任何非颜色令牌
  const nonColor = Object.keys(detail.colors || {}).filter((k) =>
    /^--(fs|r|w|shadow|font|sidebar|titlebar|ease|log)/.test(k)
  );

  return {
    dir: list.dir,
    schemes: summary,
    first: {
      id: detail.id,
      name: detail.name,
      base: detail.base,
      colors: detail.colors,
      ignored: detail.ignored
    },
    nonColorTokensLeaked: nonColor,
    whitelistOk: nonColor.length === 0
  };
})()
