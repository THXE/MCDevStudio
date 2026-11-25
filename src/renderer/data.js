/* ============================================================
   Data — 界面数据模型
   当前阶段为前端原型：数据来自示例，接口形状与 sidecar 约定一致。
   接入 Rust core 时只替换本文件底部的 load* 函数实现。
   ============================================================ */

export const GAME_VERSIONS = [
  {
    id: '3.10.0.448891',
    version: '3.10.0.448891',
    path: 'D:\\MinecraftPE_Netease\\3.10.0.448891',
    clientType: 'opengl',
    engines: ['opengl'],
    status: 'ok',
    addedAt: '2026-11-12T09:20:00+08:00',
    default: true
  },
  {
    id: '3.9.0.420447',
    version: '3.9.0.420447',
    path: 'D:\\MinecraftPE_Netease\\3.9.0.420447',
    clientType: 'opengl',
    engines: ['opengl'],
    status: 'ok',
    addedAt: '2026-10-28T14:05:00+08:00',
    default: false
  },
  {
    id: '3.10.0.446512',
    version: '3.10.0.446512',
    path: 'E:\\MC\\3.10.0.446512',
    clientType: 'haldra',
    engines: ['opengl', 'renderdragon'],
    status: 'missing',
    addedAt: '2026-11-02T11:40:00+08:00',
    default: false
  }
];

export const PROJECTS = [
  {
    id: 'p-crab',
    displayName: '螃蟹',
    folderName: 'Crab',
    namespace: 'thcrab',
    path: 'D:\\MCStudioDownload\\work\\Cpp\\AddOn\\Crab',
    type: 'mod',
    pinned: true,
    updatedAt: '2026-11-21T14:36:00+08:00',
    packs: [
      { kind: 'behavior', name: 'CrabScript', uuid: '5a2c9c82-4149-4ff4-b72d-27e021360a9b' },
      { kind: 'resource', name: 'CrabRes', uuid: '8f1a2c74-3c0b-4d61-9a12-6b0d5e21c334' }
    ],
    gameId: '3.10.0.448891',
    lastWorldId: '6fe83f00-7f85-4986-9ac6-409474f75dea'
  },
  {
    id: 'p-tide',
    displayName: '潮汐杀手',
    folderName: 'TideSlayer',
    namespace: 'thtide',
    path: 'D:\\MCProjects\\TideSlayer',
    type: 'mod',
    pinned: false,
    updatedAt: '2026-11-21T14:40:00+08:00',
    packs: [
      { kind: 'behavior', name: 'TideScript', uuid: '2b7f9a41-58ce-4b09-8d31-7f4a6c2e9d10' }
    ],
    gameId: null,
    lastWorldId: 'd8cf2389-6156-455f-b85f-238dbae6509d'
  },
  {
    id: 'p-customtree',
    displayName: 'CustomTree',
    folderName: 'CustomTree',
    namespace: 'thtree',
    path: 'D:\\MCProjects\\CustomTree',
    type: 'mod',
    pinned: false,
    updatedAt: '2026-11-14T16:26:00+08:00',
    packs: [
      { kind: 'behavior', name: 'TreeScript', uuid: 'c4e81b23-96f2-4a70-b5d8-13e7a9f0c845' },
      { kind: 'resource', name: 'TreeRes', uuid: '7d0f2a85-1b3c-49e6-a742-58c1d9b40f27' }
    ],
    gameId: '3.10.0.448891',
    lastWorldId: '085b2ed2-37b4-4050-8cea-220e0305c556'
  },
  {
    id: 'p-furnace',
    displayName: '熔炉扩展',
    folderName: 'FurnacePlus',
    namespace: 'thfurnace',
    path: 'D:\\MCProjects\\FurnacePlus',
    type: 'mod',
    pinned: false,
    updatedAt: '2026-11-08T19:12:00+08:00',
    packs: [
      { kind: 'behavior', name: 'FurnaceScript', uuid: '9a3c5e17-2d48-4f61-8b03-6e2f7a1d5c98' }
    ],
    gameId: null,
    lastWorldId: null
  },
  {
    id: 'p-enchant',
    displayName: '附魔扩展',
    folderName: 'EnchantPlus',
    namespace: 'thenchant',
    path: 'D:\\MCProjects\\EnchantPlus',
    type: 'mod',
    pinned: false,
    updatedAt: '2026-11-05T10:02:00+08:00',
    packs: [
      { kind: 'behavior', name: 'EnchantScript', uuid: '1e6b8d34-7c25-4a09-9f81-2b4d6e8a0c73' }
    ],
    gameId: null,
    lastWorldId: null
  },
  {
    id: 'p-empty',
    displayName: '空项目',
    folderName: 'Blank',
    namespace: 'thblank',
    path: 'D:\\MCProjects\\Blank',
    type: 'mod',
    pinned: false,
    updatedAt: '2026-10-30T08:45:00+08:00',
    packs: [],
    gameId: null,
    lastWorldId: null
  }
];

