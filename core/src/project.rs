//! 项目注册表与项目识别。
//! 软件状态不写进用户项目目录，避免污染代码仓库。

use crate::config;
use crate::error::{AppError, AppResult};
use crate::game::days_to_ymd;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackRef {
    pub kind: String,
    pub name: String,
    pub uuid: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub display_name: String,
    pub folder_name: String,
    pub namespace: String,
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    /// 创建时选用的模板：blank / item / block
    #[serde(default)]
    pub template: String,
    #[serde(default)]
    pub pinned: bool,
    pub updated_at: String,
    #[serde(default)]
    pub packs: Vec<PackRef>,
    #[serde(default)]
    pub game_id: Option<String>,
    #[serde(default)]
    pub last_world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRegistry {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub projects: Vec<Project>,
}

pub fn projects_path() -> AppResult<PathBuf> {
    config::projects_path()
}

pub fn load_registry() -> AppResult<ProjectRegistry> {
    let path = projects_path()?;
    Ok(
        config::read_json::<ProjectRegistry>(&path)?.unwrap_or(ProjectRegistry {
            version: 1,
            projects: Vec::new(),
        }),
    )
}

pub fn save_registry(registry: &ProjectRegistry) -> AppResult<()> {
    let path = projects_path()?;
    let mut value = registry.clone();
    value.version = 1;
    config::write_json_atomic(&path, &value)
}

/// 目录名校验：不能含空格与文件系统非法字符
pub fn validate_folder_name(name: &str) -> AppResult<()> {
    if name.trim().is_empty() {
        return Err(AppError::invalid("项目名称不能为空"));
    }
    if name.len() > 64 {
        return Err(AppError::invalid("项目名称过长"));
    }
    if name.contains(' ') {
        return Err(AppError::invalid("项目名称不能包含空格"));
    }
    for c in ['\\', '/', ':', '*', '?', '"', '<', '>', '|'] {
        if name.contains(c) {
            return Err(AppError::invalid(format!(
                "项目名称不能包含字符 {}",
                c
            )));
        }
    }
    if name.starts_with('.') {
        return Err(AppError::invalid("项目名称不能以点开头"));
    }
    Ok(())
}

/// 命名空间：小写字母、数字、下划线
pub fn validate_namespace(ns: &str) -> AppResult<()> {
    if ns.is_empty() {
        return Err(AppError::invalid("命名空间不能为空"));
    }
    if ns.len() > 32 {
        return Err(AppError::invalid("命名空间过长"));
    }
    if !ns
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    {
        return Err(AppError::invalid("命名空间仅允许小写字母、数字与下划线"));
    }
    if ns.starts_with(|c: char| c.is_ascii_digit()) {
        return Err(AppError::invalid("命名空间不能以数字开头"));
    }
    Ok(())
}

/// 生成 8-4-4-4-12 格式的 UUID v4（不引第三方 crate，用系统时间与随机哈希做熵源）
pub fn new_uuid() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    use std::time::{SystemTime, UNIX_EPOCH};

    let mut bytes = [0u8; 16];
    let seed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);

    for (i, slot) in bytes.iter_mut().enumerate() {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u64(seed.wrapping_add(i as u64));
        hasher.write_u32(i as u32);
        *slot = (hasher.finish() & 0xFF) as u8;
    }

    // 版本位 v4
    bytes[6] = (bytes[6] & 0x0F) | 0x40;
    // variant 位
    bytes[8] = (bytes[8] & 0x3F) | 0x80;

    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11],
        bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

