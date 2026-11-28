/* 截图前把开测弹窗推进到「运行中」状态，用于核对运行条与日志入口。
   只改内存渲染状态，不真的拉起游戏——真实会话另有 e2e 探针覆盖。

   必须等一轮 `refreshTestSession` 跑完再改：开测弹窗每 2 秒向内核核对一次
   运行态，没有真实会话时会把运行条重新隐藏掉（renderTestRunning）。 */
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const modal = document.getElementById('modal-test');
  const bar = document.getElementById('mtRunning');
  const text = document.getElementById('mtRunningText');
  const startBtn = document.getElementById('btnStartTest');

  if (!modal || !bar) return { ok: false, reason: 'modal-test 不存在' };

  // 覆盖后续轮询的渲染结果，避免刚设置的运行条被下一次核对隐藏
  window.__prepFrozen = true;
  const freeze = window.setInterval(() => {
    if (!window.__prepFrozen) {
      window.clearInterval(freeze);
      return;
    }
    bar.hidden = false;
    text.textContent = '正在运行 opp开发测试2（PID 12345）';
    startBtn.setAttribute('aria-disabled', 'true');
    startBtn.textContent = '已有测试在运行';
  }, 60);

  await sleep(2400);

  return {
    ok: true,
    barVisible: !bar.hidden,
    barHeight: Math.round(bar.getBoundingClientRect().height),
    hasLogButton: Boolean(document.getElementById('btnShowLog')),
    hasStopButton: Boolean(document.getElementById('btnStopTest'))
  };
})();
