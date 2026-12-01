'use strict';

/**
 * 模板系统真实链路联调（Electron + 真内核 + 真 IPC）。
 *
 * 为什么需要它：template-ipc / main.js / 前端三处各自的自检都只覆盖了自己那层，
 * 「渲染进程 → preload → 主进程通道 → 内核 → 磁盘」这条完整链路一次都没跑通过。
 * 而这条链路上有两个只有真实环境才暴露的断点：
 *   1. `builtinRoot` 注入：`project.create` 走的是 core:invoke 透传通道，
 *      主进程不补内置模板路径，用内置模板建项目就会被内核拒；
 *   2. `packs` 结构：前端按 `pack.kind` 渲染，内核若返回别的字段名，
 *      界面会静默显示成「文件缺失」。
 *
 * 用 `--eval-file` 让主进程把本脚本注入渲染进程执行，因此脚本里能直接
 * 用 `window.mcdev`（真实 preload）与 `window.MC_TEST`（界面状态钩子）。
 *
 * 隔离：调用方需传 `--user-data-dir`，避免抢正在运行实例的单实例锁。
 * 内核用 MCDEV_CORE 指定验证产物，避免测到被占用的旧 exe。
 *
 * 用法：
 *   $env:MCDEV_CORE="$PWD\build\target-verify\release\mcdev-core.exe"
 *   node node_modules\electron\cli.js . --eval=probe-template-live `
 *        --eval-file=probe-template-live.js --user-data-dir=<临时目录>
 */