/// 从 manifest.json 读取包信息：uuid、名称、是否行为包
///
/// 类型判定必须读 `modules[].type`：行为包声明 `data` / `script`，
/// 资源包声明 `resources`。**不能靠「有没有 scripts 目录」猜**——
/// 纯数据驱动的行为包（只有实体、方块定义）没有 scripts 目录。
fn read_manifest(path: &Path) -> Option<(String, String, bool)> {
    let text = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let header = value.get("header")?;
    let uuid = header.get("uuid")?.as_str()?.to_string();
    let name = header
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("pack")
        .to_string();

    let mut is_behavior = false;
    if let Some(modules) = value.get("modules").and_then(|m| m.as_array()) {
        for module in modules {
            let kind = module
                .get("type")
                .and_then(|t| t.as_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            match kind.as_str() {
                "data" | "script" | "javascript" => {
                    is_behavior = true;
                    break;
                }
                "resources" | "client_data" | "skin_pack" => {
                    is_behavior = false;
                    break;
                }
                _ => continue,
            }
        }
    }

    Some((uuid, name, is_behavior))
}

/// 递归查找目录下的所有 manifest.json，识别行为包 / 资源包
pub fn discover_packs(root: &Path) -> Vec<PackRef> {
    let mut packs = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0;

    while let Some(dir) = stack.pop() {
        visited += 1;
        if visited > 4000 {
            break; // 防御异常深的目录
        }

        let manifest = dir.join("manifest.json");
        if manifest.is_file() {
            if let Some((uuid, name, is_behavior)) = read_manifest(&manifest) {
                let kind = if is_behavior { "behavior" } else { "resource" };
                packs.push(PackRef {
                    kind: kind.to_string(),
                    name,
                    uuid,
                });
            }
            // manifest 所在目录即包根，不再深入
            continue;
        }

        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            // 跳过明显无关的目录
            if matches!(
                name.as_str(),
                "node_modules" | ".git" | "target" | "build" | "dist" | ".idea" | ".vscode"
            ) {
                continue;
            }
            stack.push(path);
        }
    }

    packs
}

/// 扫描一个已有项目目录，生成项目记录
pub fn inspect_project_dir(dir: &Path, namespace: &str) -> AppResult<Project> {
    if !dir.is_dir() {
        return Err(AppError::not_found(format!(
            "项目目录不存在：{}",
            dir.display()
        )));
    }

    let folder_name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| AppError::invalid("项目目录名无效"))?;

    let packs = discover_packs(dir);

    let updated_at = fs::metadata(dir)
        .and_then(|m| m.modified())
        .map(|t| {
            let secs = t
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let (y, m, d) = days_to_ymd(secs as i64 / 86_400);
            let rem = secs % 86_400;
            format!(
                "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
                y,
                m,
                d,
                rem / 3600,
                (rem % 3600) / 60,
                rem % 60
            )
        })
        .unwrap_or_else(|_| crate::game::now_iso8601());

    Ok(Project {
        id: new_uuid(),
        display_name: folder_name.clone(),
        folder_name,
        namespace: namespace.to_string(),
        path: dir.to_string_lossy().to_string(),
        kind: "mod".to_string(),
        template: ProjectTemplate::Blank.as_str().to_string(),
        pinned: false,
        updated_at,
        packs,
        game_id: None,
        last_world_id: None,
    })
}

/// 项目骨架的模板类型。PRD 5.2 的「模板」下拉对应这里。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectTemplate {
    /// 空白模组：只有入口与服务端系统
    Blank,
    /// 物品扩展：空白 + 一份 netease_items_beh 示例
    Item,
    /// 方块包：空白 + 一份 netease_blocks 示例
    Block,
}

impl ProjectTemplate {
    /// 从字符串解析，未知值退回空白模组
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "item" => Self::Item,
            "block" => Self::Block,
            _ => Self::Blank,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Blank => "blank",
            Self::Item => "item",
            Self::Block => "block",
        }
    }
}

