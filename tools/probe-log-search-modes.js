/* 验收：搜索三选项（区分大小写 / 全字匹配 / 使用正则）。
 *
 * 三条原则：
 *   1. 走真实管线：用 MC_LOG_TEST 注行（pushLine → classify → renderAll），
 *      搜索走 #logSearch 的 input 事件，三选项**点真实按钮**；
 *      直接改 state 等于绕过被测代码，测了等于没测。
 *   2. 每条断言都必须有「不生效就会失败」的能力。全字匹配那条特意用
 *      crab / crab_claw / crabclaw 三个近形词，全字没生效时行数会从 2 变 4。
 *   3. 断言的期望值按**语义**推，不按当前实现的输出抄。
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const consoleEl = document.getElementById('console');
  const rows = () => Array.from(consoleEl.querySelectorAll('.log-line'));
  const texts = () => rows().map((r) => r.querySelector('.log-text').textContent);

  const SAMPLE = [
    { source: 'stdout', text: '20:00:01[Scripting][inform]-Crab claw ready' },
    { source: 'stdout', text: '20:00:02[Scripting][inform]-crab claw ready' },
    { source: 'stdout', text: '20:00:03[Scripting][inform]-asset crab_claw missing' },
    { source: 'stdout', text: '20:00:04[Scripting][inform]-crabclaw joined' },
    { source: 'stderr', text: '[2026-11-28 20:00:05] Error: player_id 42 not found' }
  ];

  window.MC_LOG_TEST(SAMPLE);
  await wait(50);

  const search = document.getElementById('logSearch');
  const type = async (value) => {
    search.value = value;
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(50);
  };

  const optCase = document.getElementById('optMatchCase');
  const optWord = document.getElementById('optWholeWord');
  const optRegex = document.getElementById('optRegex');
  const countEl = document.getElementById('searchCount');

  /** 把某个开关设成指定态（只在真的需要翻转时点一次，避免无意义的重跑） */
  const setToggle = async (button, on) => {
    if ((button.getAttribute('aria-pressed') === 'true') !== on) button.click();
    await wait(50);
  };

  const initialPressed = optCase.getAttribute('aria-pressed');

  // 场景 1：三选项全关 = 原来的行为，子串 + 大小写不敏感。
  // "CRAB CLAW" 应同时命中 "Crab claw" 与 "crab claw"；
  // crab_claw / crabclaw 不含带空格的 "crab claw"，不命中 → 2 行。
  await type('CRAB CLAW');
  const insensitive = texts();

  // 场景 2：开区分大小写，同一份输入只应命中全小写那条。
  await setToggle(optCase, true);
  await type('crab claw');
  const sensitive = texts();

  // 场景 3：关大小写、开全字匹配，搜 "crab" 只应命中作为独立单词出现的两条；
  // crab_claw（下划线是词字符）与 crabclaw 都必须被排除。
  await setToggle(optCase, false);
  await setToggle(optWord, true);
  await type('crab');
  const wholeWord = texts();

  // 场景 4：全字匹配下搜完整标识符 crab_claw，下划线按词字符处理才可能命中 1 条。
  await type('crab_claw');
  const wholeWordFull = texts();

  // 场景 5：关全字、开正则。以时间戳开头的行只有前四条，
  // stderr 那条以 "[" 开头，锚定后必须被排除 → 4 行。
  await setToggle(optWord, false);
  await setToggle(optRegex, true);
  await type('^\\d{2}:\\d{2}:\\d{2}');
  const regexHit = texts();

  // 场景 6：非法正则是**预期内的业务错误**，不能抛、不能静默装没事：
  // 计数区必须给出与「无结果」不同的文案，正文如实清空。
  await type('(');
  const invalidCountText = countEl.textContent;
  const invalidMarked = countEl.classList.contains('is-invalid');
  const invalidRows = texts().length;

  // 场景 7：清空输入后必须回到 5 行，异常态一并撤销。
  await type('');
  const restored = texts();
  const clearedCountText = countEl.textContent;
  const clearedMarked = countEl.classList.contains('is-invalid');

  // 场景 8：三个开关确实在搜索框右面、且在工具栏内（不是浮动错位的假象）。
  // 更强的一条：开关组必须**紧贴**搜索框——间距不超过工具栏 gap，且排在命中计数
  // 与上下箭头**之前**。摆在箭头后面虽然也在「右边」，但会被读成另一组功能。
  const bar = document.querySelector('.log-toolbar');
  const searchBox = bar.querySelector('.search');
  const modesGroup = bar.querySelector('.search-modes');
  const barRect = bar.getBoundingClientRect();
  const searchRect = searchBox.getBoundingClientRect();
  const btnRects = [optCase, optWord, optRegex].map((b) => b.getBoundingClientRect());
  const togglesRightOfSearch =
    btnRects[0].left >= searchRect.right - 1 &&
    btnRects[1].left >= btnRects[0].left &&
    btnRects[2].left >= btnRects[1].left;
  const togglesInsideBar = [optCase, optWord, optRegex].every(
    (b) => bar.contains(b) && b.getBoundingClientRect().right <= barRect.right + 1
  );
  // 紧贴 + 顺序：搜索框 → 开关组 → 命中计数 → 上一个 → 下一个
  const modesGap = Math.round(modesGroup.getBoundingClientRect().left - searchRect.right);
  const toolbarGap = parseFloat(getComputedStyle(bar).columnGap) || 0;
  const barOrder = Array.from(bar.children);
  const modesAdjacentToSearch =
    modesGap >= 0 &&
    modesGap <= toolbarGap + 1 &&
    barOrder.indexOf(modesGroup) === barOrder.indexOf(searchBox) + 1;

  // 场景 8b：**无查询时**，开关组与上下箭头之间不能有被空计数槽撑开的大洞。
  //
  // 这是一条真实回归：.log-search-count 带 min-width:52px 是为了文案切换时不抖动，
  // 但它空着时仍占位，于是工具栏上出现一段 68px 没有任何控件的空白——两侧控件
  // 看起来就像两组不相关的东西（用户报「图标未对齐」报的就是这个）。
  // 空态必须把占位收掉（.log-search-count:empty { min-width: 0 }）。
  //
  // 用「.*」按钮右边到「上箭头」按钮左边的距离量：这里本来就是 gap + 空计数槽，
  // 允许到 2×gap 是因为计数区有一点点内禀宽度；超过就说明空槽又被撑开了。
  const regexBtnRect = optRegex.getBoundingClientRect();
  const prevBtnRect = document.getElementById('searchPrev').getBoundingClientRect();
  const emptyGap = Math.round(prevBtnRect.left - regexBtnRect.right);
  const noEmptyGapWhenIdle = emptyGap <= toolbarGap * 2 + 2;

  // 场景 9：先量一遍工具栏的**固定项合计**（不含可伸缩的搜索框），作为报告值；
  // 真正的最小宽度断言在场景 10 用真实 640px 布局量，不靠这个数学值。
  const cs = getComputedStyle(bar);
  const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const gap = parseFloat(cs.columnGap) || 0;
  const kids = Array.from(bar.children);
  const fixedWidth = kids.reduce(
    (sum, node) => sum + (node === searchBox ? 0 : node.getBoundingClientRect().width),
    0
  );
  const toolbarFixedWidth = Math.round(fixedWidth + gap * (kids.length - 1) + pad);
  const searchInputWidth = Math.round(
    document.getElementById('logSearch').getBoundingClientRect().width
  );
  const noHorizontalOverflow = bar.scrollWidth <= bar.clientWidth + 1;
  // 行数按**中心线**去重：工具栏是 align-items:center，同一行里 22px 的图标按钮
  // 与 26px 的搜索框 top 本来就不同，用 top 去重会算出 4 行这种假结果。
  const axisOf = (node) => {
    const r = node.getBoundingClientRect();
    return Math.round(r.top + r.height / 2);
  };
  const toolbarRows = new Set(kids.map(axisOf)).size;

  // 场景 10：真的把工具栏压到 640px（日志窗最小宽度）量一次。
  // 探针跑在 980 默认宽度下，只断言「980 不溢出」测不到最小宽度这个真正的风险点。
  // 这里用一条临时样式把工具栏钉到 640，量完立刻移除——量的是真实 flex 布局，
  // 不是数学推算，所以换行、min-width、flex-basis 全都参与计算。
  const narrowStyle = document.createElement('style');
  narrowStyle.textContent = '.log-toolbar { width: 640px !important; box-sizing: border-box; }';
  document.head.append(narrowStyle);
  await wait(60);
  const narrowBarWidth = Math.round(bar.getBoundingClientRect().width);
  const narrowSearchWidth = Math.round(
    document.getElementById('logSearch').getBoundingClientRect().width
  );
  const narrowOverflow = bar.scrollWidth <= bar.clientWidth + 1;
  // 三个开关自己不能被压扁或裁切：宽度必须还是 22（.icon-btn.sm），且都在工具栏盒内
  const narrowToggleWidths = [optCase, optWord, optRegex].map((b) =>
    Math.round(b.getBoundingClientRect().width)
  );
  const narrowBarRect = bar.getBoundingClientRect();
  const narrowTogglesInside = [optCase, optWord, optRegex].every((b) => {
    const r = b.getBoundingClientRect();
    return r.right <= narrowBarRect.right + 1 && r.left >= narrowBarRect.left - 1 && r.width > 0;
  });
  narrowStyle.remove();
  await wait(60);

  // 归位
  await setToggle(optCase, false);
  await setToggle(optWord, false);
  await setToggle(optRegex, false);
  await type('');

  return {
    counts: {
      insensitive: insensitive.length,
      sensitive: sensitive.length,
      wholeWord: wholeWord.length,
      wholeWordFull: wholeWordFull.length,
      regexHit: regexHit.length,
      invalidRows,
      restored: restored.length,
      toolbarFixedWidth,
      toolbarChildren: kids.length,
      toolbarRows,
      searchInputWidth,
      modesGap,
      emptyGap,
      narrowBarWidth,
      narrowSearchWidth,
      narrowToggleWidths
    },
    samples: {
      insensitive,
      sensitive,
      wholeWord,
      wholeWordFull,
      regexHit,
      invalidCountText
    },
    checks: {
      // 三选项全关时是子串 + 大小写不敏感；默认态必须是「全关」
      caseInsensitiveByDefault: insensitive.length === 2 && initialPressed === 'false',
      // 区分大小写必须真的收窄，且收窄到全小写那条
      caseSensitiveNarrows:
        sensitive.length === 1 && sensitive[0].includes('20:00:02'),
      // 全字匹配排除 crab_claw / crabclaw；没生效会是 4 行
      wholeWordExcludesSubstring: wholeWord.length === 2,
      // 下划线按词字符处理：搜完整标识符仍能命中，而不是被切成 crab / claw
      wholeWordTreatsUnderscoreAsWordChar:
        wholeWordFull.length === 1 && wholeWordFull[0].includes('asset crab_claw missing'),
      // 正则真的在按正则跑（锚定生效，stderr 那条被排除）
      regexModeMatchesAnchored: regexHit.length === 4,
      // 非法正则：可区分的文案 + 异常色 + 正文清空 + 不抛异常（跑到这本身就是证据）
      invalidRegexShowsErrorState:
        invalidCountText === '正则无效' && invalidMarked && invalidRows === 0,
      // 清空查询后恢复全部行，异常态撤销
      clearingRestoresRows:
        restored.length === 5 && clearedCountText === '' && clearedMarked === false,
      // 三个开关在搜索框右面、在工具栏内，且按 大小写→全字→正则 排列
      togglesSitRightOfSearchBox: togglesRightOfSearch && togglesInsideBar,
      // 开关组紧贴搜索框（间隔不超过工具栏 gap），顺序是 搜索框 → 开关组 → 计数 → 箭头
      modesAdjacentToSearch,
      // 无查询时开关组与上下箭头之间没有被空计数槽撑开的洞
      noEmptyGapWhenIdle: noEmptyGapWhenIdle,
      // 默认 980px 宽度下工具栏仍是单行（新增三个选项没把布局撑成两行）
      toolbarStaysSingleRow: toolbarRows === 1,
      // 默认宽度下不横向溢出，且搜索框实际渲染宽度足够看见输入内容
      toolbarNoOverflowAtDefaultWidth: noHorizontalOverflow && searchInputWidth >= 130,
      // 压到 640（日志窗最小宽度）时：不横向溢出、搜索框仍可用、三开关不被压扁
      toolbarSurvivesMinWindowWidth:
        narrowBarWidth === 640 &&
        narrowOverflow &&
        narrowSearchWidth >= 130 &&
        narrowToggleWidths.every((w) => w === 22) &&
        narrowTogglesInside
    }
  };
})();
