/* README 截图用：注入全虚构的示例日志，避免公开真实玩家名与工程名。
   与 prep-log-channels.js 同构，只把内容换成中性示例。
   用法：node node_modules\electron\cli.js . --prep=prep-readme-log.js --shot=log-all */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  window.MC_LOG_TEST([
    { source: 'system', text: '日志通道已监听 127.0.0.1:38000' },
    { source: 'stdout', text: '20:14:52[Scripting][verbose]-Plugin Discovered [demo] PackId [312258d7-10db-4ceb-afd3-7f19573b9e4a_1.0.0]' },
    { source: 'system', text: '游戏已连接日志通道' },
    { source: 'stdout', text: '20:14:53[Scripting][inform]-加载成功！！！' },
    { source: 'stderr', text: '[2026-11-28 20:14:26:764 INFO UNKNOWN 27544 17560] Error: generic: no such file or directory (2)' },
    { source: 'tcp', text: '20:15:16[Scripting][inform]-模组脚本已加载' },
    { source: 'tcp', text: '20:15:17[Scripting][inform]-玩家 steve 已进入世界' },
    { source: 'tcp', text: '20:15:18[Json][error]-Missing referenced asset demo:demo_item' },
    { source: 'tcp', text: '20:15:19[Scripting][warn]-检测到未注册的方块 demo_ore' },
    { source: 'stdout', text: '20:15:15[Json][error]- -> components -> minecraft:icon:  Missing referenced asset demo_item' },
    { source: 'tcp', text: '20:15:21[Scripting][inform]-实体生成完成' }
  ]);
  window.MC_LOG_FILTER('all');
  await wait(120);
  return true;
})();
