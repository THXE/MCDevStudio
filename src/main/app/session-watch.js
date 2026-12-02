'use strict';

/**
 * 日志窗跟随测试会话存活。
 *
 * 语义：由「启动测试」自动打开的日志窗，是本次测试的输出窗口，
 * 游戏进程一退出它就没有继续存在的理由，自动关掉即可。
 *
 * 为什么判断放在主进程：
 *   1. 窗口生命周期本来就归主进程管，判断和执行放在一处，不跨进程协商；
 *   2. 日志窗自己发现不了「静默退出」——它只在内核有增量日志时顺带查一次
 *      `test.status`，游戏一行新日志都没输出就退出时，它永远停在那里。
 *
 * 只对 followSession 打开的窗口生效：手动打开（或截图自动化）的日志窗
 * 是用来翻历史输出的，不该因为它打开时没有测试在跑就自己关掉。
 */

/**
 * 判定会话已结束到真正关窗之间的等待。
 *
 * 游戏退出瞬间内核还有最后几行输出要进缓冲，日志窗按 500ms 拉取，
 * 留出这一拍让尾部日志先渲染出来，不要让窗口在「还没显示最后一行」时消失。
 */
const LOG_CLOSE_DELAY_MS = 1200;

/** 会话存活轮询间隔 */
const LOG_SESSION_POLL_MS = 1000;

let logSessionTimer = null;
let logSessionPolling = false;
let logCloseTimer = null;
/** 当前日志窗是否跟随测试会话（渲染进程据此决定是否提示「即将关闭」） */
let logFollowsSession = false;

/**
 * @param {object} deps
 * @param {Function} deps.querySessionRunning 询问内核是否有测试在跑
 * @param {Function} deps.getWindow 取当前日志窗（可能为 null）
 * @param {Function} deps.onFollowStateChange 跟随状态变化回调
 */
function createSessionWatch(deps) {
  const { querySessionRunning, getWindow, onFollowStateChange } = deps;

  function stop() {
    if (logSessionTimer !== null) {
      clearInterval(logSessionTimer);
      logSessionTimer = null;
    }
    if (logCloseTimer !== null) {
      clearTimeout(logCloseTimer);
      logCloseTimer = null;
    }
    logSessionPolling = false;
    if (logFollowsSession) {
      logFollowsSession = false;
      if (typeof onFollowStateChange === 'function') onFollowStateChange(false);
    }
  }

  function isAlive() {
    const win = getWindow();
    return Boolean(win && !win.isDestroyed());
  }

  async function poll() {
    // 上一次请求还没回来就跳过这一拍，避免内核慢时请求堆积
    if (logSessionPolling) return;

    if (!isAlive()) {
      stop();
      return;
    }

    // 已经在倒计时关窗，不必重复判定
    if (logCloseTimer !== null) return;

    logSessionPolling = true;
    let running = null;
    try {
      running = await querySessionRunning();
    } finally {
      logSessionPolling = false;
    }

    if (running !== false) return;
    if (!isAlive()) return;

    // 先停掉轮询，再挂一个延时关闭：期间若用户又开了新测试就取消关闭
    if (logSessionTimer !== null) {
      clearInterval(logSessionTimer);
      logSessionTimer = null;
    }

    logCloseTimer = setTimeout(async () => {
      logCloseTimer = null;
      if (!isAlive()) return;

      // 复检：倒计时期间可能已经开了新会话，不能把新测试的日志窗关掉
      const stillRunning = await querySessionRunning();
      if (stillRunning !== false) {
        if (isAlive()) start();
        return;
      }

      const win = getWindow();
      if (win && !win.isDestroyed()) win.close();
    }, LOG_CLOSE_DELAY_MS);
  }

  function start() {
    if (logSessionTimer !== null || logCloseTimer !== null) return;
    if (!isAlive()) return;
    if (!logFollowsSession) {
      logFollowsSession = true;
      if (typeof onFollowStateChange === 'function') onFollowStateChange(true);
    }
    logSessionTimer = setInterval(poll, LOG_SESSION_POLL_MS);
  }

  return { start, stop, isFollowing: () => logFollowsSession };
}

module.exports = { createSessionWatch, LOG_CLOSE_DELAY_MS, LOG_SESSION_POLL_MS };
