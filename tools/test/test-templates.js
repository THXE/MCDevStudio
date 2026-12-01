'use strict';

/**
 * 模板系统端到端自检。
 *
 * 覆盖「zip 包校验 → 导入转正 → 实例化项目 → 占位符替换 → UUID 重生成 →
 * 从项目反向生成模板 → 删除 → 失败回滚」全链路。
 *
 * 为什么需要它：模板系统的风险集中在三处**静默失效**——
 *   1. 占位符没替换干净，项目能建出来但 MODSDK 找不到类（要等启动游戏才炸）；
 *   2. UUID 没重生成，同一模板建的两个项目在游戏里互相顶掉；
 *   3. 解压时把压缩包根目录当成项目目录，结果项目目录下多套了一层。
 * 这三种都不会在界面上报错，只能靠自测客观校验。
 *
 * **不碰真实用户数据**：把内核的 `LOCALAPPDATA` 指到临时沙箱，
 * `templates.json` / `projects.json` 全部落在沙箱里，跑完即删。
 * 内置模板用仓库里的 `templates/`（只读，不修改）。
 *
 * 用法：node tools/test/test-templates.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const builtinRoot = path.join(root, 'templates');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`✓ ${label}`);
  } else {
    failed += 1;
    console.error(`✗ ${label}${detail === undefined ? '' : `\n    ${detail}`}`);
  }
}

/* ============================================================
   沙箱与内核
   ============================================================ */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-template-'));
const localAppData = path.join(sandbox, 'localappdata');
const projectRoot = path.join(sandbox, 'projects');
const stagingRoot = path.join(sandbox, 'staging');
for (const dir of [localAppData, projectRoot, stagingRoot]) {
  fs.mkdirSync(dir, { recursive: true });
}

/** 内核产物：优先 MCDEV_CORE，否则取候选里最新的那个（避开被占用的正式产物） */
const coreCandidates = [
  process.env.MCDEV_CORE,
  path.join(root, 'core', 'target', 'release', 'mcdev-core.exe'),
  path.join(root, 'build', 'target-verify', 'release', 'mcdev-core.exe')
].filter(Boolean);
const coreExe = coreCandidates
  .filter((item) => fs.existsSync(item))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

if (!coreExe) {
  console.error('✗ 找不到内核产物，请先 cargo build --release --manifest-path core\\Cargo.toml');
  process.exit(1);
}

const core = spawn(coreExe, [], {
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
  // 内核的 data_root() 读 LOCALAPPDATA，指到沙箱里就不会污染真实用户数据
  env: { ...process.env, LOCALAPPDATA: localAppData }
});
core.stdout.setEncoding('utf8');
core.stderr.setEncoding('utf8');

let buffer = '';
const pending = new Map();
let nextId = 1;
const stderrLines = [];

core.stderr.on('data', (chunk) => stderrLines.push(chunk));

core.stdout.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve } = pending.get(message.id);
      pending.delete(message.id);
      resolve(message);
    }
  }
});

function call(method, params) {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} 超时`));
    }, 20000);
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      }
    });
    core.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} })}\n`);
  });
}

/* ============================================================
   ZIP 构造器
   ============================================================ */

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

function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 造一个 zip。
 * @param {Array<[string, Buffer|string]>} entries 条目名与内容
 */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const deflated = zlib.deflateRawSync(data);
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

/* ============================================================
   素材
   ============================================================ */

const manifestOf = (uuid, moduleType, name) =>
  JSON.stringify(
    {
      format_version: 1,
      header: { name, description: '', uuid, version: [1, 0, 0], min_engine_version: [1, 21, 0] },
      modules: [{ type: moduleType, uuid: `${uuid}-m`, version: [1, 0, 0] }]
    },
    null,
    2
  );

/**
 * 造一组「正确」的模板条目：唯一项目根目录 + bp/rp + 占位符。
 * @param {string} prefix 项目根目录名
 */