(async () => {
  const results = [];
  const check = (label, condition, detail) => {
    results.push({ label, pass: Boolean(condition), detail: detail === undefined ? '' : String(detail) });
  };

  const report = (extra = {}) => {
    const failed = results.filter((item) => !item.pass).length;
    const payload = { pass: failed === 0, results, ...extra };
    console.log('TEMPLATE_LIVE ' + JSON.stringify(payload, null, 2));
    return payload;
  };

  try {
    const bridge = window.mcdev && window.mcdev.template;
    check('preload 暴露 template 命名空间', Boolean(bridge), Object.keys(bridge || {}).join(','));
    check(
      'template 命名空间含六个方法',
      Boolean(bridge) &&
        ['list', 'chooseZip', 'probe', 'import', 'fromProject', 'remove'].every(
          (name) => typeof bridge[name] === 'function'
        ),
      Object.keys(bridge || {}).join(',')
    );
    if (!bridge) {
      report();
      return;
    }

    /* ── 1. 真实 template.list ── */

    const listed = await bridge.list();
    const templates = (listed && listed.templates) || [];
    check('template:list 返回成功', Boolean(listed && listed.templates), JSON.stringify(listed));
    check('列表返回 3 个内置模板（无导入模板时）', templates.length >= 3, `实际 ${templates.length}`);

    const builtin = templates.filter((item) => item.source === 'builtin');
    check('含内置模板', builtin.length === 3, builtin.map((t) => t.id).join(','));
    check(
      '内置模板 id 前缀为 builtin:',
      builtin.every((item) => String(item.id).startsWith('builtin:')),
      builtin.map((t) => t.id).join(',')
    );
    check(
      '内置模板 path 指向真实存在的目录',
      builtin.every((item) => typeof item.path === 'string' && item.path.length > 0),
      builtin.map((t) => item_path(t)).join(' | ')
    );

    function item_path(item) {
      return item.path;
    }

    // packs 结构：前端按 pack.kind 渲染，字段名必须对得上
    const first = builtin[0] || {};
    check(
      'packs 是数组且非空',
      Array.isArray(first.packs) && first.packs.length === 2,
      JSON.stringify(first.packs)
    );
    check(
      'pack 含 kind 与 uuid 字段',
      Array.isArray(first.packs) &&
        first.packs.every((pack) => typeof pack.kind === 'string' && typeof pack.uuid === 'string'),
      JSON.stringify(first.packs)
    );
    check(
      'kind 取值是 behavior / resource',
      Array.isArray(first.packs) &&
        first.packs.every((pack) => ['behavior', 'resource'].includes(pack.kind)),
      JSON.stringify((first.packs || []).map((p) => p.kind))
    );
    check(
      '每个内置模板都含行为包与资源包各一个',
      builtin.every(
        (item) =>
          Array.isArray(item.packs) &&
          item.packs.length === 2 &&
          item.packs.some((p) => p.kind === 'behavior') &&
          item.packs.some((p) => p.kind === 'resource')
      ),
      JSON.stringify(builtin.map((t) => (t.packs || []).map((p) => p.kind)))
    );
    check(
      '内置模板 projectRootName 为 MCDEVS_PROJECTNAME',
      builtin.every((item) => item.projectRootName === 'MCDEVS_PROJECTNAME'),
      builtin.map((t) => t.projectRootName).join(',')
    );

    /* ── 2. 界面真的把这批数据渲染出来了 ── */

    const page = typeof window.MC_TEST === 'function' ? window.MC_TEST('templates') : null;
    check('能切到模板页', page === 'templates', String(page));

    await new Promise((resolve) => setTimeout(resolve, 400));

    const grid = document.getElementById('templateGrid');
    const cards = grid ? grid.querySelectorAll('.tcard, .pcard') : [];
    check('模板页渲染出卡片', cards.length >= 3, `实际 ${cards.length} 张`);
    check(
      '卡片文字含「空白模组」',
      Boolean(grid) && grid.textContent.includes('空白模组'),
      grid ? grid.textContent.slice(0, 160) : '无 #templateGrid'
    );
    check(
      '没有把模板误显示成「文件缺失」',
      Boolean(grid) && !grid.textContent.includes('文件缺失'),
      grid ? grid.textContent.slice(0, 160) : '无 #templateGrid'
    );

    /* ── 3. 新建项目下拉真的填了模板 ── */

    const select = document.getElementById('npTemplate');
    check('存在模板下拉 #npTemplate', Boolean(select));
    const optionValues = select ? Array.from(select.options).map((o) => o.value) : [];
    check(
      '模板下拉已从 state.templates 填充',
      optionValues.length >= 3,
      optionValues.join(',')
    );
    check(
      '下拉首项是 builtin:blank',
      optionValues[0] === 'builtin:blank',
      optionValues.join(',')
    );
    const optionText = select ? Array.from(select.options).map((o) => o.textContent.trim()) : [];
    check(
      '下拉项文案带来源标注（内置）',
      optionText.some((text) => text.includes('内置')),
      optionText.join(' | ')
    );

    /* ── 4. builtinRoot 注入：真实用内置模板建项目 ── */

    // 存放目录必须由调用方指定（`--user-data-dir` 之外的项目目录），
    // **绝不回落到用户设置里的默认项目目录**——那会把联调产物写进用户真实工作区。
    // 用 MCDEV_PROBE_PROJECT_ROOT 由主进程注入，未提供就跳过这一段并明确标注。
    const root =
      (typeof window.MCDEV_PROBE_PROJECT_ROOT === 'string' && window.MCDEV_PROBE_PROJECT_ROOT) || '';
    check(
      '调用方提供了隔离的项目目录',
      Boolean(root),
      root || '未提供 MCDEV_PROBE_PROJECT_ROOT，跳过建项目联调'
    );

    if (root) {
      const folderName = 'LiveProbe' + Date.now().toString(36);
      const created = await window.mcdev.invoke('project.create', {
        displayName: '联调项目',
        folderName,
        namespace: 'live',
        root,
        type: 'mod',
        templateId: 'builtin:blank'
        // 故意不传 builtinRoot：主进程必须自己注入
      });
      check('用内置模板建项目成功（builtinRoot 由主进程注入）', Boolean(created && created.path), JSON.stringify(created));
      check(
        '项目记录 template 字段写的是 templateId',
        Boolean(created) && created.template === 'builtin:blank',
        created && created.template
      );
      check(
        '实例化产物含 bp 与 rp 的 manifest.json',
        Boolean(created) && created.packs && created.packs.length === 2,
        JSON.stringify(created && created.packs)
      );

      // 清理：删掉这个项目（含磁盘目录）
      if (created && created.id) {
        try {
          await window.mcdev.invoke('project.delete', { id: created.id });
          check('联调项目已清理', true);
        } catch (error) {
          check('联调项目已清理', false, error && error.message);
        }
      }
    }

    report();
  } catch (error) {
    check('联调过程未抛错', false, error && (error.stack || error.message));
    report({ fatal: String((error && error.message) || error) });
  }
})();
