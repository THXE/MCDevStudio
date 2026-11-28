/* 截图前注入四种通道的样例日志，让日志窗看起来是真实运行中的样子。
   样例取自本机真实日志文件，不是编造字符串。 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  window.MC_LOG_TEST([
    { source: 'system', text: '日志通道已监听 127.0.0.1:38000' },
    { source: 'stdout', text: '20:14:52[Scripting][verbose]-Plugin Discovered [ooo] PackId [312258d7-10db-4ceb-afd3-7f19573b9e4a_1.0.0]' },
    { source: 'system', text: '游戏已连接日志通道' },
    { source: 'stdout', text: '20:14:53[Scripting][inform]-加载成功！！！' },
    { source: 'stderr', text: '[2026-11-28 20:14:26:764 INFO UNKNOWN 27544 17560] Error: generic: no such file or directory (2)' },
    { source: 'tcp', text: '20:15:16[Scripting][inform]-模组脚本已加载' },
    { source: 'tcp', text: '20:15:17[Scripting][inform]-玩家 thcrab 已进入世界' },
    { source: 'tcp', text: '20:15:18[Json][error]-Missing referenced asset thcrab:crab_claw' },
    { source: 'tcp', text: '20:15:19[Scripting][warn]-检测到未注册的方块 crab_ore' },
    { source: 'stdout', text: '20:15:15[Json][error]- -> components -> minecraft:icon:  Missing referenced asset crab_claw' },
    { source: 'tcp', text: '20:15:21[Scripting][inform]-实体生成完成' }
  ]);
  window.MC_LOG_FILTER('all');
  await wait(120);
  return true;
})();
