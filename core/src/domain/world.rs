//! 世界注册表与存档扫描。
//!
//! 存档实际位于 `%APPDATA%\MinecraftPE_Netease\minecraftWorlds\<levelId>\`，
//! 注册表只记录「哪个世界属于哪个项目」这类元信息。

use crate::data::config;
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
    /// 首次生成存档时使用的世界参数（`launch::WorldOptions` 的 JSON 形态）。
    ///
    /// 存档目录由游戏在首次启动时创建，所以在「登记世界」和「第一次开测」之间
    /// 必须先把这个参数存起来——Desktop 只是把它放在渲染进程内存里，
    /// 命令行做不到（两个进程），因此落到注册表。已生成的存档不再消费它。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<serde_json::Value>,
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
    let (y, m, d) = crate::domain::game::days_to_ymd(secs as i64 / 86_400);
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
            options: registered.and_then(|w| w.options.clone()),
        });
    }

    worlds.sort_by(|a, b| b.last_played_at.cmp(&a.last_played_at));
    Ok(worlds)
}

/// 登记一个「还没生成存档」的世界。
///
/// 真正的存档目录由游戏在第一次启动时创建（见 `docs/启动测试.md`），
/// 所以这里只写注册表，不碰 `minecraftWorlds\`。
///
/// 返回写入后的记录。同一个 `level_id` 已登记时报 `Conflict`——覆盖会静默
/// 改掉别人项目的世界归属。
pub fn create(
    level_id: &str,
    project_id: Option<String>,
    display_name: &str,
    options: Option<serde_json::Value>,
) -> AppResult<World> {
    validate_level_id(level_id)?;

    let mut registry = load_registry()?;
    if registry.worlds.iter().any(|w| w.level_id == level_id) {
        return Err(AppError::conflict(format!(
            "世界标识已被登记：{}",
            level_id
        )));
    }

    let record = World {
        level_id: level_id.to_string(),
        project_id,
        display_name: if display_name.trim().is_empty() {
            level_id.to_string()
        } else {
            display_name.trim().to_string()
        },
        last_played_at: Some(crate::domain::game::now_iso8601()),
        size_mb: 0.0,
        game_id: None,
        options,
    };

    registry.worlds.push(record.clone());
    save_registry(&registry)?;
    Ok(record)
}

/// 存档是否已经真实存在（游戏已生成过）。
pub fn world_exists(level_id: &str) -> bool {
    config::minecraft_worlds_dir()
        .map(|root| is_valid_world(&root.join(level_id)))
        .unwrap_or(false)
}

/// 生成新存档标识：mcdev_test_<32 hex>
pub fn new_level_id() -> String {
    let uuid = crate::domain::project::new_uuid();
    let hex: String = uuid.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    format!("mcdev_test_{}", hex)
}

/// 导出世界：把存档目录复制到目标 zip 之外的纯目录（不引压缩依赖）
pub fn export_world(level_id: &str, target_dir: &Path) -> AppResult<PathBuf> {
    // level_id 会拼进目标文件名，穿越字符必须在触盘前拦下
    validate_level_id(level_id)?;
    let worlds_root = config::minecraft_worlds_dir()?;
    export_world_from(&worlds_root, level_id, target_dir)
}

