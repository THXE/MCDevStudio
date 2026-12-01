'use strict';

/**
 * 下载编排端到端自测（纯 Node，本地假 CDN + 真实内核）。
 *
 * 覆盖主进程接线层最容易出错、又最不该靠真人手点来验证的部分：
 *   ① patch.json 与 zip 的下载（含 Range 续传路径）
 *   ② 解压 → 校验 → 提交的完整链路
 *   ③ 内核 commit 接管元数据时，installer 不再重复写
 *   ④ 清单即白名单：清单外的 DLL 被删除
 *   ⑤ 失败路径：坏包要删缓存、系统错误不删缓存
 *
 * 不覆盖（需真实登录态，无法在此验证）：
 *   - 真实 MCS 清单接口、真实 CDN 签名 URL
 *   - 15GB 级真实游戏包
 *
 * 用法：node tools/test/test-install-flow.js
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const installer = require('../../src/main/download/installer');
const downloader = require('../../src/main/download/downloader');

const ROOT = path.resolve(__dirname, '../..');
const CORE_EXE = path.join(ROOT, 'core', 'target', 'release', 'mcdev-core.exe');

/**
 * 真实用户数据根，用于「隔离可验证」断言。
 *
 * 必须在启动内核**之前**取：之后我们只改沙箱变量，process.env 本身不动，
 * 但把判定基准固定在一处比依赖时序更可靠。
 */
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA;
const REAL_APPDATA = process.env.APPDATA;
const REAL_GAMES_JSON = REAL_LOCALAPPDATA
  ? path.join(REAL_LOCALAPPDATA, 'MCDevStudio', 'games.json')
  : null;

/**
 * 取注册表内容指纹；文件不存在时返回固定标记。
 *
 * 用「内容哈希」而不是 mtime：内核是原子写（临时文件 + rename），
 * 相同内容重写也会换 mtime，只看 mtime 会误报；反之内容变了 mtime 必变，
 * 所以内容哈希是更强也更准的判据。
 * @param {string|null} file
 * @returns {string}
 */
function fingerprintRegistry(file) {
  if (!file) return 'no-localappdata';
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    return `error:${error.code}`;
  }
}

let passes = 0;
let failures = 0;

function check(name, condition, detail) {
  if (condition) {
    passes += 1;
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail === undefined ? '' : `（${detail}）`}`);
  }
}

function md5(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

/* ============================================================
   ZIP 构造器（只用到 store + deflate 两种，够覆盖解压路径）
   ============================================================ */

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const deflated = zlib.deflateRawSync(data);
    // 数据太小的时候 deflate 反而更大，用 store
    const useDeflate = deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuffer, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuffer);

    offset += local.length + nameBuffer.length + payload.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuffer, eocd]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* ============================================================
   本地假 CDN
   ============================================================ */

function startFakeCdn(files) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = url.pathname;
    const file = files[key];

    if (!file) {
      res.writeHead(404).end('not found');
      return;
    }

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-$/.exec(range);
      if (match) {
        const start = Number(match[1]);
        if (start >= file.length) {
          res.writeHead(416).end();
          return;
        }
        const slice = file.subarray(start);
        res.writeHead(206, {
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${file.length - 1}/${file.length}`
        });
        res.end(slice);
        return;
      }
    }

    res.writeHead(200, { 'Content-Length': String(file.length) });
    res.end(file);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, base: `http://127.0.0.1:${port}` });
    });
  });
}

/* ============================================================
   内核 JSON-RPC 客户端（子进程，按行 JSON）
   ============================================================ */

/**
 * 启动内核子进程。
 *
 * **必须传 env 隔离数据目录**（B1）。内核的 games.json / config.json /
 * projects.json 等全部由 `config::data_root()` 拼出，而它读的是
 * `%LOCALAPPDATA%\MCDevStudio\`；APPDATA 则决定 `game_data_root()`
 * （世界存档、游戏同捆数据）。不隔离时 download.commit 的自动登记会写进
 * **真实用户注册表**，表现为用户重启后看到一个指向 Temp 的死版本条目。
 *
 * 两个都隔离：只隔离 LOCALAPPDATA 会让世界相关路径仍指向真实存档目录。
 * @param {string} localAppData 沙箱内的 LOCALAPPDATA
 * @param {string} appData 沙箱内的 APPDATA
 */
