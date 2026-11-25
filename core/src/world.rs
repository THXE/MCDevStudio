//! 世界注册表与存档扫描。
//!
//! 存档实际位于 `%APPDATA%\MinecraftPE_Netease\minecraftWorlds\<levelId>\`，
//! 注册表只记录「哪个世界属于哪个项目」这类元信息。

use crate::config;
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct World {
    pub level_id: String,
    pub project_id: Option<String>,
    pub display_name: String,
    pub last_played_at: Option<String>,
    pub size_mb: f64,
    #[serde(default)]
    pub game_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorldRegistry {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub worlds: Vec<World>,
}

pub fn load_registry() -> AppResult<WorldRegistry> {
    let path = config::worlds_path()?;
    Ok(
        config::read_json::<WorldRegistry>(&path)?.unwrap_or(WorldRegistry {
            version: 1,
            worlds: Vec::new(),
        }),
    )
}

pub fn save_registry(registry: &WorldRegistry) -> AppResult<()> {
    let path = config::worlds_path()?;
    let mut value = registry.clone();
    value.version = 1;
    config::write_json_atomic(&path, &value)
}

/// level_id 安全校验：允许 UUID、Base64 风格（含 `=`），禁止路径穿越
pub fn validate_level_id(level_id: &str) -> AppResult<()> {
    if level_id.is_empty() || level_id.len() > 64 {
        return Err(AppError::invalid("存档标识无效"));
    }
    if level_id.contains('/') || level_id.contains('\\') || level_id.contains("..") {
        return Err(AppError::invalid("存档标识不能包含路径分隔符"));
    }
    if !level_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '=')
    {
        return Err(AppError::invalid("存档标识含非法字符"));
    }
    Ok(())
}

/// 判断存档是否有效：level.dat 存在且大于 8 字节（与原项目口径一致）
pub fn is_valid_world(dir: &Path) -> bool {
    let level = dir.join("level.dat");
    match fs::metadata(&level) {
        Ok(meta) => meta.len() > 8,
        Err(_) => false,
    }
}

/// 读存档显示名：优先 levelname.txt
fn read_world_name(dir: &Path) -> Option<String> {
    let path = dir.join("levelname.txt");
    let text = fs::read_to_string(&path).ok()?;
    let name = text.trim().trim_start_matches('\u{feff}').trim().to_string();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

/// 递归统计目录体积（MB）
fn dir_size_mb(dir: &Path) -> f64 {
    let mut total: u64 = 0;
    let mut stack = vec![dir.to_path_buf()];
    let mut visited = 0;

    while let Some(current) = stack.pop() {
        visited += 1;
        if visited > 20000 {
            break;
        }
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                total += meta.len();
            } else if meta.is_dir() {
                stack.push(entry.path());
            }
        }
    }

    (total as f64) / (1024.0 * 1024.0)
}

fn modified_iso(dir: &Path) -> Option<String> {
    let meta = fs::metadata(dir).ok()?;
    let modified = meta.modified().ok()?;
    let secs = modified
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (y, m, d) = crate::game::days_to_ymd(secs as i64 / 86_400);
    let rem = secs % 86_400;
    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    ))
}

/// 扫描存档目录，合并注册表中的项目绑定信息
pub fn scan_worlds(registry: &WorldRegistry) -> AppResult<Vec<World>> {
    let root = config::minecraft_worlds_dir()?;
    if !root.is_dir() {
        return Ok(Vec::new());
    }

    let mut worlds = Vec::new();
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }

        let dir = entry.path();
        if !is_valid_world(&dir) {
            continue;
        }

        let level_id = entry.file_name().to_string_lossy().to_string();
        let registered = registry.worlds.iter().find(|w| w.level_id == level_id);

        worlds.push(World {
            display_name: read_world_name(&dir).unwrap_or_else(|| level_id.clone()),
            level_id,
            project_id: registered.and_then(|w| w.project_id.clone()),
            last_played_at: modified_iso(&dir),
            size_mb: (dir_size_mb(&dir) * 10.0).round() / 10.0,
            game_id: registered.and_then(|w| w.game_id.clone()),
        });
    }

    worlds.sort_by(|a, b| b.last_played_at.cmp(&a.last_played_at));
    Ok(worlds)
}

/// 生成新存档标识：mcdev_test_<32 hex>
pub fn new_level_id() -> String {
    let uuid = crate::project::new_uuid();
    let hex: String = uuid.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    format!("mcdev_test_{}", hex)
}

/// 导出世界：把存档目录复制到目标 zip 之外的纯目录（不引压缩依赖）
pub fn export_world(level_id: &str, target_dir: &Path) -> AppResult<PathBuf> {
    validate_level_id(level_id)?;

    let source = config::minecraft_worlds_dir()?.join(level_id);
    if !source.is_dir() {
        return Err(AppError::not_found("存档目录不存在"));
    }

    config::ensure_dir(target_dir)?;
    let target = target_dir.join(format!("{}.mcworld", level_id));
    if target.exists() {
        fs::remove_file(&target)?;
    }

    copy_dir_recursive(&source, &target)?;
    Ok(target)
}

fn copy_dir_recursive(source: &Path, target: &Path) -> AppResult<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let to = target.join(entry.file_name());
        let meta = entry.metadata()?;
        if meta.is_dir() {
            copy_dir_recursive(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}