/// 导出的主体：存档根目录由调用方给定。
///
/// 拆出这一层只为了可测——`export_world` 的存档根固定在 `%APPDATA%` 下，
/// 测试没法在那里造数据。`level_id` 必须已通过 `validate_level_id`。
fn export_world_from(worlds_root: &Path, level_id: &str, target_dir: &Path) -> AppResult<PathBuf> {
    let source = worlds_root.join(level_id);
    if !source.is_dir() {
        return Err(AppError::not_found("存档目录不存在"));
    }

    config::ensure_dir(target_dir)?;
    let target = target_dir.join(format!("{}.mcworld", level_id));
    if target.exists() {
        // 导出物是**目录**（见本函数 doc），所以覆盖时也必须按目录删。
        // 早先这里用 remove_file：目标已存在时必然失败，等于「导出过一次就
        // 再也不能导出同一存档」，只能靠用户手动去删。
        fs::remove_dir_all(&target)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    /// 每个用例独占一个临时目录，开始前清掉上次残留（Windows 上删失败可能来自
    /// 上一轮未释放的句柄，所以清理失败不当作测试失败）
    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mcdev_world_{}", tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 造一个合法的存档目录：level.dat 必须大于 8 字节（见 is_valid_world）
    fn write_world(dir: &Path) {
        fs::create_dir_all(dir.join("db")).unwrap();
        fs::write(dir.join("level.dat"), b"leveldat-bytes").unwrap();
        fs::write(dir.join("db").join("000001.ldb"), b"db-bytes").unwrap();
        fs::write(dir.join("levelname.txt"), "测试世界").unwrap();
    }

    /// 目标不存在 → 导出成功，产出一个内容完整的新目录
    #[test]
    fn export_creates_missing_target() {
        let root = temp_root("export_new");
        let worlds = root.join("worlds");
        write_world(&worlds.join("mcdev_test_a"));
        let target_dir = root.join("out");

        let target = export_world_from(&worlds, "mcdev_test_a", &target_dir).unwrap();

        assert_eq!(target, target_dir.join("mcdev_test_a.mcworld"));
        assert!(target.is_dir());
        assert_eq!(
            fs::read(target.join("level.dat")).unwrap(),
            b"leveldat-bytes"
        );
        assert!(target.join("db").join("000001.ldb").is_file());
        assert_eq!(
            fs::read_to_string(target.join("levelname.txt")).unwrap(),
            "测试世界"
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// 回归点：目标已存在同名**目录**时必须能覆盖。
    /// 旧实现用 remove_file 删目录，必然失败——导出过一次就再也导不出来。
    #[test]
    fn export_overwrites_existing_target_directory() {
        let root = temp_root("export_overwrite");
        let worlds = root.join("worlds");
        write_world(&worlds.join("mcdev_test_b"));

        // 预置「上一次导出」留下的旧目录，里面还有应被清掉的旧文件
        let target = root.join("out").join("mcdev_test_b.mcworld");
        fs::create_dir_all(target.join("db")).unwrap();
        fs::write(target.join("level.dat"), b"old-and-long-enough").unwrap();
        fs::write(target.join("stale.ldb"), b"stale").unwrap();

        let target = export_world_from(&worlds, "mcdev_test_b", &root.join("out")).unwrap();

        assert_eq!(
            fs::read(target.join("level.dat")).unwrap(),
            b"leveldat-bytes",
            "覆盖后必须是新内容"
        );
        assert!(
            !target.join("stale.ldb").exists(),
            "旧目录里的残留文件必须被清掉，否则导出结果是两次的混合体"
        );
        assert!(target.join("db").join("000001.ldb").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    /// 存档不存在时给出明确错误，且不能留下空的目标目录
    #[test]
    fn export_reports_missing_source() {
        let root = temp_root("export_missing");
        let worlds = root.join("worlds");
        fs::create_dir_all(&worlds).unwrap();
        let target_dir = root.join("out");

        let err = export_world_from(&worlds, "mcdev_test_c", &target_dir).unwrap_err();
        assert!(err.message.contains("存档目录不存在"), "实际：{}", err.message);
        assert!(!target_dir.join("mcdev_test_c.mcworld").exists());

        let _ = fs::remove_dir_all(&root);
    }

    /// level_id 是拼进文件名的外部输入，穿越字符必须在触盘前被拒
    #[test]
    fn validate_level_id_rejects_traversal() {
        for bad in ["", "..", "../x", "a/b", "a\\b", "a b", "中文"] {
            assert!(
                validate_level_id(bad).is_err(),
                "levelId {:?} 应被拒绝",
                bad
            );
        }
        assert!(validate_level_id("mcdev_test_0123456789abcdef").is_ok());
    }
}
