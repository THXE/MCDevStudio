/* README 截图用：把界面数据整体换成一份**完全虚构**的示例。

   为什么需要它：首页 / 开发页 / 游戏页里的项目名、存档名、安装路径
   都来自本机真实数据。README 是公开仓库，直接截会把用户的东西带出去，
   而 DOM 层面的打码又盖不干净（文本散落在多处）。

   做法：走 app.js 里的 MC_SHOT_STUB 覆盖通道，一份数据整体替换，
   截图里出现的每个名字、每条路径都是编的。

   覆盖内容：
     projects —— 项目卡片（开发页 / 首页最近编辑 / 开测弹窗）
     worlds   —— 存档（首页最近测试 / 开测弹窗）
     games    —— 游戏环境（游戏页 / 首页）
     templates—— 模板（模板页 / 新建项目弹窗的下拉）
     auth     —— 登录态（侧边栏账号区）
     devstats —— 开发者数据区块
     theme    —— 统一亮色，所有截图一个调子

   用法：
     node node_modules\electron\cli.js . --shot=home --prep=prep-readme-data.js
   （配合 main.js 的 --shot=<目标> 切换页面）
*/
(() => {
  const PROJECTS = [
    {
      id: 'p-tide',
      displayName: '潮汐装置',
      folderName: 'TideDevice',
      namespace: 'tidedevice',
      path: 'C:\\MCProjects\\TideDevice',
      type: 'mod',
      pinned: true,
      updatedAt: '2026-11-30T21:12:00+08:00',
      packs: [
        { kind: 'behavior', uuid: '5a2c9c82-4149-4ff4-b72d-27e021360a9b' },
        { kind: 'resource', uuid: '8f1a2c74-3c0b-4d61-9a12-6b0d5e21c334' }
      ],
      gameId: '3.10.0.448891',
      lastWorldId: 'w-tide-1'
    },
    {
      id: 'p-ore',
      displayName: '矿词典',
      folderName: 'OreLexicon',
      namespace: 'orelexicon',
      path: 'C:\\MCProjects\\OreLexicon',
      type: 'mod',
      pinned: false,
      updatedAt: '2026-11-30T09:41:00+08:00',
      packs: [
        { kind: 'behavior', uuid: 'c4e81b23-96f2-4a70-b5d8-13e7a9f0c845' },
        { kind: 'resource', uuid: '7d0f2a85-1b3c-49e6-a742-58c1d9b40f27' }
      ],
      gameId: '3.10.0.448891',
      lastWorldId: 'w-ore-1'
    },
    {
      id: 'p-bar',
      displayName: '快捷栏增强',
      folderName: 'QuickBarPlus',
      namespace: 'quickbar',
      path: 'C:\\MCProjects\\QuickBarPlus',
      type: 'mod',
      pinned: false,
      updatedAt: '2026-11-29T18:05:00+08:00',
      packs: [{ kind: 'behavior', uuid: '9a3c5e17-2d48-4f61-8b03-6e2f7a1d5c98' }],
      gameId: '3.10.0.448891',
      lastWorldId: null
    },
    {
      id: 'p-light',
      displayName: '光照调试',
      folderName: 'LightProbe',
      namespace: 'lightprobe',
      path: 'C:\\MCProjects\\LightProbe',
      type: 'mod',
      pinned: false,
      updatedAt: '2026-11-28T11:26:00+08:00',
      packs: [
        { kind: 'behavior', uuid: '1e6b8d34-7c25-4a09-9f81-2b4d6e8a0c73' },
        { kind: 'resource', uuid: '2f8c9d45-8d36-4b1a-ae82-3c5e7f9b1a04' }
      ],
      gameId: null,
      lastWorldId: 'w-light-1'
    },
    {
      id: 'p-icon',
      displayName: '物品图标库',
      folderName: 'IconVault',
      namespace: 'iconvault',
      path: 'C:\\MCProjects\\IconVault',
      type: 'mod',
      pinned: false,
      updatedAt: '2026-11-27T15:48:00+08:00',
      packs: [{ kind: 'behavior', uuid: '7a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d' }],
      gameId: null,
      lastWorldId: null
    }
  ];

  const WORLDS = [
    {
      levelId: 'w-tide-1',
      displayName: '潮汐装置 测试世界',
      projectId: 'p-tide',
      lastPlayedAt: '2026-11-30T21:15:00+08:00',
      sizeMb: 78.4,
      gameId: '3.10.0.448891'
    },
    {
      levelId: 'w-ore-1',
      displayName: '矿词典 测试世界',
      projectId: 'p-ore',
      lastPlayedAt: '2026-11-30T09:45:00+08:00',
      sizeMb: 41.2,
      gameId: '3.10.0.448891'
    },
    {
      levelId: 'w-light-1',
      displayName: '光照调试 沙盒',
      projectId: 'p-light',
      lastPlayedAt: '2026-11-28T11:30:00+08:00',
      sizeMb: 96.7,
      gameId: null
    }
  ];

  const GAMES = [
    {
      id: '3.10.0.448891',
      version: '3.10.0.448891',
      path: 'C:\\Games\\MinecraftPE_Netease\\3.10.0.448891',
      clientType: 'opengl',
      engines: ['opengl'],
      status: 'ok',
      addedAt: '2026-11-12T09:20:00+08:00',
      default: true
    },
    {
      id: '3.9.0.420447',
      version: '3.9.0.420447',
      path: 'C:\\Games\\MinecraftPE_Netease\\3.9.0.420447',
      clientType: 'opengl',
      engines: ['opengl'],
      status: 'ok',
      addedAt: '2026-10-28T14:05:00+08:00',
      default: false
    },
    {
      id: '3.8.0.410233',
      version: '3.8.0.410233',
      path: 'D:\\Games\\MinecraftPE_Netease\\3.8.0.410233',
      clientType: 'haldra',
      engines: ['opengl', 'renderdragon'],
      status: 'missing',
      addedAt: '2026-11-02T11:40:00+08:00',
      default: false
    }
  ];

  const TEMPLATES = [
    {
      id: 'builtin:blank',
      name: '空白模组',
      description: '',
      source: 'builtin',
      path: 'C:\\Program Files\\MCDevStudio\\resources\\templates\\blank',
      projectRootName: 'MCDEVS_PROJECTNAME',
      createdAt: '',
      packs: [
        { kind: 'behavior', uuid: '5a2c9c82-4149-4ff4-b72d-27e021360a9b' },
        { kind: 'resource', uuid: '8f1a2c74-3c0b-4d61-9a12-6b0d5e21c334' }
      ]
    },
    {
      id: 'builtin:item',
      name: '物品扩展',
      description: '',
      source: 'builtin',
      path: 'C:\\Program Files\\MCDevStudio\\resources\\templates\\item',
      projectRootName: 'MCDEVS_PROJECTNAME',
      createdAt: '',
      packs: [
        { kind: 'behavior', uuid: 'c4e81b23-96f2-4a70-b5d8-13e7a9f0c845' },
        { kind: 'resource', uuid: '7d0f2a85-1b3c-49e6-a742-58c1d9b40f27' }
      ]
    },
    {
      id: 'builtin:block',
      name: '方块包',
      description: '',
      source: 'builtin',
      path: 'C:\\Program Files\\MCDevStudio\\resources\\templates\\block',
      projectRootName: 'MCDEVS_PROJECTNAME',
      createdAt: '',
      packs: [
        { kind: 'behavior', uuid: '3b6d8e91-2f45-4c07-9a13-8d5e6f7a8b90' },
        { kind: 'resource', uuid: '4c7e9fa2-3a56-4d18-ab24-9e6f7a8b9c01' }
      ]
    },
    {
      id: '3f7a1b90-2c48-4d51-9e6a-1b8f4d2c7a03',
      name: '示例模组骨架',
      description: '',
      source: 'import',
      path: 'C:\\Users\\Example\\AppData\\Local\\MCDevStudio\\templates\\3f7a1b90',
      projectRootName: 'MCDEVS_PROJECTNAME',
      createdAt: '2026-11-28T09:12:00Z',
      packs: [
        { kind: 'behavior', uuid: '9a3c5e17-2d48-4f61-8b03-6e2f7a1d5c98' },
        { kind: 'resource', uuid: '1e6b8d34-7c25-4a09-9f81-2b4d6e8a0c73' }
      ]
    },
    {
      id: 'b16d2f47-8a03-4c95-b7e1-52c9d0a4f816',
      name: '潮汐装置 模板',
      description: '',
      source: 'project',
      path: 'C:\\Users\\Example\\AppData\\Local\\MCDevStudio\\templates\\b16d2f47',
      projectRootName: 'MCDEVS_PROJECTNAME',
      createdAt: '2026-11-29T02:40:00Z',
      packs: [
        { kind: 'behavior', uuid: '2b7f9a41-58ce-4b09-8d31-7f4a6c2e9d10' },
        { kind: 'resource', uuid: '8f1a2c74-3c0b-4d61-9a12-6b0d5e21c334' }
      ]
    },
    {
      // 损坏形态：模板目录被外部删掉，内核仍返回条目但 packs 为空（契约 4.1）
      id: 'd9c4e018-5b72-4a36-8f10-6e2b7d3a9c54',
      name: '失效的模板',
      description: '',
      source: 'import',
      path: 'C:\\Users\\Example\\AppData\\Local\\MCDevStudio\\templates\\d9c4e018',
      projectRootName: 'MCDEVS_PROJECTNAME',
      createdAt: '2026-11-20T11:05:00Z',
      packs: []
    }
  ];

  if (!window.MC_SHOT_STUB) return 'no-stub-hook';

  window.MC_SHOT_STUB({
    projects: PROJECTS,
    worlds: WORLDS,
    games: GAMES,
    templates: TEMPLATES,
    auth: { state: 'signed', user: { nickname: '示例开发者', id: '10086', email: 'dev@example.com' } },
    config: {
      gameInstallRoot: 'C:\\Games\\MinecraftPE_Netease',
      defaultGameId: '3.10.0.448891',
      projectRoot: 'D:\\MCProjects'
    },
    devstats: true,
    theme: 'light'
  });

  // 开发页：项目卡上的「开发测试」按钮默认藏在 hover 里（见 components.css 的
  // .pcard-launch），静态截图看不到主操作。给第一张卡片补上 hover 态，
  // 顺带展示这个入口。只在当前就是开发页时做，不切页。
  const devPage = document.getElementById('page-dev');
  if (devPage && !devPage.hidden) {
    const card = devPage.querySelector('.pcard');
    if (card) card.classList.add('ctx');
  }

  return 'stub-applied';
})();