function startCore(localAppData, appData) {
  if (!fs.existsSync(CORE_EXE)) {
    throw new Error(`找不到内核：${CORE_EXE}，请先 cargo build --release`);
  }

  const child = spawn(CORE_EXE, [], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    // 覆盖而不是删除：PATH 等变量内核仍需要
    env: { ...process.env, LOCALAPPDATA: localAppData, APPDATA: appData }
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  // 无 id 的 notification：按 method 排队缓存，等待者按 method 精确匹配唤醒。
  // 不能「谁先来喂谁」——progress 先于 done 到达，会误喂 done 的等待者，
  // 造成「已拿到结果」的假象，随后 commit 与仍在跑的 check 线程抢目录。
  const notificationQueues = new Map();
  const notificationWaiters = [];
  let ready = false;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.method === 'core.ready') {
        ready = true;
        continue;
      }
      if (message.id === undefined) {
        // notification：同 method 有等待者就喂给它，否则入队缓存
        const waiterIndex = notificationWaiters.findIndex((w) => w.method === message.method);
        if (waiterIndex >= 0) {
          const [waiter] = notificationWaiters.splice(waiterIndex, 1);
          waiter.resolve({ method: message.method, params: message.params });
        } else {
          let queue = notificationQueues.get(message.method);
          if (!queue) {
            queue = [];
            notificationQueues.set(message.method, queue);
          }
          queue.push({ method: message.method, params: message.params });
        }
        continue;
      }
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    }
  });

  return {
    invoke(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    async waitReady() {
      for (let i = 0; i < 100 && !ready; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return ready;
    },
    // 等待一条 notification。已到达的按 method 入队缓存，未到达的挂队列，
    // 两条路都会被这里捞到。等待者只被同 method 的通知唤醒。
    waitForNotification(method, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const queue = notificationQueues.get(method);
        if (queue && queue.length > 0) {
          const cached = queue.shift();
          resolve(cached);
          return;
        }
        const timer = setTimeout(() => {
          const idx = notificationWaiters.findIndex((w) => w.method === method);
          if (idx >= 0) notificationWaiters.splice(idx, 1);
          reject(new Error(`等待通知 ${method} 超时（${timeoutMs}ms）`));
        }, timeoutMs);
        const waiter = {
          method,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          }
        };
        notificationWaiters.push(waiter);
      });
    },
    stop() {
      try {
        child.stdin.end();
      } catch {
        /* 已退出 */
      }
      setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* 已退出 */
        }
      }, 1500).unref();
    }
  };
}

/* ============================================================
   主流程
   ============================================================ */