/// 生成项目骨架（行为包 + 资源包 + 入口 + 服务端系统）。
///
/// **RegisterSystem 的 clsPath 首段**：官方文档明确「路径从脚本的第一层开始算起」，
/// 所以对 `behavior_pack/<namespace>Script/` 这一层，clsPath 首段是
/// `<namespace>Script`，而不是 `<namespace>`。写错会导致 ModSDK 找不到类。
pub fn scaffold_project(
    root: &Path,
    folder_name: &str,
    display_name: &str,
    namespace: &str,
    template: ProjectTemplate,
) -> AppResult<PathBuf> {
    validate_folder_name(folder_name)?;
    validate_namespace(namespace)?;

    let target = root.join(folder_name);
    if target.exists() {
        return Err(AppError::conflict(format!(
            "目标目录已存在：{}",
            target.display()
        )));
    }

    let behavior = target.join("behavior_pack");
    let resource = target.join("resource_pack");
    let script_folder = format!("{}Script", namespace);
    let script_dir = behavior.join(&script_folder);

    config::ensure_dir(&script_dir)?;
    config::ensure_dir(&resource)?;

    let behavior_uuid = new_uuid();
    let resource_uuid = new_uuid();
    let script_uuid = new_uuid();

    let behavior_manifest = serde_json::json!({
        "format_version": 1,
        "header": {
            "name": display_name,
            "description": "",
            "uuid": behavior_uuid,
            "version": [1, 0, 0],
            "min_engine_version": [1, 21, 0]
        },
        "modules": [
            { "type": "data", "uuid": script_uuid, "version": [1, 0, 0] }
        ]
    });

    let resource_manifest = serde_json::json!({
        "format_version": 1,
        "header": {
            "name": format!("{} 资源包", display_name),
            "description": "",
            "uuid": resource_uuid,
            "version": [1, 0, 0],
            "min_engine_version": [1, 21, 0]
        },
        "modules": [
            { "type": "resources", "uuid": new_uuid(), "version": [1, 0, 0] }
        ]
    });

    config::write_json_atomic(&behavior.join("manifest.json"), &behavior_manifest)?;
    config::write_json_atomic(&resource.join("manifest.json"), &resource_manifest)?;

    fs::write(script_dir.join("__init__.py"), "")?;

    // clsPath = <脚本文件夹>.<模块名>.<类名>
    // 脚本文件夹是 <namespace>Script，模块文件是 <namespace>ServerSystem.py
    let cls_path = format!(
        "{}.{}ServerSystem.{}ServerSystem",
        script_folder, namespace, namespace
    );

    fs::write(
        script_dir.join("modMain.py"),
        format!(
            "# -*- coding: utf-8 -*-\n\
             # {} 的 ModSDK 入口\n\n\
             import mod.server.extraServerApi as serverApi\n\
             from mod.common.mod import Mod\n\n\n\
             @Mod.Binding(name=\"{}\", version=\"1.0.0\")\n\
             class {}(object):\n\
             \x20   def __init__(self):\n\
             \x20       pass\n\n\
             \x20   @Mod.InitServer()\n\
             \x20   def InitServer(self):\n\
             \x20       serverApi.RegisterSystem(\n\
             \x20           \"{}\",\n\
             \x20           \"{}ServerSystem\",\n\
             \x20           \"{}\"\n\
             \x20       )\n\n\
             \x20   @Mod.DestroyServer()\n\
             \x20   def DestroyServer(self):\n\
             \x20       pass\n",
            display_name, namespace, namespace, namespace, namespace, cls_path
        ),
    )?;

    // 服务端系统：RegisterSystem 引用的类必须真实存在，否则 import 失败
    fs::write(
        script_dir.join(format!("{}ServerSystem.py", namespace)),
        format!(
            "# -*- coding: utf-8 -*-\n\
             # {} 的服务端系统\n\n\
             import mod.server.extraServerApi as serverApi\n\n\
             ServerSystem = serverApi.GetServerSystemCls()\n\n\n\
             class {}ServerSystem(ServerSystem):\n\
             \x20   def __init__(self, namespace, systemName):\n\
             \x20       ServerSystem.__init__(self, namespace, systemName)\n",
            display_name, namespace
        ),
    )?;

    // 按模板补充示例内容
    match template {
        ProjectTemplate::Blank => {}
        ProjectTemplate::Item => {
            write_item_sample(&behavior, namespace)?;
        }
        ProjectTemplate::Block => {
            write_block_sample(&behavior, namespace)?;
        }
    }

    Ok(target)
}

/// 物品扩展模板：一份最小可用的 netease_items_beh 定义
fn write_item_sample(behavior: &Path, namespace: &str) -> AppResult<()> {
    let dir = behavior.join("netease_items_beh");
    config::ensure_dir(&dir)?;

    let item = serde_json::json!({
        "format_version": "1.10",
        "minecraft:item": {
            "description": {
                "identifier": format!("{}:example_item", namespace),
                "category": "items"
            },
            "components": {
                "minecraft:max_stack_size": 64,
                "minecraft:icon": format!("{}_example_item", namespace)
            }
        }
    });

    config::write_json_atomic(&dir.join(format!("{}_example_item.json", namespace)), &item)?;
    Ok(())
}