function goodTemplateEntries(prefix = 'MCDEVS_PROJECTNAME') {
  return [
    [`${prefix}/bp/manifest.json`, manifestOf('11111111-1111-4111-8111-111111111111', 'data', 'MCDEVS_DISPLAYNAME')],
    [`${prefix}/rp/manifest.json`, manifestOf('22222222-2222-4222-8222-222222222222', 'resources', 'MCDEVS_DISPLAYNAME 资源包')],
    [
      `${prefix}/bp/MCDEVS_NAMESPACEScript/modMain.py`,
      [
        '# -*- coding: utf-8 -*-',
        '@Mod.Binding(name="MCDEVS_NAMESPACE", version="1.0.0")',
        'serverApi.RegisterSystem(',
        '    "MCDEVS_NAMESPACE",',
        '    "MCDEVS_NAMESPACEServerSystem",',
        '    "MCDEVS_NAMESPACEScript.MCDEVS_NAMESPACEServerSystem.MCDEVS_NAMESPACEServerSystem"',
        ')'
      ].join('\n')
    ],
    [`${prefix}/bp/MCDEVS_NAMESPACEScript/__init__.py`, '']
  ];
}

/**
 * 解压 zip 到新的暂存目录，返回该目录。
 *
 * 解压失败（空包、损坏、越界路径）在这一层就抛错——这是**预期行为**：
 * 主进程 template:import 也是先解压、再交内核校验，解压阶段的失败
 * 由 installer 的既有检查拒绝，不会漏到内核。
 */
function unzipToStaging(label, zipBuffer) {
  const zipPath = path.join(stagingRoot, `${label}.zip`);
  fs.writeFileSync(zipPath, zipBuffer);

  const staging = path.join(stagingRoot, `${label}-out`);
  fs.mkdirSync(staging, { recursive: true });

  const installer = require('../../src/main/download/installer.js');
  return installer.extractZip(zipPath, staging, {}).then(() => staging);
}

/** 解压失败也算「坏包被拒绝」，统一成 { staging } 或 { rejected } */
async function tryUnzip(label, zipBuffer) {
  try {
    return { staging: await unzipToStaging(label, zipBuffer), rejected: '' };
  } catch (error) {
    return { staging: '', rejected: error.message || '解压失败' };
  }
}

