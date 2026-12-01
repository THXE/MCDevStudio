'use strict';

/**
 * 登录与下载的主进程接线层。
 *
 * 职责边界（见 docs/登录与下载.md 第一节）：
 *   网络与密码学 —— 全在本层完成的 Node 侧
 *   本地状态与文件 —— Rust 内核
 *   界面 —— 渲染进程，只经 IPC 拿结构化结果
 *
 * 本文件只做「装配 + 通道注册 + 状态机」，具体协议实现在：
 *   login.js / urs.js / crypto.js / session-store.js  —— 登录
 *   mcs.js / downloader.js / installer.js             —— 下载
 *   captcha.js / captcha-window.js                    —— 447 风控窗口
 *
 * 敏感信息红线：密码、token、cookie 一律不进渲染进程，只回传
 * { state, user: { nickname, id, email } }。
 */

const { ipcMain, BrowserWindow } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * 内核 `download.check` 的整体超时。
 *
 * 校验是内核后台线程做的逐文件 MD5，结果只靠 `download.check.*` 通知或内核
 * 退出来兑现。若内核线程卡死、通知丢失且进程不退出，Promise 会永不 settle，
 * 安装流程永久挂起且监听器泄漏。这里给一个有上限的兜底：超时即按失败处理，
 * 由 installer 清暂存区并走错误路径。
 *
 * 取值 30 分钟：大游戏包逐文件 MD5 在慢盘上也可能较久，给足余量；
 * 但必须有上限，不能让界面无限等待。
 */
const KERNEL_CHECK_TIMEOUT_MS = 30 * 60 * 1000;

/* ============================================================
   懒加载依赖
   各模块由不同实现者交付，缺失时不能拖垮整个主进程启动：
   界面可以降级成「登录不可用」，但窗口必须能打开。
   ============================================================ */

/** 按需 require；模块缺失时返回 null 并记录原因，由调用方降级 */
function loadOptional(name) {
  try {
    return require(name);
  } catch (error) {
    console.error(`[ipc] 模块 ${name} 不可用：${error.message}`);
    return null;
  }
}

/* ============================================================
   登录状态机
   ============================================================ */

/**
 * 登录态。
 *
 * anonymous —— 未登录
 * challenge —— 已提交登录，正在等 447 验证窗口回调
 * signed    —— 已登录且凭据未过期
 * expired   —— 有账号记录但凭据过期，需要重新登录
 */
const authState = {
  state: 'anonymous',
  user: null,
  /** 内存中的会话（含 token/cookie），绝不外传 */
  session: null,
  /** 正在进行中的登录，用于阻止并发提交 */
  loginInFlight: null,
  /** 正在等待的 447 验证，{ cancel } */
  challenge: null
};

/**
 * 447 挑战信号。
 *
 * 登录一旦进入风控验证，就必须**立刻**把控制权还给渲染进程，
 * 让界面切到「等待安全验证」；验证结果稍后经 auth:changed 推送。
 * 这里用一次性 promise 做信号，而不是 `setTimeout` 猜一个时间窗——
 * 后者会把「真实错误」和「进入挑战」混为一谈，导致登录失败时
 * 调用方收不到任何错误，界面表现为点了没反应。
 */
let challengeSignal = null;

function challengeSignalPromise() {
  return new Promise((resolve) => {
    challengeSignal = () => resolve({ settled: false });
  });
}

function raiseChallengeSignal() {
  if (challengeSignal) {
    const resolve = challengeSignal;
    challengeSignal = null;
    resolve();
  }
}

/**
 * 对外暴露的登录态视图：剔除一切敏感字段。
 *
 * 允许外传的只有展示信息：昵称、ID、邮箱、头像 URL。
 * 头像 URL 是公开资源地址，不含凭据；但仍做一次协议白名单校验，
 * 避免把任意字符串当图片地址交给渲染进程。
 */
function authView() {
  const user = authState.user
    ? {
        nickname: authState.user.nickname || '',
        id: authState.user.id || '',
        email: authState.user.email || '',
        avatarUrl: safeImageUrl(authState.user.avatarUrl)
      }
    : null;
  return { state: authState.state, user };
}

/**
 * 只放行 http(s) 的图片地址。
 *
 * 头像来自服务端响应，属于外部输入：不做校验就等于让远端内容决定
 * 渲染进程会去加载什么。这里限制协议，非 http(s)（含 data:、file:）一律丢弃。
 * @param {unknown} value
 * @returns {string}
 */
function safeImageUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '';
  } catch {
    return '';
  }
}

/** 登录态变化时广播给所有窗口。只广播脱敏后的视图，凭据永不出主进程。 */
function broadcastAuth() {
  const payload = authView();
  BrowserWindow.getAllWindows().forEach((win) => {
    if (win.isDestroyed()) return;
    win.webContents.send('auth:changed', payload);
  });
  return payload;
}

function setAuthState(state, { user, session } = {}) {
  authState.state = state;
  if (user !== undefined) authState.user = user;
  if (session !== undefined) authState.session = session;
  if (state === 'anonymous') {
    authState.user = null;
    authState.session = null;
  }
  return broadcastAuth();
}

/* ============================================================
   下载运行态
   ============================================================ */

const downloadState = {
  /** 正在下载的版本，null 表示空闲 */
  running: null,
  /** 取消句柄，由下载实现注入 */
  cancel: null,
  /** 最近一次进度，供界面中途打开弹窗时回填 */
  lastProgress: null
};

