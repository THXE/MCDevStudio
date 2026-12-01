'use strict';

// MCDevStudio Windows 发行版构建入口。
//
// 用法:
//   node tools/build/build-win.js --win --x64          # 产出 NSIS 安装程序
//   node tools/build/build-win.js --win --x64 --dir    # 只产出解包目录
//
// 为什么要包一层：
// electron-builder 只在交互式终端（process.stdout.isTTY）下写
// build/dist/builder-effective-config.yaml —— CI / 管道里不会写。
// 发行版构建需要这份「生效配置」留档，所以这里把 isTTY 打开，
// 并给只读管道补上 TTY 才有的光标控制方法（进度条 node-progress 会调用
// cursorTo / clearLine / moveCursor），否则进度条会直接抛
// "this.stream.moveCursor is not a function"。
// 代价仅为多写一个 yaml + 进度条不再换行，不影响打包结果。

function patchTty(stream) {
  if (stream.isTTY) {
    return;
  }
  stream.isTTY = true;
  const noop = () => {};
  for (const name of ['cursorTo', 'clearLine', 'moveCursor', 'getColorDepth']) {
    if (typeof stream[name] !== 'function') {
      stream[name] = noop;
    }
  }
  if (typeof stream.getColorDepth !== 'function') {
    stream.getColorDepth = () => 1;
  }
  // 进度条按终端宽度排版，管道没有宽度会算出非法长度。
  if (typeof stream.columns !== 'number') {
    stream.columns = 120;
  }
  if (typeof stream.rows !== 'number') {
    stream.rows = 40;
  }
}

patchTty(process.stdout);
patchTty(process.stderr);

require('electron-builder/cli.js');
