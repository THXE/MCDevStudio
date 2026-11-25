//! 游戏版本扫描与状态判定。对齐 PRD §8 与 IMPLEMENTATION.md §6.1

use crate::config;
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const EXE_NAME: &str = "Minecraft.Windows.exe";
pub const PATCH_NAME: &str = "patch.json";
pub const MARKER_NAME: &str = ".mcdev-game.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GameStatus {
    /// 三项齐全
    Ok,
    /// 目录存在但缺 exe 或 patch.json
    Missing,
    /// 目录不存在或无权限
    Broken,
}

impl GameStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            GameStatus::Ok => "ok",
            GameStatus::Missing => "missing",
            GameStatus::Broken => "broken",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameVersion {
    pub id: String,
    pub version: String,
    pub path: String,
    pub client_type: String,
    pub engines: Vec<String>,
    pub status: String,
    pub added_at: String,
    pub default: bool,
    /// patch.json 中记录的文件数，用于展示
    pub file_count: u32,
}

/// 目录名是否为版本号格式，如 3.10.0.448891
pub fn looks_like_version(name: &str) -> bool {
    if name.is_empty() || name.len() > 32 {
        return false;
    }
    let parts: Vec<&str> = name.split('.').collect();
    if parts.len() < 2 || parts.len() > 6 {
        return false;
    }
    parts
        .iter()
        .all(|p| !p.is_empty() && p.len() <= 8 && p.chars().all(|c| c.is_ascii_digit()))
}

/// 判定客户端类型：haldra 客户端才支持 RenderDragon
fn detect_client_type(dir: &Path, patch: Option<&serde_json::Value>) -> (String, Vec<String>) {
    let mut is_haldra = false;

    if let Some(patch) = patch {
        let text = patch.to_string().to_ascii_lowercase();
        if text.contains("haldra") || text.contains("renderdragon") {
            is_haldra = true;
        }
    }

    if !is_haldra {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if name.contains("haldra") {
                    is_haldra = true;
                    break;
                }
            }
        }
    }

    if is_haldra {
        (
            "haldra".to_string(),
            vec!["opengl".to_string(), "renderdragon".to_string()],
        )
    } else {
        ("opengl".to_string(), vec!["opengl".to_string()])
    }
}

/// 读取 patch.json 里的文件数；读不到就返回 0，不算错误
fn count_patch_files(dir: &Path) -> u32 {
    let path = dir.join(PATCH_NAME);
    let Ok(text) = fs::read_to_string(&path) else {
        return 0;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return 0;
    };

    // 官方清单结构可能是 { files: { path: md5 } } 或 { files: [...] }，两种都兼容
    match value.get("files") {
        Some(serde_json::Value::Object(map)) => map.len() as u32,
        Some(serde_json::Value::Array(list)) => list.len() as u32,
        _ => 0,
    }
}

/// 快速检查单个版本目录
pub fn inspect_dir(dir: &Path) -> AppResult<GameVersion> {
    let version = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| AppError::invalid("目录名无效"))?;

    if !dir.is_dir() {
        return Err(AppError::not_found(format!("目录不存在：{}", dir.display())));
    }

    let exe_path = dir.join(EXE_NAME);
    let patch_path = dir.join(PATCH_NAME);

    let has_exe = exe_path.is_file();
    let has_patch = patch_path.is_file();

    let status = if has_exe && has_patch {
        GameStatus::Ok
    } else {
        GameStatus::Missing
    };

    let patch_value = if has_patch {
        fs::read_to_string(&patch_path)
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    } else {
        None
    };

    let (client_type, engines) = detect_client_type(dir, patch_value.as_ref());

    Ok(GameVersion {
        id: version.clone(),
        version,
        path: dir.to_string_lossy().to_string(),
        client_type,
        engines,
        status: status.as_str().to_string(),
        added_at: now_iso8601(),
        default: false,
        file_count: count_patch_files(dir),
    })
}

/// 扫描安装根目录下的所有版本子目录
pub fn scan_root(root: &Path) -> AppResult<Vec<GameVersion>> {
    if !root.is_dir() {
        return Err(AppError::not_found(format!(
            "游戏目录不存在：{}",
            root.display()
        )));
    }

    let mut found = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !looks_like_version(&name) {
            continue;
        }
        match inspect_dir(&entry.path()) {
            Ok(game) => found.push(game),
            Err(_) => continue,
        }
    }

    // 新版本在前
    found.sort_by(|a, b| b.version.cmp(&a.version));
    Ok(found)
}

pub fn now_iso8601() -> String {
    // 不引入 chrono：用系统时间换算成 UTC ISO8601，前端只做展示与排序
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let days = secs / 86_400;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    let (year, month, day) = civil_from_days(days as i64);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, month, day, hour, minute, second
    )
}

/// 由 Unix 天数换算公历年月日（供其它模块复用）
pub fn days_to_ymd(days: i64) -> (i64, u32, u32) {
    civil_from_days(days)
}

/// 由 Unix 天数换算公历年月日（Howard Hinnant 算法）
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 已配置的游戏列表（存于软件数据目录）
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GameRegistry {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub games: Vec<GameVersion>,
}

pub fn load_registry() -> AppResult<GameRegistry> {
    let path = config::games_path()?;
    Ok(config::read_json::<GameRegistry>(&path)?.unwrap_or(GameRegistry {
        version: 1,
        games: Vec::new(),
    }))
}

pub fn save_registry(registry: &GameRegistry) -> AppResult<()> {
    let path = config::games_path()?;
    let mut value = registry.clone();
    value.version = 1;
    config::write_json_atomic(&path, &value)
}

/// 重新检查所有已配置游戏的状态。目录被外部删除时状态转为 broken。
pub fn refresh_all(registry: &mut GameRegistry) -> AppResult<()> {
    for game in registry.games.iter_mut() {
        let dir = PathBuf::from(&game.path);
        if !dir.is_dir() {
            game.status = GameStatus::Broken.as_str().to_string();
            continue;
        }
        if let Ok(fresh) = inspect_dir(&dir) {
            game.status = fresh.status;
            game.client_type = fresh.client_type;
            game.engines = fresh.engines;
            game.file_count = fresh.file_count;
        }
    }
    Ok(())
}