function broadcastProgress(payload) {
  BrowserWindow.getAllWindows().forEach((win) => {
    if (win.isDestroyed()) return;
    win.webContents.send('download:progress', payload);
  });
}

/* ============================================================
   下载目录预检
   ============================================================ */

/**
 * 下载所需的最小剩余空间：4 GB。
 *
 * 依据（写死 2 GB 会放行「装不下」的目录，然后下到一半失败）：
 *   官方游戏包约 2.80 GB（docs/登录与下载.md 实测值）
 *   + 解压峰值：流程是「下载 zip → 解压到暂存区 → 校验 → 同卷 rename」，
 *     过程中 zip 与解压产物同时存在，峰值在 2.80 GB + 安装后体积（≈3 GB 量级）
 *   → 向上取到 4 GB。精确到字节没有意义（剩余空间本就是动态值），
 *     关键是别再放行必然失败的目录。
 */
const MIN_FREE_BYTES = 4 * 1024 ** 3;

/**
 * 下载开始前的目录预检。
 *
 * 为什么放在建 DownloadControl 之前：预检失败属于「任务还没启动」，
 * 若先置了 running 再失败，界面会看到一个已经结束但状态没清干净的任务，
 * 并且要等 catch 走完才恢复。这里让失败发生在任何状态变更之前。
 *
 * root 来自渲染进程（用户在目录选择框里挑的路径），属于外部输入：
 * 这是本文件里少数需要校验的边界之一。
 *
 * @param {string} root 用户选择的下载目录（绝对路径）
 * @returns {Promise<void>} 不满足条件时抛错，message 可直接展示
 */