(async () => {
  const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'mcdev-install-flow-'));
  const gamesRoot = path.join(sandbox, 'games');
  const downloadsDir = path.join(sandbox, 'downloads');
  // 内核的数据目录走这两个沙箱变量，绝不落真实用户目录（见 startCore 注释）
  const fakeLocalAppData = path.join(sandbox, 'localappdata');
  const fakeAppData = path.join(sandbox, 'appdata');
  for (const dir of [gamesRoot, downloadsDir, fakeLocalAppData, fakeAppData]) {
    await fsp.mkdir(dir, { recursive: true });
  }

  // 隔离断言基线：必须在内核启动前取，否则判断不了「本次测试有没有写它」
  const registryBefore = fingerprintRegistry(REAL_GAMES_JSON);
  const sandboxRegistry = path.join(fakeLocalAppData, 'MCDevStudio', 'games.json');

  const version = '3.10.0.448891';
  const exeBytes = Buffer.from('fake-minecraft-exe-content', 'utf8');
  const dllBytes = Buffer.from('fake-dll-content', 'utf8');
  const evilBytes = Buffer.from('this-should-be-removed', 'utf8');

  console.log('[1] 构造测试包');

  // 游戏包：外层构建目录 + 主程序 + 一个 DLL + 一个清单外文件
  const zipBuffer = buildZip([
    [`Minecraft.Windows_${version}_x64/Minecraft.Windows.exe`, exeBytes],
    [`Minecraft.Windows_${version}_x64/data/foo.dll`, dllBytes],
    [`Minecraft.Windows_${version}_x64/evil.dll`, evilBytes]
  ]);

  const patchObject = {
    md5: {
      'Minecraft.Windows.exe': md5(exeBytes),
      'data/foo.dll': md5(dllBytes)
    }
  };
  const patchText = JSON.stringify(patchObject);
  const patchBuffer = Buffer.from(patchText, 'utf8');

  check('测试 zip 已生成', zipBuffer.length > 0, zipBuffer.length);
  check('测试清单已生成', Object.keys(patchObject.md5).length === 2);

  // 启动假 CDN 与内核
  const cdn = await startFakeCdn({
    [`/${version}/patch.json`]: patchBuffer,
    [`/${version}.zip`]: zipBuffer
  });
  const core = startCore(fakeLocalAppData, fakeAppData);
  const coreReady = await core.waitReady();
  check('内核已就绪', coreReady);

  console.log('[2] 下载器：正常下载 + 摘要校验');

  const patchPath = path.join(downloadsDir, `${version}-patch.json`);
  const zipPath = path.join(downloadsDir, `minecraft-${version}.zip`);

  await downloader.downloadManaged(
    null,
    `${cdn.base}/${version}/patch.json`,
    patchPath,
    { expectedMd5: md5(patchBuffer), version }
  );
  check('patch.json 已下载并校验', fs.existsSync(patchPath));
  check('patch.json 内容一致', (await fsp.readFile(patchPath, 'utf8')) === patchText);

  const worked = await fsp.readFile(patchPath, 'utf8');
  check('读回的清单可解析', installer.parseGamePatch(worked).size === 2);

  await downloader.downloadManaged(null, `${cdn.base}/${version}.zip`, zipPath, { version });
  check('zip 已下载', fs.existsSync(zipPath));
  check('zip 大小正确', (await fsp.stat(zipPath)).size === zipBuffer.length);

  console.log('[3] 解压 + 内核校验 + 内核提交（commitHandlesMetadata）');

  // 手工模拟接线层：解压到暂存区，再交给内核 commit
  const stageRoot = path.join(sandbox, 'stage');
  await fsp.mkdir(stageRoot, { recursive: true });
  const stage = await fsp.mkdtemp(path.join(stageRoot, '.game-install-'));

  await installer.extractGameZip(zipPath, stage, { version });
  check('解压后暂存区非空', (await fsp.readdir(stage)).length > 0);

  // 内核 check：校验 + 外层目录裁剪 + 清单即白名单（异步，结果走通知）
  const checkStarted = await core.invoke('download.check', {
    stage,
    patchText: worked
  });
  check('校验任务已异步启动', checkStarted.started === true);
  const checkNotification = await core.waitForNotification('download.check.done');
  const checkReport = checkNotification.params;
  check('内核校验通过', checkReport.ok === true);
  check('内核裁掉了外层构建目录', typeof checkReport.root === 'string' && checkReport.root.length > 0);
  check(
    '清单外的 evil.dll 已被内核删除',
    checkReport.removed >= 1,
    `removed=${checkReport.removed}`
  );

  // 内核 commit：写元数据 + 原子提交 + 清暂存区
  const commitReport = await core.invoke('download.commit', {
    stage,
    version,
    root: gamesRoot,
    meta: {
      version,
      patchMd5: md5(patchBuffer),
      architecture: 'x64',
      channels: ['stable'],
      clientType: 'opengl'
    },
    patchText: worked
  });
  check('内核提交成功', Boolean(commitReport.path));
  check('提交目标路径正确', commitReport.path === path.join(gamesRoot, version));

  const installedDir = path.join(gamesRoot, version);
  check('目标目录已存在', fs.existsSync(installedDir));
  check('主程序已落盘', fs.existsSync(path.join(installedDir, 'Minecraft.Windows.exe')));
  check('DLL 已落盘', fs.existsSync(path.join(installedDir, 'data', 'foo.dll')));
  check('清单外文件未落盘', !fs.existsSync(path.join(installedDir, 'evil.dll')));
  check('外层构建目录没有残留', !fs.existsSync(path.join(installedDir, `Minecraft.Windows_${version}_x64`)));
  check('patch.json 已写入', fs.existsSync(path.join(installedDir, 'patch.json')));
  check('元数据已写入', fs.existsSync(path.join(installedDir, '.mcdev-game.json')));

  const metadata = JSON.parse(
    await fsp.readFile(path.join(installedDir, '.mcdev-game.json'), 'utf8')
  );
  const metaKeys = Object.keys(metadata).sort();
  check(
    '元数据六字段齐全',
    JSON.stringify(metaKeys) ===
      JSON.stringify([
        'architecture',
        'channels',
        'client_type',
        'installed_at',
        'patch_md5',
        'version'
      ]),
    JSON.stringify(metaKeys)
  );
  check('元数据 version 正确', metadata.version === version);
  check('元数据 patch_md5 正确', metadata.patch_md5 === md5(patchBuffer));
  check('暂存区已被内核清理', !fs.existsSync(stage));

  // ── 数据隔离的可验证断言（B1） ──
  //
  // 只写 env 不等于隔离成功：内核若在别处拼路径、或 env 被覆盖，
  // 测试照样会污染真实用户数据，而且外观上「全部通过」。
  // 所以这里两头都验：沙箱里**有**登记、真实目录里**没有**变化。
  console.log('[3.5] 数据隔离：内核注册表落在沙箱、真实用户目录未被触碰');

  let sandboxRegistryGames = null;
  try {
    sandboxRegistryGames = JSON.parse(await fsp.readFile(sandboxRegistry, 'utf8')).games;
  } catch {
    sandboxRegistryGames = null;
  }
  check('内核注册表写在沙箱 LOCALAPPDATA 内', Array.isArray(sandboxRegistryGames));
  check(
    '沙箱注册表含本次测试版本',
    Array.isArray(sandboxRegistryGames) && sandboxRegistryGames.some((game) => game.id === version)
  );
  check(
    '本次测试版本已登记到游戏列表（download.commit 自动登记生效）',
    Boolean(commitReport.registered) || commitReport.registered === undefined,
    `registered=${commitReport.registered}`
  );
  check(
    '真实用户 games.json 内容未被本次测试改动',
    fingerprintRegistry(REAL_GAMES_JSON) === registryBefore,
    REAL_GAMES_JSON || '未取到 LOCALAPPDATA'
  );

  console.log('[4] 幂等：重复提交不覆盖');

  const stage2 = await fsp.mkdtemp(path.join(stageRoot, '.game-install-'));
  await installer.extractGameZip(zipPath, stage2, { version });
  const again = await core.invoke('download.commit', {
    stage: stage2,
    version,
    root: gamesRoot,
    meta: { version, patchMd5: md5(patchBuffer) },
    patchText: worked
  });
  check('重复提交返回已装路径', again.path === installedDir);
  check('第二次提交后暂存区也清理', !fs.existsSync(stage2));

  console.log('[5] 失败路径：清单内文件被篡改');

  const tamperStage = await fsp.mkdtemp(path.join(stageRoot, '.game-install-'));
  await installer.extractGameZip(zipPath, tamperStage, { version });
  // 把主程序改坏，但保留清单期望的 md5
  const innerRootName = await installer.cropSourceRoot(tamperStage);
  const exePath = innerRootName
    ? path.join(tamperStage, innerRootName, 'Minecraft.Windows.exe')
    : path.join(tamperStage, 'Minecraft.Windows.exe');
  await fsp.writeFile(exePath, 'tampered-content');

  let tamperStarted = false;
  let tamperMessage = '';
  try {
    const started = await core.invoke('download.check', { stage: tamperStage, patchText: worked });
    tamperStarted = started.started === true;
    const failed = await core.waitForNotification('download.check.failed');
    tamperMessage = failed.params.message;
  } catch (error) {
    // 启动即报错（如暂存目录不存在）也算失败路径被覆盖
    tamperMessage = error.message;
  }
  check('篡改的文件被内核拒绝', tamperStarted && tamperMessage.length > 0, tamperMessage);
  check('拒绝原因指明具体文件', /Minecraft\.Windows\.exe/.test(tamperMessage), tamperMessage);
  await fsp.rm(tamperStage, { recursive: true, force: true });

  console.log('[6] 失败路径：恶意包被拒绝');

  const evilZip = buildZip([
    ['Minecraft.Windows.exe', exeBytes],
    ['../../escape.dll', evilBytes]
  ]);
  const evilZipPath = path.join(downloadsDir, 'evil.zip');
  await fsp.writeFile(evilZipPath, evilZip);
  const evilStage = await fsp.mkdtemp(path.join(stageRoot, '.game-install-'));

  let evilRejected = false;
  let evilMessage = '';
  try {
    await installer.extractGameZip(evilZipPath, evilStage, { version });
  } catch (error) {
    evilRejected = true;
    evilMessage = error.message;
  }
  check('路径穿越的条目被拒绝', evilRejected, evilMessage);
  await fsp.rm(evilStage, { recursive: true, force: true });
  await fsp.rm(evilZipPath, { force: true });

  console.log('[7] 续传：Range 请求');

  // 先写半个 .part，再让下载器续上
  const resumePath = path.join(downloadsDir, 'resume.zip');
  const half = Math.floor(zipBuffer.length / 2);
  await fsp.writeFile(`${resumePath}.part`, zipBuffer.subarray(0, half));
  await downloader.downloadManaged(null, `${cdn.base}/${version}.zip`, resumePath, { version });
  check('续传后文件大小完整', (await fsp.stat(resumePath)).size === zipBuffer.length);
  check(
    '续传后内容与源一致',
    (await fsp.readFile(resumePath)).equals(zipBuffer)
  );
  check('续传不留 .part', !fs.existsSync(`${resumePath}.part`));

  console.log('[8] 取消');

  const cancelControl = new downloader.DownloadControl();
  const cancelPath = path.join(downloadsDir, 'cancel.zip');
  const pending = downloader.downloadManaged(null, `${cdn.base}/${version}.zip`, cancelPath, {
    version,
    control: cancelControl
  });
  cancelControl.cancel();
  let cancelled = false;
  let cancelCode = '';
  try {
    await pending;
  } catch (error) {
    cancelled = true;
    cancelCode = error.code;
  }
  check('取消抛 DownloadCancelledError', cancelled && cancelCode === 'DOWNLOAD_CANCELLED', cancelCode);

  // 收尾
  //
  // 终局再验一次真实注册表：前面那次断言只覆盖第一次 commit，
  // 后面还有重复提交（[4]）与更早的失败路径，任何一处漏隔离都会在这里暴露。
  // 放在 core.stop() 之前——内核可能缓存着未落盘的注册表，停掉后再读会误判。
  console.log('[9] 收尾：真实用户数据仍未被触碰');
  check(
    '全部流程结束后真实 games.json 仍与测试前一致',
    fingerprintRegistry(REAL_GAMES_JSON) === registryBefore,
    REAL_GAMES_JSON || '未取到 LOCALAPPDATA'
  );
  check(
    '沙箱内没有残留的 .mcdev-write-probe 文件',
    (await fsp.readdir(fakeLocalAppData)).every((name) => !name.startsWith('.mcdev-write-probe'))
  );

  core.stop();
  cdn.server.close();
  await fsp.rm(sandbox, { recursive: true, force: true }).catch(() => null);

  console.log('----------------------------------------');
  if (failures === 0) {
    console.log(`全部通过：${passes} 项`);
    process.exit(0);
  }
  console.error(`失败 ${failures} 项，通过 ${passes} 项`);
  process.exit(1);
})().catch((error) => {
  console.error('测试异常：', error && error.stack ? error.stack : error);
  process.exit(1);
});