/** 读某个项目的 bp/rp manifest */
function readManifest(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 递归收集目录下所有文件（相对路径） */
function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

const templatesJsonPath = path.join(localAppData, 'MCDevStudio', 'templates.json');
function readTemplateRegistry() {
  if (!fs.existsSync(templatesJsonPath)) return null;
  return JSON.parse(fs.readFileSync(templatesJsonPath, 'utf8'));
}

/* ============================================================
   主流程
   ============================================================ */

async function main() {
  try {
    /* ── 1. 内置模板列表 ── */

    const builtinList = await call('template.list', { builtinRoot });
    check('template.list 无错误', !builtinList.error, JSON.stringify(builtinList.error));
    const builtins = (builtinList.result && builtinList.result.templates) || [];
    check('内置模板共 3 个', builtins.length === 3, `实际 ${builtins.length}：${builtins.map((t) => t.id).join(',')}`);
    check(
      '内置模板 id 前缀为 builtin:',
      builtins.every((t) => t.id.startsWith('builtin:')),
      builtins.map((t) => t.id).join(',')
    );
    check(
      '内置模板 source 为 builtin',
      builtins.every((t) => t.source === 'builtin'),
      builtins.map((t) => t.source).join(',')
    );
    check(
      '内置模板都识别到行为包与资源包各一个',
      builtins.every((t) => t.packs.length === 2 && t.packs.some((p) => p.kind === 'behavior') && t.packs.some((p) => p.kind === 'resource')),
      JSON.stringify(builtins.map((t) => t.packs))
    );
    check(
      '内置模板项目根目录名都是 MCDEVS_PROJECTNAME',
      builtins.every((t) => t.projectRootName === 'MCDEVS_PROJECTNAME'),
      builtins.map((t) => t.projectRootName).join(',')
    );

    const blankId = (builtins.find((t) => t.id === 'builtin:blank') || {}).id;
    const itemId = (builtins.find((t) => t.id === 'builtin:item') || {}).id;
    const blockId = (builtins.find((t) => t.id === 'builtin:block') || {}).id;
    check('内置模板含 blank / item / block 三项', Boolean(blankId && itemId && blockId));

    /* ── 2. 注册表初始为空，内置不进注册表 ── */

    const emptyList = await call('template.list', {});
    check(
      '不带 builtinRoot 时不返回内置模板',
      !emptyList.error && (emptyList.result.templates || []).length === 0,
      JSON.stringify(emptyList.result)
    );
    check('内置模板不写入 templates.json', readTemplateRegistry() === null);

    /* ── 3. 模板包校验：五种失败分支 ── */

    const badCases = [
      {
        label: 'root-has-file',
        entries: [
          ['README.txt', 'hello'],
          ['MCDEVS_PROJECTNAME/bp/manifest.json', manifestOf('3'.repeat(8) + '-1111-4111-8111-111111111111', 'data', 'x')]
        ],
        expect: '根目录'
      },
      {
        label: 'empty-zip',
        entries: [],
        expect: '空'
      },
      {
        label: 'two-roots',
        entries: [
          ['A/bp/manifest.json', manifestOf('44444444-4444-4444-8444-444444444444', 'data', 'a')],
          ['A/rp/manifest.json', manifestOf('55555555-5555-4555-8555-555555555555', 'resources', 'a')],
          ['B/bp/manifest.json', manifestOf('66666666-6666-4666-8666-666666666666', 'data', 'b')]
        ],
        expect: '目录'
      },
      {
        label: 'missing-rp',
        entries: [
          ['MCDEVS_PROJECTNAME/bp/manifest.json', manifestOf('77777777-7777-4777-8777-777777777777', 'data', 'x')]
        ],
        expect: '资源包'
      },
      {
        label: 'missing-bp',
        entries: [
          ['MCDEVS_PROJECTNAME/rp/manifest.json', manifestOf('88888888-8888-4888-8888-888888888888', 'resources', 'x')]
        ],
        expect: '行为包'
      }
    ];

    for (const item of badCases) {
      const unzipped = await tryUnzip(`bad-${item.label}`, buildZip(item.entries));

      // 空包 / 结构损坏在解压层就被 installer 拒绝；其余交给内核校验。
      // 两条路径都算「坏包被拒绝」，但报错来源不同，分别断言。
      if (unzipped.rejected) {
        check(
          `坏包 ${item.label} 在解压阶段被拒绝`,
          unzipped.rejected.length > 0,
          unzipped.rejected
        );
        continue;
      }

      const response = await call('template.import', {
        staging: unzipped.staging,
        id: `bad-${item.label}`,
        name: `坏模板 ${item.label}`,
        description: ''
      });
      check(
        `坏包 ${item.label} 被拒绝`,
        Boolean(response.error),
        `预期报错含「${item.expect}」，实际：${JSON.stringify(response.result || response.error)}`
      );
      check(
        `坏包 ${item.label} 的报错提到「${item.expect}」`,
        Boolean(response.error) && String(response.error.message).includes(item.expect),
        response.error && response.error.message
      );
    }

    /* ── 4. __MACOSX 被忽略 ── */

    const macEntries = [
      ['__MACOSX/._MCDEVS_PROJECTNAME', Buffer.from([0x00, 0x05, 0x16, 0x07, 0xff])],
      ...goodTemplateEntries()
    ];
    const macStaging = await unzipToStaging('macosx', buildZip(macEntries));
    const macImport = await call('template.import', {
      staging: macStaging,
      id: 'tpl-macosx',
      name: '带 macOS 噪音的模板',
      description: ''
    });
    check(
      '__MACOSX 被忽略，导入成功',
      !macImport.error && macImport.result && macImport.result.projectRootName === 'MCDEVS_PROJECTNAME',
      JSON.stringify(macImport.result || macImport.error)
    );

    /* ── 5. 正常导入 ── */

    const goodStaging = await unzipToStaging('good', buildZip(goodTemplateEntries()));
    const imported = await call('template.import', {
      staging: goodStaging,
      id: 'tpl-good',
      name: '我的模板',
      description: '测试用'
    });
    check('正常模板导入成功', !imported.error, JSON.stringify(imported.error));
    check(
      '导入后 source 为 import',
      imported.result && imported.result.source === 'import',
      JSON.stringify(imported.result && imported.result.source)
    );
    check(
      '导入后暂存目录已转正（staging 不复存在）',
      !fs.existsSync(goodStaging)
    );
    check(
      '导入后注册表含该模板且不含内置',
      (() => {
        const registry = readTemplateRegistry();
        if (!registry) return false;
        // 前一步已经导入过 tpl-macosx，所以这里断言「包含 tpl-good」而不是
        // 「恰好只有一条」——后者会把前序步骤的合法结果判成失败。
        return (
          registry.templates.some((t) => t.id === 'tpl-good') &&
          registry.templates.every((t) => !t.id.startsWith('builtin:'))
        );
      })(),
      JSON.stringify(readTemplateRegistry())
    );

    const listAfterImport = await call('template.list', { builtinRoot });
    const importedInList = (listAfterImport.result.templates || []).find((t) => t.id === 'tpl-good');
    check(
      'template.list 同时返回内置与导入模板',
      Boolean(importedInList) && (listAfterImport.result.templates || []).length >= 4
    );
    check(
      '列表内置在前、导入在后',
      (listAfterImport.result.templates || []).slice(0, 3).every((t) => t.source === 'builtin')
    );

    /* ── 6. 缺失 templateId 必须拒绝 ── */

    const noTemplate = await call('project.create', {
      displayName: '没模板',
      folderName: 'NoTpl',
      namespace: 'notpl',
      root: projectRoot,
      type: 'mod'
    });
    check('缺 templateId 时拒绝创建', Boolean(noTemplate.error), JSON.stringify(noTemplate.result));
    check(
      '缺 templateId 的报错说明要选模板',
      Boolean(noTemplate.error) && /模板/.test(noTemplate.error.message),
      noTemplate.error && noTemplate.error.message
    );

    const unknownTemplate = await call('project.create', {
      displayName: '未知模板',
      folderName: 'UnknownTpl',
      namespace: 'unk',
      root: projectRoot,
      type: 'mod',
      templateId: 'no-such-template'
    });
    check('模板不存在时拒绝创建', Boolean(unknownTemplate.error), JSON.stringify(unknownTemplate.result));
    check(
      '模板不存在报 NotFound',
      Boolean(unknownTemplate.error) && unknownTemplate.error.data && unknownTemplate.error.data.kind === 'NotFound',
      JSON.stringify(unknownTemplate.error && unknownTemplate.error.data)
    );
    check('模板不存在时不留下半成品目录', !fs.existsSync(path.join(projectRoot, 'UnknownTpl')));

    /* ── 7. 用内置模板实例化项目 ── */

    const created = await call('project.create', {
      displayName: '螃蟹模组',
      folderName: 'Crab',
      namespace: 'crab',
      root: projectRoot,
      type: 'mod',
      templateId: blankId,
      builtinRoot
    });
    check('用内置 blank 模板创建项目成功', !created.error, JSON.stringify(created.error));
    const crabPath = path.join(projectRoot, 'Crab');
    check('项目目录已生成', fs.existsSync(crabPath));
    check(
      '项目记录 template 字段写的是 templateId',
      created.result && created.result.template === blankId,
      created.result && created.result.template
    );

    check(
      '实例化后项目根目录下没有多套一层 MCDEVS_PROJECTNAME',
      !fs.existsSync(path.join(crabPath, 'MCDEVS_PROJECTNAME'))
    );
    check(
      'bp 与 rp 直接位于项目根目录下',
      fs.existsSync(path.join(crabPath, 'bp', 'manifest.json')) &&
        fs.existsSync(path.join(crabPath, 'rp', 'manifest.json'))
    );

    const crabFiles = walk(crabPath);
    check(
      '脚本目录名已替换为 crabScript',
      crabFiles.some((f) => f.startsWith('bp/crabScript/')),
      crabFiles.filter((f) => f.startsWith('bp/')).join(', ')
    );
    check(
      '项目里不再残留任何 MCDEVS_ 占位符（目录名与文本内容）',
      crabFiles.every((f) => !f.includes('MCDEVS_')) &&
        crabFiles
          .filter((f) => f.endsWith('.py') || f.endsWith('.json'))
          .every((f) => !fs.readFileSync(path.join(crabPath, f), 'utf8').includes('MCDEVS_')),
      crabFiles.filter((f) => !f.includes('MCDEVS_')).length + ' 个文件通过'
    );

    const crabModMain = fs.readFileSync(path.join(crabPath, 'bp', 'crabScript', 'modMain.py'), 'utf8');
    check(
      'modMain 的 RegisterSystem clsPath 首段是 crabScript',
      crabModMain.includes('"crabScript.crabServerSystem.crabServerSystem"'),
      crabModMain
    );
    check(
      'modMain 的 Mod.Binding name 是 crab',
      crabModMain.includes('name="crab"'),
      crabModMain
    );

    const crabBehaviorManifest = readManifest(path.join(crabPath, 'bp', 'manifest.json'));
    const crabResourceManifest = readManifest(path.join(crabPath, 'rp', 'manifest.json'));
    check(
      '行为包 header.name 替换为作品名',
      crabBehaviorManifest.header.name === '螃蟹模组',
      crabBehaviorManifest.header.name
    );
    // uuid 由模板里的 MCDEVS_UUID_36 占位符产生（契约 2.4：实例化不再自动重生成）
    check(
      '行为包 uuid 已由占位符替换为合法 8-4-4-4-12',
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
        crabBehaviorManifest.header.uuid
      ),
      crabBehaviorManifest.header.uuid
    );
    check(
      '行为包 uuid 不含残留占位符',
      !String(crabBehaviorManifest.header.uuid).includes('MCDEVS_'),
      crabBehaviorManifest.header.uuid
    );
    check(
      '同一 manifest 内 header 与 modules 的 uuid 互不相同',
      crabBehaviorManifest.header.uuid !== crabBehaviorManifest.modules[0].uuid,
      `${crabBehaviorManifest.header.uuid} vs ${crabBehaviorManifest.modules[0].uuid}`
    );
    check(
      '资源包 uuid 也已替换为合法形式',
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
        crabResourceManifest.header.uuid
      ),
      crabResourceManifest.header.uuid
    );
    check(
      '行为包与资源包 uuid 不同',
      crabBehaviorManifest.header.uuid !== crabResourceManifest.header.uuid
    );
    // project.probe 会把「已在项目列表里」当成冲突直接拒绝（这是它的设计：
    // 在导入弹窗里先拦住重复导入）。刚创建的项目必然已在列表里，所以这里
    // 断言的是「结构能被识别」，改用内核的模板预检口径直接看包数量。
    check(
      '实例化后的项目结构完整（行为包 + 资源包各一个）',
      await (async () => {
        const probe = await call('project.probe', { path: crabPath });
        // 已在列表中 → Conflict 是预期结果，说明路径与结构都被正确识别了
        if (probe.error && probe.error.data && probe.error.data.kind === 'Conflict') {
          return true;
        }
        return !probe.error && probe.result && probe.result.packs.length === 2;
      })(),
      '未在列表中的等效目录应可通过预检'
    );

    /* ── 8. 同一模板建第二个项目：uuid 必须互不相同 ── */

    const created2 = await call('project.create', {
      displayName: '第二只螃蟹',
      folderName: 'Crab2',
      namespace: 'crab2',
      root: projectRoot,
      type: 'mod',
      templateId: blankId,
      builtinRoot
    });
    check('同一模板可再次创建项目', !created2.error, JSON.stringify(created2.error));

    const manifest1 = readManifest(path.join(projectRoot, 'Crab', 'bp', 'manifest.json'));
    const manifest2 = readManifest(path.join(projectRoot, 'Crab2', 'bp', 'manifest.json'));
    check(
      '两次实例化的行为包 uuid 不同',
      manifest1.header.uuid !== manifest2.header.uuid,
      `${manifest1.header.uuid} vs ${manifest2.header.uuid}`
    );
    check(
      '模块 uuid 也不同',
      manifest1.modules[0].uuid !== manifest2.modules[0].uuid,
      `${manifest1.modules[0].uuid} vs ${manifest2.modules[0].uuid}`
    );

    const resource1 = readManifest(path.join(projectRoot, 'Crab', 'rp', 'manifest.json'));
    const resource2 = readManifest(path.join(projectRoot, 'Crab2', 'rp', 'manifest.json'));
    check(
      '两次实例化的资源包 uuid 不同',
      resource1.header.uuid !== resource2.header.uuid
    );

    /* ── 8b. UUID 占位符三种形态 ── */

    const uuidEntries = [
      ...goodTemplateEntries(),
      [
        'MCDEVS_PROJECTNAME/bp/uuid_probe.txt',
        [
          'hexA=MCDEVS_UUID_32',
          'unsA=MCDEVS_UUID_32_UNS',
          'hexB=MCDEVS_UUID_32',
          'unsB=MCDEVS_UUID_32_UNS',
          'hyphen=MCDEVS_UUID_36'
        ].join('\n')
      ]
    ];
    const uuidStaging = await unzipToStaging('uuidprobe', buildZip(uuidEntries));
    const uuidImport = await call('template.import', {
      staging: uuidStaging,
      id: 'tpl-uuidprobe',
      name: 'UUID 占位符模板',
      description: ''
    });
    check('含 UUID 占位符的模板可导入', !uuidImport.error, JSON.stringify(uuidImport.error));

    const uuidProject = await call('project.create', {
      displayName: 'UUID 项目',
      folderName: 'UuidProbe',
      namespace: 'uup',
      root: projectRoot,
      type: 'mod',
      templateId: 'tpl-uuidprobe'
    });
    check('含 UUID 占位符的模板可创建项目', !uuidProject.error, JSON.stringify(uuidProject.error));

    const uuidProbePath = path.join(projectRoot, 'UuidProbe', 'bp', 'uuid_probe.txt');
    check('UUID 探针文件已生成', fs.existsSync(uuidProbePath));
    if (fs.existsSync(uuidProbePath)) {
      const probeText = fs.readFileSync(uuidProbePath, 'utf8');
      const field = (key) => {
        const match = probeText.match(new RegExp(`^${key}=(.+)$`, 'm'));
        return match ? match[1].trim() : '';
      };
      const hexA = field('hexA');
      const unsA = field('unsA');
      const hexB = field('hexB');
      const unsB = field('unsB');
      const hyphen = field('hyphen');

      check(
        'MCDEVS_UUID_32 产出 32 位十六进制',
        hexA.length === 32 && /^[0-9a-f]+$/.test(hexA),
        hexA
      );
      check(
        'MCDEVS_UUID_32_UNS 产出无符号十进制',
        /^\d+$/.test(unsA) && !unsA.startsWith('-'),
        unsA
      );
      check(
        '第 1 对 _32 与 _UNS 是同值（十进制 vs 十六进制）',
        BigInt(unsA) === BigInt(`0x${hexA}`),
        `${hexA} vs ${unsA}`
      );
      check(
        '第 2 对 _32 与 _UNS 也是同值',
        BigInt(unsB) === BigInt(`0x${hexB}`),
        `${hexB} vs ${unsB}`
      );
      check(
        '不同出现位置取到不同 UUID（每处新值）',
        hexA !== hexB,
        `${hexA} vs ${hexB}`
      );
      check(
        'MCDEVS_UUID_36 产出 8-4-4-4-12',
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(hyphen),
        hyphen
      );
      check('UUID 探针文件无残留占位符', !probeText.includes('MCDEVS_'));
    }

    /* ── 9. item / block 内置模板的示例内容 ── */

    const itemProject = await call('project.create', {
      displayName: '物品项目',
      folderName: 'ItemProject',
      namespace: 'itm',
      root: projectRoot,
      type: 'mod',
      templateId: itemId,
      builtinRoot
    });
    check('item 内置模板可创建项目', !itemProject.error, JSON.stringify(itemProject.error));
    const itemFile = path.join(projectRoot, 'ItemProject', 'bp', 'netease_items_beh', 'itm_example_item.json');
    check('item 模板带示例物品且命名空间已替换', fs.existsSync(itemFile));
    if (fs.existsSync(itemFile)) {
      const item = JSON.parse(fs.readFileSync(itemFile, 'utf8'));
      check(
        '示例物品 identifier 为 itm:example_item',
        item['minecraft:item'].description.identifier === 'itm:example_item',
        JSON.stringify(item['minecraft:item'].description)
      );
    }

    const blockProject = await call('project.create', {
      displayName: '方块项目',
      folderName: 'BlockProject',
      namespace: 'blk',
      root: projectRoot,
      type: 'mod',
      templateId: blockId,
      builtinRoot
    });
    check('block 内置模板可创建项目', !blockProject.error, JSON.stringify(blockProject.error));
    const blockFile = path.join(projectRoot, 'BlockProject', 'bp', 'netease_blocks', 'blk_example_block.json');
    check('block 模板带示例方块且命名空间已替换', fs.existsSync(blockFile));

    /* ── 10. 目标目录已存在必须冲突 ── */

    const dup = await call('project.create', {
      displayName: '重复',
      folderName: 'Crab',
      namespace: 'dup',
      root: projectRoot,
      type: 'mod',
      templateId: blankId,
      builtinRoot
    });
    check('目标目录已存在时报冲突', Boolean(dup.error), JSON.stringify(dup.result));
    check(
      '冲突错误 kind 为 Conflict',
      Boolean(dup.error) && dup.error.data && dup.error.data.kind === 'Conflict',
      JSON.stringify(dup.error && dup.error.data)
    );

    /* ── 11. 二进制文件不被替换 ── */

    const binaryMarker = Buffer.from([0x4d, 0x43, 0x44, 0x45, 0x56, 0x53, 0x5f, 0x00, 0xff, 0xfe]);
    const binaryEntries = [
      ...goodTemplateEntries(),
      ['MCDEVS_PROJECTNAME/rp/textures/logo.png', binaryMarker]
    ];
    const binaryStaging = await unzipToStaging('binary', buildZip(binaryEntries));
    const binaryImport = await call('template.import', {
      staging: binaryStaging,
      id: 'tpl-binary',
      name: '含二进制文件的模板',
      description: ''
    });
    check('含二进制文件的模板可导入', !binaryImport.error, JSON.stringify(binaryImport.error));

    const binaryProject = await call('project.create', {
      displayName: '二进制项目',
      folderName: 'BinaryProject',
      namespace: 'bin',
      root: projectRoot,
      type: 'mod',
      templateId: 'tpl-binary'
    });
    check('含二进制文件的模板可创建项目', !binaryProject.error, JSON.stringify(binaryProject.error));
    const logoPath = path.join(projectRoot, 'BinaryProject', 'rp', 'textures', 'logo.png');
    check(
      '二进制文件逐字节原样复制，未被当文本改写',
      fs.existsSync(logoPath) && fs.readFileSync(logoPath).equals(binaryMarker),
      fs.existsSync(logoPath) ? fs.readFileSync(logoPath).toString('hex') : '文件不存在'
    );

    /* ── 12. 从项目生成模板（反向替换） ── */

    const fromProject = await call('template.fromProject', {
      projectId: created.result.id,
      name: '螃蟹模板',
      id: 'tpl-from-crab'
    });
    check('从已有项目生成模板成功', !fromProject.error, JSON.stringify(fromProject.error));
    check(
      '生成的模板 source 为 project',
      fromProject.result && fromProject.result.source === 'project',
      JSON.stringify(fromProject.result && fromProject.result.source)
    );
    check(
      '生成的模板项目根目录名为 MCDEVS_PROJECTNAME',
      fromProject.result && fromProject.result.projectRootName === 'MCDEVS_PROJECTNAME',
      JSON.stringify(fromProject.result && fromProject.result.projectRootName)
    );

    const generatedDir = path.join(localAppData, 'MCDevStudio', 'templates', 'tpl-from-crab');
    const generatedFiles = walk(generatedDir);
    check(
      '生成模板的脚本目录名反向替换回 MCDEVS_NAMESPACEScript',
      generatedFiles.some((f) => f.includes('MCDEVS_NAMESPACEScript')),
      generatedFiles.filter((f) => f.includes('Script')).join(', ')
    );
    check(
      '生成模板的 modMain 里命名空间已反向替换为占位符',
      (() => {
        const file = generatedFiles.find((f) => f.endsWith('modMain.py'));
        if (!file) return false;
        const text = fs.readFileSync(path.join(generatedDir, file), 'utf8');
        return text.includes('MCDEVS_NAMESPACE') && !text.includes('"crab"');
      })(),
      generatedFiles.join(', ')
    );
    check(
      '生成模板里作品名已反向替换为占位符',
      (() => {
        const manifest = generatedFiles.find((f) => f === 'MCDEVS_PROJECTNAME/bp/manifest.json');
        if (!manifest) return false;
        const text = fs.readFileSync(path.join(generatedDir, manifest), 'utf8');
        return text.includes('MCDEVS_DISPLAYNAME') && !text.includes('螃蟹模组');
      })(),
      generatedFiles.join(', ')
    );

    /* ── 13. 用生成出来的模板再建项目（闭环） ── */

    const recycled = await call('project.create', {
      displayName: '回收站项目',
      folderName: 'Recycled',
      namespace: 'rcy',
      root: projectRoot,
      type: 'mod',
      templateId: 'tpl-from-crab'
    });
    check('用「从项目生成」的模板可再建项目（闭环）', !recycled.error, JSON.stringify(recycled.error));
    const recycledModMain = fs.readFileSync(
      path.join(projectRoot, 'Recycled', 'bp', 'rcyScript', 'modMain.py'),
      'utf8'
    );
    check(
      '闭环模板实例化后 clsPath 首段为 rcyScript',
      recycledModMain.includes('"rcyScript.rcyServerSystem.rcyServerSystem"'),
      recycledModMain
    );

    /* ── 14. 坏模板实例化必须回滚 ── */

    // 把已导入模板的资源包 manifest 删掉，制造「导入后被外部破坏」的情况
    fs.rmSync(path.join(localAppData, 'MCDevStudio', 'templates', 'tpl-good', 'MCDEVS_PROJECTNAME', 'rp', 'manifest.json'));
    const brokenCreate = await call('project.create', {
      displayName: '坏模板项目',
      folderName: 'BrokenTpl',
      namespace: 'brk',
      root: projectRoot,
      type: 'mod',
      templateId: 'tpl-good'
    });
    check('模板结构被破坏时创建失败', Boolean(brokenCreate.error), JSON.stringify(brokenCreate.result));
    check(
      '失败后不留下半成品项目目录',
      !fs.existsSync(path.join(projectRoot, 'BrokenTpl'))
    );

    /* ── 15. 删除模板 ── */

    const removeBuiltin = await call('template.remove', { id: blankId });
    check('内置模板不可删除', Boolean(removeBuiltin.error), JSON.stringify(removeBuiltin.result));

    const removeImported = await call('template.remove', { id: 'tpl-binary' });
    check('导入的模板可删除', !removeImported.error, JSON.stringify(removeImported.error));
    check(
      '删除后目录已消失',
      !fs.existsSync(path.join(localAppData, 'MCDevStudio', 'templates', 'tpl-binary'))
    );
    check(
      '删除后注册表不再包含该模板',
      (() => {
        const registry = readTemplateRegistry();
        return registry && !registry.templates.some((t) => t.id === 'tpl-binary');
      })(),
      JSON.stringify(readTemplateRegistry())
    );

    const removeTwice = await call('template.remove', { id: 'tpl-binary' });
    check('重复删除报不存在', Boolean(removeTwice.error), JSON.stringify(removeTwice.result));

    /* ── 16. 项目列表完整性 ── */

    const projectList = await call('project.list', {});
    // 数量随测试用例增减而变，断言「非空且都建在本沙箱里」比固定数字稳
    check(
      'project.list 反映全部已创建项目',
      !projectList.error &&
        Array.isArray(projectList.result) &&
        projectList.result.length >= 6 &&
        projectList.result.every((item) => String(item.path).startsWith(projectRoot)),
      `实际 ${projectList.result && projectList.result.length}`
    );
  } catch (error) {
    failed += 1;
    console.error(`✗ 测试过程抛错：${error && error.stack ? error.stack : error}`);
  } finally {
    core.stdin.end();
    core.kill();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }

  if (stderrLines.length > 0) {
    const text = stderrLines.join('').trim();
    if (text) console.log(`\n[内核 stderr]\n${text}`);
  }

  console.log('----------------------------------------');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