/// 方块包模板：一份最小可用的 netease_blocks 定义
fn write_block_sample(behavior: &Path, namespace: &str) -> AppResult<()> {
    let dir = behavior.join("netease_blocks");
    config::ensure_dir(&dir)?;

    let block = serde_json::json!({
        "format_version": "1.10",
        "minecraft:block": {
            "description": {
                "identifier": format!("{}:example_block", namespace)
            },
            "components": {
                "minecraft:destroy_time": { "value": 1.5 },
                "minecraft:explosion_resistance": { "value": 10.0 },
                "minecraft:block_light_absorption": { "value": 0 }
            }
        }
    });

    config::write_json_atomic(&dir.join(format!("{}_example_block.json", namespace)), &block)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mcdev_scaffold_{}", tag));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::create_dir_all(&dir);
        dir
    }

    /// 脚手架生成的 RegisterSystem clsPath 首段必须是脚本文件夹名，
    /// 且引用的 ServerSystem 模块与类必须真实存在。
    ///
    /// 官方文档：clsPath「路径从脚本的第一层开始算起」。
    /// 之前的实现写成 `<ns>.<ns>Script...`，首段多了 `<ns>` 这一层，
    /// 且 `<ns>ServerSystem.py` 根本没生成，项目一加载就 import 失败。
    #[test]
    fn scaffold_register_system_path_resolves() {
        let root = temp_root("path");
        let target =
            scaffold_project(&root, "Demo", "演示", "thx", ProjectTemplate::Blank).unwrap();

        let behavior = target.join("behavior_pack");
        let script_dir = behavior.join("thxScript");
        assert!(script_dir.is_dir(), "脚本目录必须是 <ns>Script");

        let manifest = fs::read_to_string(behavior.join("manifest.json")).unwrap();
        assert!(manifest.contains("\"uuid\""));

        // modMain.py 里的 clsPath
        let mod_main = fs::read_to_string(script_dir.join("modMain.py")).unwrap();
        assert!(
            mod_main.contains("\"thxScript.thxServerSystem.thxServerSystem\""),
            "clsPath 首段应为脚本文件夹 thxScript，实际内容：\n{}",
            mod_main
        );
        assert!(
            !mod_main.contains("\"thx.thxScript"),
            "clsPath 不应以 namespace 开头（多了一层）"
        );

        // 引用的模块文件与类必须存在
        let system_file = script_dir.join("thxServerSystem.py");
        assert!(system_file.is_file(), "必须生成 thxServerSystem.py");
        let system_src = fs::read_to_string(&system_file).unwrap();
        assert!(
            system_src.contains("class thxServerSystem(ServerSystem)"),
            "服务端系统类名与会话路径必须一致"
        );
        assert!(system_src.contains("GetServerSystemCls()"));

        // 入口与包标记
        assert!(script_dir.join("__init__.py").is_file());
        assert!(target.join("resource_pack").join("manifest.json").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    /// 模板参数必须真正产出对应内容，而不是只存在枚举里
    #[test]
    fn scaffold_templates_emit_expected_files() {
        let root = temp_root("tpl");

        let blank = scaffold_project(&root, "Blank", "空白", "thb", ProjectTemplate::Blank).unwrap();
        assert!(!blank.join("behavior_pack").join("netease_items_beh").is_dir());
        assert!(!blank.join("behavior_pack").join("netease_blocks").is_dir());

        let item = scaffold_project(&root, "Item", "物品", "thi", ProjectTemplate::Item).unwrap();
        assert!(item
            .join("behavior_pack")
            .join("netease_items_beh")
            .join("thi_example_item.json")
            .is_file());

        let block = scaffold_project(&root, "Block", "方块", "thk", ProjectTemplate::Block).unwrap();
        assert!(block
            .join("behavior_pack")
            .join("netease_blocks")
            .join("thk_example_block.json")
            .is_file());

        let _ = fs::remove_dir_all(&root);
    }

    /// 命名空间校验：不能数字开头，且前后端口径必须一致
    #[test]
    fn namespace_rejects_leading_digit() {
        assert!(validate_namespace("thcrab").is_ok());
        assert!(validate_namespace("th_crab1").is_ok());
        assert!(validate_namespace("1abc").is_err());
        assert!(validate_namespace("_ok").is_ok());
        assert!(validate_namespace("Bad").is_err());
        assert!(validate_namespace("has space").is_err());
    }
}
