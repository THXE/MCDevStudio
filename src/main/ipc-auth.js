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
   注册 IPC
   ============================================================ */

/**
 * @param {object} ctx
 * @param {Function} ctx.getMainWindow  取主窗口（验证窗口的 parent）
 * @param {Function} ctx.getCoreClient  取 sidecar 客户端（内核当前不可用时返回 null）
 */
function registerAuthAndDownloadIpc(ctx) {
  const login = loadOptional('./login');
  const sessionStore = loadOptional('./session-store');
  const mcs = loadOptional('./mcs');
  const downloader = loadOptional('./downloader');
  const installer = loadOptional('./installer');
  const captcha = loadOptional('./captcha');
  const captchaWindow = loadOptional('./captcha-window');
  const devstats = loadOptional('./devstats');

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
  restoreSession();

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
      authState.challenge = { cancelled: false };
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
    return authView();
  });

  ipcMain.handle('auth:cancelChallenge', async () => {
    // 顺序很重要：先关验证窗口，让 startCaptcha 以 cancelled 结算，
    // 442/447 的等待链才会继续往下走并抛 AUTH_CANCELLED，
    // 由上面的 catch 把状态从 challenge 复位。
    if (captchaWindow && typeof captchaWindow.cancelCaptcha === 'function') {
      captchaWindow.cancelCaptcha();
    }
    if (authState.challenge) authState.challenge.cancelled = true;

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

    // 关键顺序修正：
    // 取消控制器必须**在任何网络请求之前**建立并把 running 置位。
    //
    // 之前的写法是先 await 清单、再建 control，导致「拉清单」这段时间里
    // 界面已经显示「正在下载补丁清单」并允许点取消，但主进程既没有
    // running 标记、也没有可 cancel 的对象——取消请求变成空操作，
    // 界面就永远停在 0% 且按钮变灰后退不出来。
    // （实测现象：点开始后 allStages=[]，一个进度事件都没有。）
    const control = new downloader.DownloadControl();
    downloadState.running = version;
    downloadState.cancel = () => control.cancel();

    const emit = (progress) => {
      downloadState.lastProgress = progress;
      broadcastProgress(progress);
    };

    // 一旦用户在此之前点了取消，后续每一步都要能停下来
    const guard = () => {
      if (control.cancelled) {
        const error = new Error('下载已取消');
        error.code = 'DOWNLOAD_CANCELLED';
        throw error;
      }
    };

    try {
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
      // 准备阶段就失败（含用户在拉清单时取消）：直接把终态推给界面，
      // 否则按钮会一直是「取消下载」退不出来。
      downloadState.running = null;
      downloadState.cancel = null;
      const cancelled =
        (error && error.code === 'DOWNLOAD_CANCELLED') || control.cancelled;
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
    // 内核的 commit 会自己写 patch.json 与 .mcdev-game.json，并清暂存区，
    // 因此给 installer 传一个「只解压、不写元数据」的提交回调。
    const kernelCommit = async (stageDir, destination) => {
      const core = ctx.getCoreClient();
      if (!core) return installer.defaultCommit(stageDir, destination);
      try {
        await core.invoke('download.commit', {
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
      } catch (error) {
        // 内核还是旧版本（未实现该方法）时不能把下载卡死，退回本地 rename
        if (error && /未实现的方法/.test(error.message || '')) {
          return installer.defaultCommit(stageDir, destination);
        }
        throw error;
      }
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
      onProgress: emit,
      // 元数据与提交都交给内核：内核会自己写 patch.json 与 .mcdev-game.json，
      // installer 若同时也写一遍，两处字段一旦漂移就会不一致。
      commitHandlesMetadata: true,
      commit: kernelCommit
    });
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
      if (captchaWindow && typeof captchaWindow.cancelCaptcha === 'function') {
        captchaWindow.cancelCaptcha();
      }
      if (downloadState.cancel) downloadState.cancel();
    }
  };
}

module.exports = { registerAuthAndDownloadIpc, authView };