async function checkDownloadRoot(root) {
  // 相对路径无法可靠地做后面几项检查（会按进程 cwd 解析，与用户所见不一致）
  if (!path.isAbsolute(root)) {
    throw new Error('下载目录必须是绝对路径');
  }

  let stats;
  try {
    stats = await fs.promises.stat(root);
  } catch {
    // 目录不存在与路径拼错对用户是同一件事：让他重选一个存在的目录
    throw new Error(`下载目录不存在：${root}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`下载目录不存在：${root}`);
  }

  // 可写性必须用**真实写探针**，不能用 fs.access(root, W_OK)。
  //
  // 实测（Windows）：对 icacls 造出的「只给 RX」目录，access(W_OK) 照样返回成功
  // ——Node 在 Windows 上的 W_OK 只看只读属性、不评估 ACL，而紧接着的 writeFile
  // 会立刻 EPERM。用 access 判等于放行一个必然失败的目录，用户要等下载阶段
  // 才看到权限错误，且那时已经建了 control、置了 running。
  //
  // 探针删不掉时不报错：文件名点开头且带随机后缀，残留既不干扰下载内容，
  // 也不会被目录扫描当成业务文件；反过来因删不掉而报「没有写入权限」是明确误报。
  const probe = path.join(
    root,
    `.mcdev-write-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    await fs.promises.writeFile(probe, '');
  } catch {
    throw new Error(`下载目录没有写入权限：${root}`);
  } finally {
    await fs.promises.unlink(probe).catch(() => {
      /* 见上面的取舍说明：不把「删不掉」升级成权限错误 */
    });
  }

  // 空间检查是「可选增强」：statfs 在部分平台/文件系统（网络盘、旧 Node）不可用，
  // 拿不到容量不代表目录不可写，跳过即可，不能因此中断下载。
  let freeBytes;
  try {
    const fsStats = await fs.promises.statfs(root);
    freeBytes = fsStats.bavail * fsStats.bsize;
  } catch (error) {
    console.warn('[ipc] 无法读取下载目录剩余空间，跳过空间检查：', error.message);
    return;
  }

  if (freeBytes < MIN_FREE_BYTES) {
    const freeGb = (freeBytes / 1024 ** 3).toFixed(1);
    const needGb = MIN_FREE_BYTES / 1024 ** 3;
    throw new Error(`下载目录剩余空间不足（剩余 ${freeGb} GB，至少需要 ${needGb} GB）`);
  }
}

/* ============================================================
   注册 IPC
   ============================================================ */

/**
 * @param {object} ctx
 * @param {Function} ctx.getMainWindow  取主窗口（验证窗口的 parent）
 * @param {Function} ctx.getCoreClient  取 sidecar 客户端（内核当前不可用时返回 null）
 */
function registerAuthAndDownloadIpc(ctx) {
  // 路径按 src/main 下的实际目录写：下载三件套在 download/，开发者数据在 devstats/。
  //
  // 这些相对路径曾经全指向 src/main/ 根目录，目录重构后没有跟着改。
  // 失败方式很隐蔽：loadOptional 吞掉异常并返回 null，界面拿到的是
  // 「模块不可用」而不是崩溃——开发者数据因此整块不可用，下载功能同样失效。
  const login = loadOptional('./login');
  const sessionStore = loadOptional('./session-store');
  const mcs = loadOptional('../download/mcs');
  const downloader = loadOptional('../download/downloader');
  const installer = loadOptional('../download/installer');
  const captcha = loadOptional('./captcha');
  const captchaWindow = loadOptional('./captcha-window');
  const devstats = loadOptional('../devstats/devstats');

  /* ── 登录态同步到内核 ── */

  /**
   * 尽力把登录态变更告知内核（不阻塞、不抛错）。
   *
   * 为什么必须由主进程推送：凭据是 DPAPI 加密落盘的（session-store.js），
   * 内核没有解密能力，它要的是**已解密**的明文会话 JSON，只能由主进程交过去。
   * 内核写到 auth/session.json 之后，test.start 才能拿到真实 token；此前全仓
   * 没有调用方，session.json 永不生成，测试永远拿到占位 token `mcdev-local-session`。
   *
   * 为什么不能 await、也不能抛错：内核可能还没起来（子进程未 spawn），也可能是
   * 未实现该方法的旧内核，而登录/退出是用户可见的主流程，不能因为内核能力缺失而
   * 失败——与 runInstall 里 kernelCommit 的降级口径一致，失败只记日志。
   *
   * 安全：session 含 token/cookies，这里只交给内核，绝不回传渲染进程。
   *
   * @param {string} method 内核方法名（auth.session.set / auth.session.clear）
   * @param {object} params 参数
   * @param {string} what 失败日志里的动作描述
   */
  function notifyKernelSession(method, params, what) {
    const core = ctx.getCoreClient();
    if (!core) return;
    const onFailure = (error) => {
      console.error(`[ipc] ${what}失败（不影响本地登录态）：`, error.message);
    };
    try {
      // 不 await：内核慢或方法未实现时不能拖住登录/退出的返回。
      // 挂上 catch 是必需的——fire-and-forget 的 rejection 否则会变成
      // unhandledRejection，在 Electron 主进程里直接打红字。
      core.invoke(method, params).catch(onFailure);
    } catch (error) {
      onFailure(error);
    }
  }

  /* ── 会话恢复 ── */

  /**
   * 启动时恢复登录态。
   *
   * 读不到会话就是匿名，不是错误。读到但已过期要转 expired，
   * 让界面提示「登录已过期」而不是假装未登录过。
   */
  async function restoreSession() {
    if (!sessionStore) return;
    try {
      const saved = await sessionStore.readSession();
      if (!saved) return;
      const expired = Number(saved.expiresAt) <= Date.now();
      authState.user = {
        nickname: saved.nickname || saved.email || '',
        id: saved.userId || '',
        email: saved.email || '',
        avatarUrl: saved.avatarUrl || ''
      };
      if (expired) {
        setAuthState('expired');
        return;
      }
      authState.session = saved;
      setAuthState('signed');
    } catch (error) {
      console.error('[ipc] 恢复登录态失败：', error.message);
    }
  }

  const restored = restoreSession();

  /**
   * 把当前已登录会话补推给内核。
   *
   * 为什么不能只在 restoreSession 里推：main.js 的装配顺序是
   * `registerIpc()` → `core.start()`，本层被注册时内核子进程还没 spawn，
   * 此刻推送只会拿到「业务内核未运行」，重启后内核永远拿不到会话。
   * 所以改为等内核 ready 之后补一次；登录成功时也会推（那时内核通常已就绪），
   * 两条路径共用同一个 notifyKernelSession，不另造一套登录态。
   */
  async function syncSessionToCore() {
    // await 恢复结果：ready 可能比 DPAPI 解密+读盘更早到，
    // 不等这一步会读到 authState.session 仍是 null，白白漏掉一次同步。
    await restored;
    if (authState.state !== 'signed' || !authState.session) return;
    notifyKernelSession('auth.session.set', { session: authState.session }, '同步登录态到内核');
  }

  // 内核可能已经在跑（接线层重复装配的自测场景），也可能要等 ready；
  // 两种都覆盖，语义不变：内核一可用就把会话交过去。
  //
  // 用常驻的 on 而不是 once：内核崩溃重启后同样会重新 emit ready，
  // 那时 session.json 可能已被清理，需要再交一次。多次推送是幂等的
  // （内核是覆盖写），比漏推安全。
  const handleCoreReady = () => {
    syncSessionToCore();
  };
  {
    const core = ctx.getCoreClient();
    if (core) {
      if (core.ready) syncSessionToCore();
      core.on('ready', handleCoreReady);
    }
  }

  /* ── auth 通道 ── */

  ipcMain.handle('auth:status', () => authView());

  ipcMain.handle('auth:login', async (_event, payload = {}) => {
    if (!login) throw new Error('登录模块不可用');

    const email = String(payload.email || '').trim();
    const password = String(payload.password || '');
    const keepLogin = payload.keepLogin !== false;

    if (!email) throw new Error('请输入账号');
    if (!password) throw new Error('请输入密码');
    if (authState.state === 'challenge') throw new Error('已有安全验证正在进行');
    if (authState.loginInFlight) throw new Error('登录正在进行中');

    // 447 回调：交给验证窗口；实现方负责在拿到 validate 后 resolve
    const onCaptcha = async (challenge) => {
      if (!captcha || !captchaWindow) {
        throw new Error('安全验证窗口不可用，暂时无法完成风控验证');
      }
      authState.challenge = {};
      setAuthState('challenge', { user: authState.user });
      // 通知 auth:login 立刻返回，让界面切到「等待安全验证」
      raiseChallengeSignal();
      try {
        const result = await captcha.startCaptcha({
          captchaId: challenge.captchaId,
          parent: ctx.getMainWindow()
        });
        if (!result || result.cancelled) return null;
        return result.validate || null;
      } finally {
        authState.challenge = null;
      }
    };

    authState.loginInFlight = login
      .loginWithEmail({ email, password, keepLogin, onCaptcha })
      .then(async (session) => {
        // 落盘：只有用户选了「保持登录」才写
        if (keepLogin && sessionStore) {
          await sessionStore.writeSession(session).catch((error) => {
            // 写盘失败不影响本次登录可用，但要让用户知道下次要重登
            console.error('[ipc] 保存登录凭据失败：', error.message);
          });
        }
        authState.session = session;
        // 会话里已带脱敏后的展示信息，这里只取它构造 user
        authState.user = {
          nickname: session.nickname || session.email || '',
          id: session.userId || '',
          email: session.email || '',
          avatarUrl: session.avatarUrl || ''
        };
        setAuthState('signed');
        // 会话交内核落盘：test.start 的 token/user_id 由内核从这里读。
        // 放在 writeSession 之后、setAuthState 之后：本地登录态已经成立，
        // 内核同步是下游动作，失败不该回滚用户已经成功的登录。
        notifyKernelSession('auth.session.set', { session }, '同步登录态到内核');
        return authView();
      })
      .catch((error) => {
        // 用户主动取消验证不算失败态：回到「有账号记录但未登录」或匿名
        if (error && error.code === 'AUTH_CANCELLED') {
          setAuthState(authState.user ? 'expired' : 'anonymous');
          return authView();
        }
        setAuthState(authState.user ? 'expired' : 'anonymous');
        throw error;
      })
      .finally(() => {
        authState.loginInFlight = null;
      });

    // 关键：447 要「不阻塞」——验证窗口一弹出就得把控制权还给界面，
    // 让表单能切到「等待安全验证」；其余情况（成功/失败）必须把结果
    // 原样回给调用方，否则界面上表现为「点了没反应」。
    //
    // 用显式的挑战信号判断，不用时间 race：race 会连真实错误一起吞掉。
    const firstSettled = await Promise.race([
      authState.loginInFlight.then(
        (value) => ({ settled: true, value }),
        (error) => ({ settled: true, error })
      ),
      challengeSignalPromise()
    ]);

    if (firstSettled.settled) {
      if (firstSettled.error) throw firstSettled.error;
      return firstSettled.value;
    }

    // 进入挑战态：返回 challenge，后续结果经 auth:changed 推送
    return authView();
  });

  ipcMain.handle('auth:logout', async () => {
    authState.session = null;
    if (sessionStore) {
      await sessionStore.clearSession().catch((error) => {
        console.error('[ipc] 清除登录凭据失败：', error.message);
      });
    }
    setAuthState('anonymous');
    // 内核侧同样要清：留着 session.json 会让下一次 test.start 拿着
    // 已退出账号的 token 去连服务器，表现为「退出后测试反而 401」。
    notifyKernelSession('auth.session.clear', {}, '清除内核登录态');
    return authView();
  });

  ipcMain.handle('auth:cancelChallenge', async () => {
    // 顺序很重要：先关验证窗口，让 startCaptcha 以 cancelled 结算，
    // 442/447 的等待链才会继续往下走并抛 AUTH_CANCELLED，
    // 由上面的 catch 把状态从 challenge 复位。
    if (captchaWindow && typeof captchaWindow.closeCaptchaWindow === 'function') {
      captchaWindow.closeCaptchaWindow();
    }

    // 等待登录链路自己收敛（最多 2 秒），这样调用方拿到的状态是最终态，
    // 而不是刚点「取消」、状态还停在 challenge 的中间态。
    if (authState.loginInFlight) {
      await Promise.race([
        authState.loginInFlight.catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 2000))
      ]);
    }

    // 兜底：链路若因故没复位，这里强制回到可重试状态，
    // 否则界面会永远卡在「等待安全验证」。
    if (authState.state === 'challenge') {
      setAuthState(authState.user ? 'expired' : 'anonymous');
    }

    return authView();
  });

  /* ── download 通道 ── */

  /**
   * 取（或建立）MCS 会话。
   *
   * 令牌只驻留内存，且与「哪次登录」绑死：Cookie 变了就必须重新换令牌，
   * 否则会拿着旧账号的令牌去拉清单。这里用 cookie 的指纹判定是否换了账号。
   */
  let mcsClient = null;
  let mcsCookieFingerprint = null;

  async function ensureMcsClient() {
    if (!mcs || !authState.session) {
      throw new Error('请先登录开发者账号');
    }
    // 国内通道的凭据在 cookies 表里；海外通道是 token，buildCookieHeader 会
    // 把它摊成 oversea_authcode。两种形态统一由它处理，接线层不自己拼。
    const cookie = sessionStore
      ? sessionStore.buildCookieHeader(authState.session)
      : '';

    if (!cookie) throw new Error('请先登录开发者账号');

    const fingerprint = crypto.createHash('sha256').update(cookie).digest('hex');
    if (!mcsClient) mcsClient = new mcs.McsClient();

    // Cookie 变了 → 旧令牌与旧清单都不能再用
    if (fingerprint !== mcsCookieFingerprint) {
      mcsClient.clearSession();
      catalogCache = null;
      mcsCookieFingerprint = fingerprint;
    }

    if (!mcsClient.hasValidSession()) {
      await mcsClient.authenticateDeveloper(cookie);
    }
    return mcsClient;
  }

  /** 清单缓存：同一登录态下没必要每次开弹窗都重拉 */
  let catalogCache = null;

  ipcMain.handle('download:list', async (_event, payload = {}) => {
    if (!mcs) throw new Error('下载模块不可用');
    const client = await ensureMcsClient();

    const force = Boolean(payload.force);
    if (catalogCache && !force) return catalogCache;

    const catalog = await client.catalog();
    catalogCache = {
      packages: catalog.packages,
      stableVersion: catalog.stableVersion,
      skipped: catalog.skipped
    };
    return catalogCache;
  });

  ipcMain.handle('download:start', async (_event, payload = {}) => {
    if (!mcs || !downloader || !installer) throw new Error('下载模块不可用');
    if (downloadState.running) throw new Error('已有下载任务在进行中');

    const version = String(payload.version || '');
    const root = String(payload.root || '');
    if (!version) throw new Error('请选择游戏版本');
    if (!root) throw new Error('请先选择下载目录');

    // 先同步占位 running，再做任何 await：否则两次并发 download:start 可在
    // 目录预检的 await 处交错，双双通过上面的 running 检查，产生两个并发
    // 安装任务，破坏「单任务」约束。预检失败时由 catch 复位。
    downloadState.running = version;

    // 关键顺序修正：
    // 取消控制器必须**在任何网络请求之前**建立并把 running 置位。
    //
    // 之前的写法是先 await 清单、再建 control，导致「拉清单」这段时间里
    // 界面已经显示「正在下载补丁清单」并允许点取消，但主进程既没有
    // running 标记、也没有可 cancel 的对象——取消请求变成空操作，
    // 界面就永远停在 0% 且按钮变灰后退不出来。
    // （实测现象：点开始后 allStages=[]，一个进度事件都没有。）
    //
    // 目录预检插在更前面：它失败时任务根本还没开始，不应该留下任何
    // running 状态。因此 control 改为在 try 内创建，catch 里按需判空。
    let control = null;

    const emit = (progress) => {
      downloadState.lastProgress = progress;
      broadcastProgress(progress);
    };

    try {
      // 预检必须在建 control 与置 running 之前：目录不可用时直接终态，
      // 界面拿到的就是一条明确的「目录不存在/无权限/空间不足」。
      await checkDownloadRoot(root);

      control = new downloader.DownloadControl();
      downloadState.cancel = () => control.cancel();

      // 一旦用户在此之前点了取消，后续每一步都要能停下来
      const guard = () => {
        if (control.cancelled) {
          const error = new Error('下载已取消');
          error.code = 'DOWNLOAD_CANCELLED';
          throw error;
        }
      };

      emit({
        stage: 'catalog',
        version,
        received: 0,
        total: 0,
        fraction: null,
        message: '正在读取版本清单'
      });

      // 让出事件循环：保证上面的 running 状态能先被取消请求看到，
      // 否则同一个 tick 内点击取消会落空。
      await new Promise((resolve) => setImmediate(resolve));
      guard();

      const client = await ensureMcsClient();
      guard();

      // 版本必须来自刚拉到的清单：安装时清单里已没有这个版本就要明确报错，
      // 不能拿缓存的旧地址硬下（契约：版本可能「安装时消失」）
      const catalog = await client.catalog();
      catalogCache = {
        packages: catalog.packages,
        stableVersion: catalog.stableVersion,
        skipped: catalog.skipped
      };
      const target = catalog.packages.find((item) => item.version === version);
      if (!target) {
        throw new Error(`游戏版本 ${version} 已不在可下载清单中，请刷新后重选`);
      }
      guard();

      startInstallRun({ client, control, target, version, root, emit });
      return { accepted: true };
    } catch (error) {
      // 准备阶段就失败（含目录预检失败、用户在拉清单时取消）：直接把终态推给界面，
      // 否则按钮会一直是「取消下载」退不出来。
      //
      // control 可能还是 null（预检在建它之前就抛了），所以判取消要判空：
      // 不加这一步，目录不可用时会变成 TypeError，界面拿到的错误文案
      // 就成了一句跟目录无关的内部报错。
      downloadState.running = null;
      downloadState.cancel = null;
      const cancelled =
        (error && error.code === 'DOWNLOAD_CANCELLED') ||
        Boolean(control && control.cancelled);
      emit({
        stage: cancelled ? 'cancelled' : 'error',
        version,
        received: 0,
        total: 0,
        fraction: null,
        message: cancelled ? '下载已暂停，重试时会继续' : error.message || '下载失败'
      });
      return { accepted: false, error: error.message };
    }
  });

  /**
   * 真正开始后台安装。
   *
   * 抽出来是因为 download:start 的返回必须尽快（界面不等它），
   * 而安装本身要跑几分钟。
   */
  function startInstallRun({ client, control, target, version, root, emit }) {
    runInstall({ client, control, target, version, root, emit }).catch((error) => {
      // 判定取消要同时看「错误码」与「控制位」：
      // 取消可能发生在下载器的任一 await 期间，底层抛的未必是
      // DownloadCancelledError（例如传输层 ECONNRESET）。
      // 只看错误码会把用户主动取消显示成「下载失败」，且 cancelled
      // 终态不推送，界面上的面板就永远关不掉。
      const cancelled =
        (error && error.code === 'DOWNLOAD_CANCELLED') || Boolean(control && control.cancelled);
      emit({
        stage: cancelled ? 'cancelled' : 'error',
        version,
        received: 0,
        total: 0,
        fraction: null,
        // message 只作展示，界面判断状态必须看 stage
        message: cancelled ? '下载已暂停，重试时会继续' : error.message || '下载失败'
      });
    }).finally(() => {
      downloadState.running = null;
      downloadState.cancel = null;
    });
  }

  /**
   * 下载并安装一个版本（契约 3.1 的九步中第 5~9 步）。
   *
   * 临时文件统一放内核给的 downloads 目录，成功后再由 installer 解压、
   * 校验、原子提交到 games/<version>。任何一步失败都按错误码区分
   * 「删缓存重下」还是「保留缓存」。
   */
  async function runInstall({ client, control, target, version, root, emit }) {
    const paths = await resolvePaths(root);

    // ⑤ 签名 URL
    const patchUrl = mcs.signMcsDownload(target.patchUrl);
    const zipUrl = mcs.signMcsDownload(target.zipUrl || mcs.deriveZipUrl(target.patchUrl));

    // ⑥ patch.json：有官方 md5，必须校验
    //
    // 注意：这里**不能**把 MCS 客户端传给下载器。
    // McsClient.request(resource, data) 是「相对路径 + JSON POST + user-token」的
    // 业务接口，而下载器需要的是「完整 URL + GET 流」。两者签名不同，
    // 传错会导致下载器把完整 CDN URL 当成资源路径发给游戏服务，
    // 表现为下载一开始就报 HTTP 错误（曾实测为「下载连接失败（MCS_HTTP）」）。
    // 下载走签名 URL 直连 CDN，本来就不需要 MCS 令牌。
    const patchPath = path.join(paths.downloads, `${version}-patch.json`);
    emit({
      stage: 'patch',
      version,
      received: 0,
      total: 0,
      fraction: 0,
      message: '下载游戏清单'
    });
    await downloader.downloadManaged(null, patchUrl, patchPath, {
      expectedMd5: target.patchMd5,
      control,
      version,
      // patch.json 可能有 10MB+，必须给进度：否则「正在下载补丁清单」
      // 会长时间停在 0% 不动，看起来像卡死。
      onProgress: emit
    });
    const patchText = await fs.promises.readFile(patchPath, 'utf8');

    // ⑦ 游戏包：无整包摘要，完整性交给 patch.json 的逐文件 MD5
    const zipPath = path.join(paths.downloads, `minecraft-${version}.zip`);
    await downloader.downloadManaged(null, zipUrl, zipPath, {
      control,
      version,
      onProgress: emit
    });

    // ⑧⑨ 解压 → 校验 → 原子提交
    //
    // 分工：解压只能在 Node 侧做（Rust 零依赖没有 zip 库），
    //       校验与提交交给内核（文件系统操作是内核职责，且它已有 md5）。
    // 校验走 `download.check`（异步后台线程，逐文件 MD5 + 白名单清理），
    // 提交走 `download.commit`（自己写 patch.json 与 .mcdev-game.json，并清暂存区），
    // 因此给 installer 传一个「只解压、不写元数据」的校验/提交回调。内核不可用
    // 或未实现对应方法时，校验与提交各自降级回 Node 侧实现（语义不变）。
    //
    // registration 记录内核的登记结果（见 kernelCommit）：commit 成功但登记
    // 失败时，这里要把事实带给界面，不能让用户以为进了列表却找不到。
    let registration = null;

    const kernelCommit = async (stageDir, destination) => {
      const core = ctx.getCoreClient();

      // 内核不可用或未实现 download.commit 时走本地 rename 降级。
      // 此时 installer 因 commitHandlesMetadata=true 不会写元数据，而
      // defaultCommit 只做 rename——若不补写，目标目录会既无 patch.json
      // 也无 .mcdev-game.json 却仍返回 installed，属「假装成功」。
      const writeStageMetadata = async () => {
        const meta = {
          version,
          patchMd5: target.patchMd5,
          architecture: target.architecture || 'unknown',
          channels: target.channels || [],
          clientType: target.clientType || 'opengl'
        };
        await fs.promises.writeFile(
          path.join(stageDir, installer.PATCH_NAME),
          patchText,
          'utf8'
        );
        await installer.writeGameMetadata(stageDir, meta);
      };

      if (!core) {
        await writeStageMetadata();
        return installer.defaultCommit(stageDir, destination);
      }
      try {
        const result = await core.invoke('download.commit', {
          stage: stageDir,
          version,
          root,
          meta: {
            version,
            patchMd5: target.patchMd5,
            architecture: target.architecture || 'unknown',
            channels: target.channels || [],
            clientType: target.clientType || 'opengl'
          },
          patchText
        });
        // 登记结果必须留着：内核返回 registered:false 表示「文件已落盘但没进
        // 游戏列表」，用户不手动导入就永远看不到这个版本。旧内核没有该字段，
        // 此时视为「不适用」而不是失败，不能误报。
        if (result && result.registered === false) registration = false;
        else registration = true;
        return result;
      } catch (error) {
        // 内核还是旧版本（未实现该方法）时不能把下载卡死，退回本地 rename
        if (error && /未实现的方法/.test(error.message || '')) {
          await writeStageMetadata();
          return installer.defaultCommit(stageDir, destination);
        }
        throw error;
      }
    };

    // 拦截终态 done 事件：把「已安装但未登记」的事实带出去。
    //
    // 为什么在这里拦截而不是改 installer：installer 不认识「登记」这件事
    // （它是通用安装器），而且 installer.js 不在本次写作用域内。
    // done 的 message 会被渲染层展示，注册字段 registered 供前端做更明确的提示。
    const emitProgress = (progress) => {
      if (progress && progress.stage === 'done' && registration === false) {
        console.error(
          `[ipc] 游戏 ${version} 已安装但内核未登记到游戏列表（download.commit registered=false）`
        );
        emit({
          ...progress,
          registered: false,
          // 文案要能让用户自助：说明「装好了」+「列表里没有」+「怎么办」
          message: `游戏 ${version} 已安装，但未能加入游戏列表，请在游戏页手动导入`
        });
        return;
      }
      emit(progress);
    };

    return installer.installGame({
      zipPath,
      patchText,
      destination: path.join(root, version),
      versionsRoot: root,
      meta: {
        version,
        patch_md5: target.patchMd5,
        architecture: target.architecture || 'unknown',
        channels: target.channels || [],
        client_type: target.clientType || 'opengl'
      },
      control,
      // 用包装后的 emit：只影响 done 事件的文案与附加字段，其余进度原样透传
      onProgress: emitProgress,
      // 校验交给内核 download.check（异步后台线程 + 通知），与 commit 同源：
      // 内核不可用或未实现时降级回 Node 侧 verifyGameFiles。
      // patchText 在这里闭包捕获，verify 的签名仍是 installer 约定的
      // (stage, hashes, { control, onProgress, version })。
      verify: (stageDir, hashes, verifyOptions) =>
        kernelVerify(stageDir, hashes, patchText, verifyOptions),
      // 元数据与提交都交给内核：内核会自己写 patch.json 与 .mcdev-game.json，
      // installer 若同时也写一遍，两处字段一旦漂移就会不一致。
      commitHandlesMetadata: true,
      commit: kernelCommit
    });
  }

  /**
   * 用内核的异步校验替换 Node 侧 verifyGameFiles（契约 3.8 的「校验」落进内核）。
   *
   * 流程：invoke `download.check` 拿到 `{ started: true }` 后，内核在后台线程
   * 做「拒绝符号链接 → 裁剪根目录 → 清单外删文件 → 逐文件 MD5」，结果走
   * `download.check.progress / done / failed / cancelled` 通知，本函数负责翻译：
   *
   *   - progress      按会话约定映射为 `{ stage: 'check', fraction: percent/100, ... }`，
   *                   渲染层据此显示百分比进度条（字节提示隐藏）。
   *   - done          校验通过，installer 忽略 verify 返回值。
   *   - failed        带 kind/code（与 JSON-RPC 错误体一致）：
   *                   InvalidParam = 包内容不可信（MD5 不符/缺文件/符号链接/无唯一根）
   *                   → GAME_VERIFY_FAILED + deleteCache，installer 删 zip 并追加
   *                   「重试将重新下载」；Io/NotFound = 磁盘状态 → GAME_IO，保留缓存。
   *   - cancelled     内核侧已取消 → DownloadCancelledError，外层归一为 cancelled 终态。
   *
   * 取消：安装流程的 control 由主进程持有，这里每 200ms 轮询一次，一旦被取消就
   * fire-and-forget 调内核 `download.check.cancel`（幂等），并抛 DownloadCancelledError。
   *
   * 监听时序：先挂 notification/exit 监听再 invoke，防住「内核在线程启动瞬间就发
   * 0% 进度、invoke 响应还没回来」的丢通知竞态。
   *
   * 降级：内核未就绪或未实现该方法（/未实现的方法/）时回退 Node 侧 verifyGameFiles，
   * 语义与行为完全一致（GAME_VERIFY_FAILED + deleteCache）。
   *
   * @param {string} stageDir 已解压的暂存目录
   * @param {Map<string,string>} hashes 清单（路径 → md5），传给降级路径
   * @param {string} patchText patch.json 原文（内核在校验线程里自己解析）
   * @param {object} options { control, onProgress, version }
   */
  async function kernelVerify(stageDir, hashes, patchText, { control, onProgress, version }) {
    const core = ctx.getCoreClient();
    const fallback = () => installer.verifyGameFiles(stageDir, hashes, { control, onProgress, version });
    if (!core) return fallback();

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutTimer = null;
      const cleanup = () => {
        core.removeListener('notification', onNotification);
        core.removeListener('exit', onExit);
        if (poll) clearInterval(poll);
        if (timeoutTimer) clearTimeout(timeoutTimer);
      };
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const onNotification = (method, params) => {
        if (method === 'download.check.progress') {
          // 内核进度是「已完成清单条目数 / 总数」的百分比，渲染层据此画条。
          // received/total 传 0：渲染层 `total>0 || received>0` 才显示字节提示，
          // 内核没有字节口径，隐藏提示只留百分比条与阶段文案。
          if (typeof onProgress === 'function' && params && typeof params.percent === 'number') {
            const fraction = Math.min(1, Math.max(0, params.percent / 100));
            onProgress({
              stage: 'check',
              version: version || null,
              received: 0,
              total: 0,
              fraction,
              message: '校验游戏文件'
            });
          }
          return;
        }
        if (method === 'download.check.done') {
          settle(resolve, params);
        } else if (method === 'download.check.failed') {
          settle(reject, mapCheckFailed(params));
        } else if (method === 'download.check.cancelled') {
          settle(reject, new downloader.DownloadCancelledError());
        }
      };
      // 内核崩溃：不能一直挂到超时，立刻失败（installer 会清暂存区，外层报错）
      const onExit = () => settle(reject, new Error('校验进程意外退出'));
      // 用户取消：轮询发现后通知内核停止，本地直接按取消终态处理
      const poll = setInterval(() => {
        if (control && control.cancelled) {
          // fire-and-forget：内核可能正在退出，cancel 失败不影响本地取消语义
          core.invoke('download.check.cancel').catch(() => {});
          settle(reject, new downloader.DownloadCancelledError());
        }
      }, 200);
      // 整体超时兜底：内核线程卡死、通知丢失且进程不退出时，
      // 不能让 Promise 永不 settle（否则安装永久挂起、监听器泄漏）。
      timeoutTimer = setTimeout(() => {
        settle(
          reject,
          new installer.InstallError(
            '内核校验超时未返回结果，请重试或检查内核进程状态',
            'GAME_IO'
          )
        );
      }, KERNEL_CHECK_TIMEOUT_MS);
      core.on('notification', onNotification);
      core.on('exit', onExit);
      // 先挂监听再发起：内核线程可能在响应返回前就发第一条 0% 进度，
      // 监听已就位才能收到，界面才能立刻切进度视图。
      core.invoke('download.check', { stage: stageDir, patchText }).catch((error) => {
        if (error && /未实现的方法/.test(error.message || '')) {
          // 旧内核：退回 Node 侧校验，语义不变
          settle(resolve, fallback());
        } else {
          // 参数/清单错误等同步失败直接透传（与 kernelCommit 口径一致）
          settle(reject, error);
        }
      });
    });
  }

  /**
   * 把内核 `download.check.failed` 通知翻译成 installer 能识别的错误。
   * kind/code 与 JSON-RPC 错误体一致（AppError.to_json）。
   */
  function mapCheckFailed(params = {}) {
    const message = params.message || '游戏文件校验失败';
    // InvalidParam：包内容不可信（MD5 不符 / 文件缺失 / 符号链接 / 无唯一游戏根）
    if (params.kind === 'InvalidParam') {
      return new installer.InstallError(message, 'GAME_VERIFY_FAILED', { deleteCache: true });
    }
    // Io / NotFound / 其它：磁盘状态问题，保留缓存重试
    return new installer.InstallError(message, 'GAME_IO');
  }

  /** 解析下载目录：优先内核给的，内核未就绪时用临时目录兜底 */
  async function resolvePaths(root) {
    const core = ctx.getCoreClient();
    if (core) {
      try {
        const paths = await core.invoke('download.paths', { root });
        return {
          downloads: paths.downloads || path.join(root, '.mcdev-downloads'),
          games: paths.games || root
        };
      } catch {
        /* 内核未实现时走兜底 */
      }
    }
    return { downloads: path.join(root, '.mcdev-downloads'), games: root };
  }

  ipcMain.handle('download:cancel', () => {
    if (downloadState.cancel) downloadState.cancel();
    return { ok: true };
  });

  /* ── devstats 通道 ── */

  /**
   * 开发者平台数据概览。
   *
   * 契约（docs/开发者数据.md 3.1）：**永远 resolve**，结果由 state 表达。
   * 界面不需要 try/catch，也不会因为一次统计请求失败就弹全局错误，
   * 数据区自己显示一行错误文案加一个重试按钮即可。
   */
  ipcMain.handle('devstats:overview', async () => {
    if (!devstats) {
      return {
        state: 'error',
        message: '开发者数据模块不可用',
        fetchedAt: Date.now(),
        overview: null
      };
    }

    // 未登录时直接返回，不发网络请求：服务端只会回 no_login，白跑一次往返。
    // Cookie 的拼法交给 session-store，接线层不自己拼（国内是 cookies 表，
    // 海外是 token 摊成 oversea_authcode，两种形态它都处理了）。
    const cookie =
      authState.state === 'signed' && sessionStore
        ? sessionStore.buildCookieHeader(authState.session)
        : '';
    if (!cookie) {
      return {
        state: 'expired',
        message: '请先登录开发者账号',
        fetchedAt: Date.now(),
        overview: null
      };
    }

    try {
      const overview = await devstats.fetchOverview(cookie);
      return { state: 'ok', message: '', fetchedAt: Date.now(), overview };
    } catch (error) {
      // 凭据过期是预期内的业务结果，不是程序错误：映射成 expired 让界面提示
      // 重新登录，而不是在数据区弹一条红色错误行。
      if (error && error.code === 'DEVDATA_NO_LOGIN') {
        return {
          state: 'expired',
          message: '登录已过期，请重新登录开发者账号',
          fetchedAt: Date.now(),
          overview: null
        };
      }
      return {
        state: 'error',
        message: error.message || '开发者数据获取失败',
        fetchedAt: Date.now(),
        overview: null
      };
    }
  });

  /* ── 退出清理 ── */

  return {
    dispose() {
      if (captchaWindow && typeof captchaWindow.closeCaptchaWindow === 'function') {
        captchaWindow.closeCaptchaWindow();
      }
      if (downloadState.cancel) downloadState.cancel();
      // 摘掉 ready 监听：本层被重新装配时（自测脚本会重复 register），
      // 旧闭包还挂在 CoreClient 上会一直持有已废弃的 authState 引用。
      const core = ctx.getCoreClient();
      if (core && typeof core.removeListener === 'function') {
        core.removeListener('ready', handleCoreReady);
      }
    }
  };
}

module.exports = { registerAuthAndDownloadIpc, authView };
