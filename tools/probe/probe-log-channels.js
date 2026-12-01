/* ============================================================
   日志通道分流验收

   覆盖本次需求的三个页签，且**全部走真实管线**：
   pushLine → classify → matchesFilter → buildRow → renderAll。

   样例取自本机真实日志
   （%APPDATA%\MinecraftPE_Netease\logs\ContentLog*.txt 与 Debug_Log*.txt），
   不是编造的字符串，这样「级别标记是小写方括号 [error]」这个格式假设
   才被真正验证过——真实 ContentLog 16641 行里只有 1 条 [error]。
   ============================================================ */

(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const consoleEl = document.getElementById('console');

  const rows = () => Array.from(consoleEl.querySelectorAll('.log-line'));
  const visibleText = () => rows().map((r) => r.querySelector('.log-text').textContent);
  const srcLabels = () => rows().map((r) => r.querySelector('.log-src').textContent);

  // 危险色不硬编码：亮/暗主题取值不同，从令牌里读，断言才不会在暗色下假失败。
  // 令牌是 #rrggbb，计算样式是 rgb(r, g, b)，必须换算后再比，
  // 否则同一颜色两种写法会判成不等。
  const tokenToRgb = (hex) => {
    const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex.trim());
    return m ? `rgb(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)})` : hex;
  };
  const dangerColor = tokenToRgb(
    getComputedStyle(document.documentElement).getPropertyValue('--danger')
  );

  const SAMPLE = [
    // ① stdout：游戏进程常规输出（真实 ContentLog 原文）
    { source: 'stdout', text: '20:14:53[Scripting][inform]-加载成功！！！' },
    // ② stdout 里的错误：证明「错误」页跨通道，不只看模组
    { source: 'stdout', text: '20:15:15[Json][error]- -> components -> minecraft:icon:  Missing referenced asset crab_claw' },
    // ③ stderr：游戏进程错误流（真实 Debug_Log 原文）。
    //    注意它**没有** [error] 字面量，按需求不应进错误页，但应归入「游戏」页
    {
      source: 'stderr',
      text: '[2026-11-28 20:14:26:764 INFO UNKNOWN 27544 17560] Error: generic: no such file or directory (2)'
    },
    // ④ tcp：模组通道的普通输出
    { source: 'tcp', text: '20:15:16[Scripting][inform]-模组脚本已加载' },
    // ⑤ tcp：模组里的 [error]（原实现因 `if (source === 'mod') return 'mod'`
    //    而永远进不了错误页，这条断言就是那个缺陷的回归守卫）
    { source: 'tcp', text: '20:15:17[Json][error]-Missing referenced asset thcrab:crab_claw' },
    // ⑥ tcp：正文恰好提到 exception，但它不是错误级别。
    //    这条是反例守卫：分类只认 [error]，不做关键字臆测
    { source: 'tcp', text: '20:15:18[Scripting][inform]-caught exception in tick wrapper, ignored' },
    // ⑦ system：内核自身提示
    { source: 'system', text: '日志通道已监听 127.0.0.1:38000' }
  ];

  window.MC_LOG_TEST(SAMPLE);
  await wait(60);

  // ---- 全部 ----
  const allCount = window.MC_LOG_FILTER('all');
  await wait(40);

  // ---- 游戏：只应含 stdout / stderr ----
  const gameCount = window.MC_LOG_FILTER('game');
  await wait(40);
  const gameTexts = visibleText();
  const gameRows = rows().map((r) => {
    const src = r.querySelector('.log-src');
    return { label: src.textContent, color: getComputedStyle(src).color };
  });

  // ---- 模组：只应含 tcp ----
  const modCount = window.MC_LOG_FILTER('mod');
  await wait(40);
  const modTexts = visibleText();
  const modLabels = srcLabels();

  // ---- 错误：跨通道，只应含带 [error] / Traceback 的 ----
  const errCount = window.MC_LOG_FILTER('error');
  await wait(40);
  const errTexts = visibleText();
  const errColors = rows().map((r) => getComputedStyle(r.querySelector('.log-text')).color);

  // ---- 错误页无内容时的空状态措辞 ----
  window.MC_LOG_FILTER('all');
  document.getElementById('btnClear').click();
  await wait(40);
  const emptyOnError = (() => {
    window.MC_LOG_FILTER('error');
    const empty = consoleEl.querySelector('.log-empty');
    return empty ? empty.textContent : null;
  })();

  // ---- 清空后其它页签也不该说「等待游戏输出」以外的话术错位 ----
  const emptyOnGame = (() => {
    window.MC_LOG_FILTER('game');
    const empty = consoleEl.querySelector('.log-empty');
    return empty ? empty.textContent : null;
  })();

  // ---- 归位，避免截图被清空 ----
  window.MC_LOG_TEST(SAMPLE);
  window.MC_LOG_FILTER('all');
  await wait(40);

  const outLabel = gameRows.find((r) => r.label === 'STDOUT');
  const errLabel = gameRows.find((r) => r.label === 'STDERR');

  return {
    counts: { all: allCount, game: gameCount, mod: modCount, error: errCount },
    dangerColor,
    samples: { gameTexts, modTexts, errTexts, modLabels },
    gameRows,
    emptyOnError,
    emptyOnGame,
    checks: {
      // 全部页显示全部 7 条
      allShowsEverything: allCount === 7,

      // 游戏页恰好是 stdout 两条 + stderr 一条
      gameOnlyProcessPipes:
        gameCount === 3 &&
        gameRows.every((r) => r.label === 'STDOUT' || r.label === 'STDERR'),

      // stderr 被单独识别，且没有混进模组页
      stderrRecognized: gameRows.some((r) => r.label === 'STDERR'),
      stderrNotInMod: !modLabels.includes('STDERR'),

      // 模组页只含 TCP 三条
      modOnlyTcp: modCount === 3 && modLabels.every((label) => label === 'MOD'),

      // 错误页跨通道：stdout 的 [error] + tcp 的 [error]，共 2 条
      errorIsCrossChannel: errCount === 2,

      // 模组里的 [error] 真的能进错误页 —— 原实现的核心缺陷
      modErrorReachesErrorTab: errTexts.some((t) => t.includes('thcrab:crab_claw')),
      // 反例：正文提到 exception 但级别是 inform 的行不进错误页
      noKeywordGuess: !errTexts.some((t) => t.includes('caught exception')),
      // 只有 [error] 才算错误：stderr 那句没有 [error]，不该混进去
      stderrErrorNotInErrorTab: !errTexts.some((t) => t.includes('no such file or directory')),

      // 错误行正文用危险色
      errorRowsAreRed: errColors.length === 2 && errColors.every((c) => c === dangerColor),

      // 错误页空状态不能说「等待游戏输出」（那是「全部」页的说法）
      emptyStateIsSpecific:
        Boolean(emptyOnError) &&
        !emptyOnError.includes('等待游戏输出') &&
        emptyOnError.includes('错误'),

      // 游戏页空状态同理
      emptyOnGameIsSpecific:
        Boolean(emptyOnGame) && emptyOnGame.includes('游戏进程输出'),

      // stdout 与 stderr 的来源标记颜色不同，一眼可区分
      stdoutStderrDistinct:
        Boolean(outLabel && errLabel) && outLabel.color !== errLabel.color
    }
  };
})();
