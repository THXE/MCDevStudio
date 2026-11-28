/* 边界验收：筛选页签与搜索条件必须同时生效（AND 关系），且互不覆盖。
   页签决定「哪些通道/级别」，搜索在此基础上再收窄。 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const consoleEl = document.getElementById('console');
  const rows = () => Array.from(consoleEl.querySelectorAll('.log-line'));
  const texts = () => rows().map((r) => r.querySelector('.log-text').textContent);

  const SAMPLE = [
    { source: 'stdout', text: '20:00:01[Scripting][inform]-玩家进入世界' },
    { source: 'stdout', text: '20:00:02[Json][error]-asset crab_claw missing' },
    { source: 'tcp', text: '20:00:03[Scripting][inform]-模组 tick' },
    { source: 'tcp', text: '20:00:04[Json][error]-asset crab_ore missing' },
    { source: 'stderr', text: '[2026-11-28 20:00:05] Error: file not found' }
  ];

  window.MC_LOG_TEST(SAMPLE);
  await wait(50);

  const search = document.getElementById('logSearch');
  const type = async (value) => {
    search.value = value;
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(50);
  };

  // 场景 1：错误页 + 搜索 "crab_claw" → 只剩 stdout 那条
  window.MC_LOG_FILTER('error');
  await type('crab_claw');
  const errPlusSearch = texts();

  // 场景 2：错误页 + 搜索一个确实不存在的词（必须真正无命中，
  // 不能用 crab_ore —— 它在样例里本身就是一条模组 [error]，能命中）
  await type('zzz_not_present_anywhere');
  const errPlusSearch2 = texts();

  // 场景 3：切到模组页，重新输入 crawl_ore，验证搜索在切换页签后仍然生效
  // （不能沿用场景 2 的无命中词，否则这里必然为 0，测不到真正想测的东西）
  window.MC_LOG_FILTER('mod');
  await type('crab_ore');
  const modPlusSearch = texts();

  // 场景 4：清空搜索，模组页显示两条
  await type('');
  const modNoSearch = texts();

  // 场景 5：游戏页，应含 stdout 两条 + stderr 一条
  window.MC_LOG_FILTER('game');
  await wait(40);
  const gameNoSearch = texts();

  // 场景 6：全部页 + 搜索 "missing" → 三条（两条 [error] + 一条 stderr 的 not found 不含 missing）
  window.MC_LOG_FILTER('all');
  await type('missing');
  const allSearch = texts();

  // 归位
  await type('');
  window.MC_LOG_FILTER('all');
  await wait(40);

  return {
    counts: {
      errPlusSearch: errPlusSearch.length,
      errPlusSearch2: errPlusSearch2.length,
      modPlusSearch: modPlusSearch.length,
      modNoSearch: modNoSearch.length,
      gameNoSearch: gameNoSearch.length,
      allSearch: allSearch.length
    },
    samples: { errPlusSearch, modPlusSearch, gameNoSearch },
    checks: {
      // 错误页 + 搜索 = 交集，只剩 1 条
      filterAndSearchCombine: errPlusSearch.length === 1 && errPlusSearch[0].includes('crab_claw'),
      // 搜索无命中时确实为空（不是忽略搜索显示全部错误）
      noMatchIsEmpty: errPlusSearch2.length === 0,
      // 搜索条件在切页签后依然生效
      searchSurvivesTabSwitch: modPlusSearch.length === 1 && modPlusSearch[0].includes('crab_ore'),
      // 清空搜索后模组页恢复两条
      clearingSearchRestores: modNoSearch.length === 2,
      // 游戏页三条
      gameTabCorrect: gameNoSearch.length === 3,
      // 全部页搜 missing 命中两条 [error]
      allSearchCorrect: allSearch.length === 2
    }
  };
})();
