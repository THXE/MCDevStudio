# 开发进度

> 本文件已被拆分重构。当前状态请查看：
>
> - [功能清单](FEATURES.md) —— 已完成 / 未实现
> - [启动测试实现](LAUNCH.md) —— 核心功能完整说明
> - [软件生命周期](LIFECYCLE.md) —— 进程启停
> - [项目结构](STRUCTURE.md) —— 模块职责

---

## 当前状态（摘要）

| 层 | 状态 |
| --- | --- |
| Electron 界面 | 完成 |
| Rust 业务内核 | 完成，已接入 |
| 游戏扫描 / 导入 | 可用 |
| 项目创建 / 导入 / 配置 | 可用 |
| 存档扫描 / 绑定 | 可用 |
| 启动测试 | 可用，模组能正常加载 |
| 登录 / 下载 / 热重载 | 未实现 |

---

## 关键实现结论

启动测试能正常工作的三个必要条件：

1. **世界参数写 `level.dat`（NBT）**，不是写 cppconfig
2. **包注入到 `%APPDATA%\MinecraftPE_Netease\games\com.netease\`**
3. **世界清单文件名是 `world_behavior_packs.json`，无 `netease_` 前缀**

详见 [启动测试实现](LAUNCH.md)。