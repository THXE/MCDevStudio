/* 验收：模板卡「来源徽标」的位置与形态统一。
 *
 * 背景（真实缺陷）：旧实现里「内置」是右上角绝对定位小标，而「导入 / 来自项目」
 * 挤在 meta 行里当描边胶囊。同一张网格上同一类信息有两种落点，扫读时眼睛要在
 * 两个区域之间来回找 —— 用户原话是「很割裂」。
 *
 * 三条原则：
 *   1. 走真实渲染：用 MC_TEST('templates-stub') 让 state.templates 填三种来源 +
 *      一种损坏形态，再由 renderTemplates → buildTemplateCard 生成真实 DOM；
 *   2. 每条断言都必须有「不修就会失败」的能力。位置断言用**相对卡片**的
 *      上/右偏移，而不是绝对坐标：绝对坐标会随窗口尺寸变，测不出「右上角」这件事；
 *   3. 不只测「都在右上角」，还要测**彼此对齐**：如果三枚徽标各自 top/right
 *      略有差异，视觉上仍是歪的，那种半统一比不统一更难发现。
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // 切到模板页并填充四种形态（三种来源 + 一种损坏）
  const page = window.MC_TEST('templates-stub');
  await wait(300);

  const grid = document.getElementById('templateGrid');
  const cards = grid ? Array.from(grid.querySelectorAll('.tcard')) : [];

  /** 收集每张卡片的：来源文案、徽标盒（相对卡片）、meta 里是否还藏着来源 */
  const rows = cards.map((card) => {
    const cardRect = card.getBoundingClientRect();
    const badge = card.querySelector('.tcard-badge');
    const meta = card.querySelector('.pcard-meta');
    const title = card.querySelector('.pcard-title');
    const badgeRect = badge ? badge.getBoundingClientRect() : null;
    return {
      name: title ? title.textContent : '',
      badgeText: badge ? badge.textContent : '',
      hasBadge: Boolean(badge),
      // 相对卡片的偏移：这才是「右上角」的判据
      offsetTop: badgeRect ? Math.round(badgeRect.top - cardRect.top) : -1,
      offsetRight: badgeRect ? Math.round(cardRect.right - badgeRect.right) : -1,
      badgeWidth: badgeRect ? Math.round(badgeRect.width) : 0,
      // meta 行里不该再有任何来源字样（旧实现「导入」就藏在这里）
      metaText: meta ? meta.textContent : '',
      // 标题实际可用宽度，用于判断预留位是否够
      titleWidth: title ? Math.round(title.getBoundingClientRect().width) : 0,
      titleClipped: title ? title.scrollWidth > title.clientWidth + 1 : false
    };
  });

  const withBadge = rows.filter((r) => r.hasBadge);
  const builtinRows = rows.filter((r) => r.badgeText === '内置');
  const importRows = rows.filter((r) => r.badgeText === '导入');
  const projectRows = rows.filter((r) => r.badgeText === '来自项目');

  // 「都在右上角」：所有徽标相对卡片的 top / right 偏移必须完全一致。
  // 允许 1px 容差，因为 0.5px 描边在不同缩放比下会各自取整。
  const tops = withBadge.map((r) => r.offsetTop);
  const rights = withBadge.map((r) => r.offsetRight);
  const alignedTop = tops.length > 0 && tops.every((v) => Math.abs(v - tops[0]) <= 1);
  const alignedRight = rights.length > 0 && rights.every((v) => Math.abs(v - rights[0]) <= 1);

  // 徽标真的要落在**上**半边、靠**右**边，而不是居中或跑到左下
  const inTopRightCorner = withBadge.every((r) => r.offsetRight <= 16 && r.offsetTop <= 16);

  // meta 行里不能残留来源字样（否则等于来源出现了两遍）
  const sourceWords = ['内置', '导入', '来自项目'];
  const noSourceInMeta = rows.every(
    (r) => !sourceWords.some((word) => r.metaText.includes(word))
  );

  // 每一种来源都渲染出了徽标：3 种来源各至少 1 枚，且徽标数等于卡片数
  // （不写死 3 个内置——stub 只放了 2 个内置，够覆盖三种来源形态即可；
  //  写死数量会让这条断言在 stub 调整时变成噪音）
  const allSourcesHaveBadge =
    rows.length >= 4 &&
    withBadge.length === rows.length &&
    builtinRows.length >= 1 &&
    importRows.length >= 1 &&
    projectRows.length >= 1;

  // 标题没有被徽标盖住：预留位足够时 scrollWidth 不应超出 clientWidth
  const noTitleClipped = rows.every((r) => !r.titleClipped);

  // 徽标宽度必须留在卡片右侧预留位之内，否则会压到标题。
  // 68px 是 CSS 里 .tcard .pcard-top 的 padding-right，两处必须一起改。
  const TITLE_RESERVE = 68;
  const badgeFitsReserve = withBadge.every(
    (r) => r.badgeWidth > 0 && r.badgeWidth <= TITLE_RESERVE
  );
  // 预留位不能只「够」，还要有呼吸：最宽徽标与预留位之间至少留 4px，
  // 否则最长的那枚徽标会顶到标题截断处，看起来像被标题挤住了。
  const widestBadge = withBadge.reduce((max, r) => Math.max(max, r.badgeWidth), 0);
  const reserveHasBreathingRoom = widestBadge > 0 && TITLE_RESERVE - widestBadge >= 4;

  return {
    counts: {
      cards: rows.length,
      badges: withBadge.length,
      builtin: builtinRows.length,
      import: importRows.length,
      project: projectRows.length,
      distinctTops: Array.from(new Set(tops)).length,
      distinctRights: Array.from(new Set(rights)).length,
      widestBadge
    },
    samples: {
      page,
      rows: rows.map((r) => ({
        name: r.name,
        badge: r.badgeText,
        offsetTop: r.offsetTop,
        offsetRight: r.offsetRight,
        badgeWidth: r.badgeWidth,
        metaText: r.metaText,
        titleWidth: r.titleWidth
      }))
    },
    checks: {
      // 三种来源都渲染出了徽标（不是只给内置）
      allSourcesHaveBadge,
      // 位置统一：所有徽标 top / right 偏移一致
      badgesAligned: alignedTop && alignedRight,
      // 确实在右上角（不是居中或左下）
      badgesInTopRightCorner: inTopRightCorner,
      // meta 行里不再重复来源
      sourceNotDuplicatedInMeta: noSourceInMeta,
      // 标题没有被徽标压住
      titleNotCoveredByBadge: noTitleClipped,
      // 徽标宽度在预留位之内，且最长那枚留有余量
      badgeFitsReservedSpace: badgeFitsReserve && reserveHasBreathingRoom
    }
  };
})();
