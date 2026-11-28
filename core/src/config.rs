//! 路径与配置。软件状态只写 `%LOCALAPPDATA%\MCDevStudio\`。

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const APP_DIR_NAME: &str = "MCDevStudio";
pub const GAME_DATA_DIR: &str = "MinecraftPE_Netease";

/// 全局配置
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub version: u32,
    pub game_install_root: String,
    pub default_game_id: Option<String>,
    pub auto_check_games: bool,
    pub hot_reload_key: u16,
    pub theme: String,
    pub project_root: String,
    /// 保持登录（PRD 13.2）
    pub keep_login: bool,
    /// 热重载后在聊天框提示（PRD 6.4）
    pub reload_notify: bool,
    /// 日志噪音过滤（PRD 6.3）
    pub log_filter: bool,
    /// 减弱动效
    pub reduce_motion: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: 1,
            game_install_root: String::new(),
            default_game_id: None,
            auto_check_games: true,
            hot_reload_key: 119, // F8
            theme: "light".to_string(),
            project_root: String::new(),
            keep_login: true,
            reload_notify: true,
            log_filter: true,
            reduce_motion: false,
        }
    }
}

/// 所有软件自有数据的根目录
pub fn data_root() -> AppResult<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| AppError::io("无法定位 LOCALAPPDATA 目录"))?;
    Ok(base.join(APP_DIR_NAME))
}

/// 游戏运行数据目录（存档、options.txt 等）
pub fn game_data_root() -> AppResult<PathBuf> {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| AppError::io("无法定位 APPDATA 目录"))?;
    Ok(base.join(GAME_DATA_DIR))
}

/// 开发者测试的包目录：`MinecraftPE_Netease\games\com.netease\`
///
/// **不要用 `MinecraftPE_Netease\behavior_packs\`**——那是普通玩家的
/// 导入目录，开发者测试加载的是这里。MCStudio 也是往这里建 junction。
pub fn developer_game_dir() -> Option<PathBuf> {
    let base = game_data_root().ok()?;
    let dir = base.join("games").join("com.netease");
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

pub fn minecraft_worlds_dir() -> AppResult<PathBuf> {
    Ok(game_data_root()?.join("minecraftWorlds"))
}

pub fn config_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("config.json"))
}

pub fn projects_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("projects.json"))
}

pub fn worlds_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("worlds.json"))
}

pub fn games_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("games.json"))
}

/// 登录凭据目录：`%LOCALAPPDATA%\MCDevStudio\auth\`
///
/// 契约第五节点明「凭据位置只允许这一个目录」。
pub fn auth_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("auth"))
}

/// 会话文件。内容是主进程解密后的会话 JSON（DPAPI 加解密在 Node 侧）。
pub fn auth_session_path() -> AppResult<PathBuf> {
    Ok(auth_dir()?.join("session.json"))
}

/// 游戏安装目录：`%LOCALAPPDATA%\MCDevStudio\games\`
///
/// 与 `MinecraftPE_Netease`（游戏自身的运行数据）严格分开：
/// 这里放的是本项目下载并校验过的游戏本体。
pub fn games_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("games"))
}

/// 下载缓存目录：`%LOCALAPPDATA%\MCDevStudio\downloads\`
///
/// 放 `<version>-patch.json`、`minecraft-<version>.zip` 与续传用的 `.part`。
pub fn downloads_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("downloads"))
}

/// 解压暂存区：`%LOCALAPPDATA%\MCDevStudio\stage\`
///
/// 主进程把 zip 解到这里，内核校验通过后再同卷 rename 到 `games/<version>`。
/// **必须与 `games/` 同卷**，否则 rename 会退化成跨卷拷贝，失去原子性。
pub fn stage_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("stage"))
}

pub fn ensure_dir(path: &Path) -> AppResult<()> {
    if path.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(path)?;
    Ok(())
}

/// 原子写：先写临时文件再改名，避免断电留下半个 JSON
pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        ensure_dir(parent)?;
    }

    let text = serde_json::to_string_pretty(value)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text.as_bytes())?;

    // Windows 上 rename 覆盖已存在文件会失败，先删目标
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> AppResult<Option<T>> {
    if !path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(path)?;
    if text.trim().is_empty() {
        return Ok(None);
    }
    let value = serde_json::from_str(&text)?;
    Ok(Some(value))
}

pub fn load_config() -> AppResult<Config> {
    let path = config_path()?;
    Ok(read_json::<Config>(&path)?.unwrap_or_default())
}

pub fn save_config(config: &Config) -> AppResult<()> {
    write_json_atomic(&config_path()?, config)
}