/* 来自 %APPDATA%\MinecraftPE_Netease\minecraftWorlds 的真实条目 */
export const WORLDS = [
  {
    levelId: '6fe83f00-7f85-4986-9ac6-409474f75dea',
    displayName: '螃蟹开发测试',
    projectId: 'p-crab',
    lastPlayedAt: '2026-11-21T14:36:00+08:00',
    sizeMb: 78.4
  },
  {
    levelId: 'd8cf2389-6156-455f-b85f-238dbae6509d',
    displayName: '潮汐杀手开发测试',
    projectId: 'p-tide',
    lastPlayedAt: '2026-11-21T14:40:00+08:00',
    sizeMb: 41.2
  },
  {
    levelId: '085b2ed2-37b4-4050-8cea-220e0305c556',
    displayName: 'CustomTree开发测试',
    projectId: 'p-customtree',
    lastPlayedAt: '2026-11-14T16:26:00+08:00',
    sizeMb: 96.7
  },
  {
    levelId: '67c8af66-49cf-4ada-b7a0-967c07ca8287',
    displayName: '螃蟹开发测试(3)',
    projectId: 'p-crab',
    lastPlayedAt: '2026-11-15T10:59:00+08:00',
    sizeMb: 63.1
  },
  {
    levelId: '4326ee80-64c6-47be-ba9f-9d10b60fd2b2',
    displayName: '螃蟹开发测试(2)',
    projectId: 'p-crab',
    lastPlayedAt: '2026-11-14T20:48:00+08:00',
    sizeMb: 62.8
  },
  {
    levelId: 'af2ad9ff-9c9a-4bef-bd4a-95e024e90f06',
    displayName: '螃蟹开发测试(1)',
    projectId: 'p-crab',
    lastPlayedAt: '2026-11-14T20:42:00+08:00',
    sizeMb: 60.2
  },
  {
    levelId: 'a47950df-7633-41a1-8f43-148f3cc2f559',
    displayName: '螃蟹开发测试2',
    projectId: 'p-crab',
    lastPlayedAt: '2026-11-15T12:48:00+08:00',
    sizeMb: 58.9
  },
  {
    levelId: 'a2162346-8b8d-423c-a9fa-a1a89796e60a',
    displayName: '潮汐杀手开发测试(1)',
    projectId: 'p-tide',
    lastPlayedAt: '2026-11-11T21:39:00+08:00',
    sizeMb: 40.6
  },
  {
    levelId: 'ca6d6ff8-e780-4997-85e1-c1af4520f502',
    displayName: '潮汐杀手开发测试(2)',
    projectId: 'p-tide',
    lastPlayedAt: '2026-11-11T21:40:00+08:00',
    sizeMb: 40.9
  },
  {
    levelId: 'pZ4MOh2o5NA=',
    displayName: '螃蟹开发测试3',
    projectId: 'p-crab',
    lastPlayedAt: '2026-11-14T22:14:00+08:00',
    sizeMb: 63.1
  },
  {
    levelId: 'XsDgYivQmeE=',
    displayName: '螃蟹开发测试4',
    projectId: 'p-crab',
    lastPlayedAt: '2026-11-15T11:23:00+08:00',
    sizeMb: 58.9
  }
];

export const MOD_GROUPS = [
  {
    id: 'g-core',
    name: '常用组合',
    projectIds: ['p-furnace', 'p-enchant']
  }
];

export const CONFIG = {
  gameInstallRoot: 'D:\\MinecraftPE_Netease',
  defaultGameId: '3.10.0.448891',
  autoCheckGames: true,
  hotReloadKey: 119,
  hotReloadKeyLabel: 'F8',
  reloadNotify: true,
  logFilter: true,
  theme: 'light',
  reduceMotion: false,
  keepLogin: true,
  projectRoot: 'D:\\MCProjects'
};

export const DOWNLOAD_VERSIONS = [
  {
    id: '3.10.0.450112',
    version: '3.10.0.450112',
    clientType: 'opengl',
    sizeMb: 1486,
    publishedAt: '2026-11-20T00:00:00+08:00'
  },
  {
    id: '3.10.0.448891',
    version: '3.10.0.448891',
    clientType: 'opengl',
    sizeMb: 1472,
    publishedAt: '2026-11-12T00:00:00+08:00'
  },
  {
    id: '3.9.0.420447',
    version: '3.9.0.420447',
    clientType: 'opengl',
    sizeMb: 1403,
    publishedAt: '2026-10-26T00:00:00+08:00'
  }
];

export const AUTH = {
  state: 'anonymous', // anonymous | signing | signed | expired | offline
  user: null
};

export const ENGINE_OPTIONS = [
  { value: 'opengl', label: 'OpenGL' },
  { value: 'renderdragon', label: 'RenderDragon' }
];

export const RUNTIME = {
  version: '0.1.0',
  electron: '-'
};
