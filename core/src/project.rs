//! 项目注册表与项目识别。
//! 软件状态不写进用户项目目录，避免污染代码仓库。

use crate::config;
use crate::error::{AppError, AppResult};
use crate::game::days_to_ymd;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// 项目注册表里记录的包引用。
///
/// 只保留 `kind` 与 `uuid`：`kind` 由 manifest 的 `modules[0].type` 判定，
/// `uuid` 是 `header.uuid`。目录名不入库——注入时按 uuid 反查目录，
/// 目录改名不会让注册表失配。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackRef {
    pub kind: String,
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

/// 从 manifest.json 读取包信息：uuid 与包类型。
///
/// 类型判定**只看 `modules[0].type`**：
/// - `data` / `script` → 行为包
/// - `resources` / `resource` → 资源包
/// - 其它 → 不是可注入的包，返回 None
fn read_manifest(path: &Path) -> Option<(String, String)> {
    let text = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let uuid = value.get("header")?.get("uuid")?.as_str()?.to_string();

    let module_type = value
        .get("modules")?
        .as_array()?
        .first()?
        .get("type")?
        .as_str()?
        .to_ascii_lowercase();

    let kind = match module_type.as_str() {
        "data" | "script" | "javascript" => "behavior",
        "resources" | "resource" => "resource",
        _ => return None,
    };

    Some((kind.to_string(), uuid))
}

/// 扫描项目目录，识别行为包与资源包。
///
/// **结构约定**：项目目录下必须直接包含行为包与资源包各一个，形如
///
/// ```text
/// <选择的目录>/
///   <行为包>/
///     manifest.json
///   <资源包>/
///     manifest.json
/// ```
///
/// 三条硬性要求，缺一条即导入失败：
/// 1. 包目录必须是**选择目录的一级子目录**，不递归向下找；
/// 2. 必须识别到**恰好一个行为包**（`modules[0].type` 为 `data` / `script` / `javascript`）；
/// 3. 必须识别到**恰好一个资源包**（`modules[0].type` 为 `resources` / `resource`）。
///
/// 返回顺序固定为资源包在前、行为包在后。
pub fn discover_packs(root: &Path) -> AppResult<Vec<PackRef>> {
    let entries = fs::read_dir(root)?;

    let mut behavior: Vec<PackRef> = Vec::new();
    let mut resource: Vec<PackRef> = Vec::new();
    // 记录一级子目录里带 manifest 但类型不认识的情况，便于给出可排查的报错
    let mut unknown: Vec<String> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let manifest = path.join("manifest.json");
        if !manifest.is_file() {
            continue;
        }

        let dir_name = entry.file_name().to_string_lossy().to_string();
        let Some((kind, uuid)) = read_manifest(&manifest) else {
            unknown.push(dir_name);
            continue;
        };

        let pack = PackRef { kind, uuid };
        if pack.kind == "behavior" {
            behavior.push(pack);
        } else {
            resource.push(pack);
        }
    }

    if behavior.len() > 1 {
        return Err(AppError::invalid(format!(
            "项目目录下找到 {} 个行为包，只允许一个：{}",
            behavior.len(),
            behavior
                .iter()
                .map(|p| p.uuid.as_str())
                .collect::<Vec<_>>()
                .join("、")
        )));
    }
    if resource.len() > 1 {
        return Err(AppError::invalid(format!(
            "项目目录下找到 {} 个资源包，只允许一个：{}",
            resource.len(),
            resource
                .iter()
                .map(|p| p.uuid.as_str())
                .collect::<Vec<_>>()
                .join("、")
        )));
    }

    // 未知类型优先报：它通常意味着用户选错了目录，比「缺包」更贴近根因
    if !unknown.is_empty() {
        return Err(AppError::invalid(format!(
            "以下目录的 manifest.json 无法判定包类型：{}",
            unknown.join("、")
        )));
    }

    if behavior.is_empty() {
        return Err(AppError::invalid(match resource.is_empty() {
            true => "该目录不符合项目结构：需要直接包含行为包与资源包各一个（各自含 manifest.json）"
                .to_string(),
            false => "该目录下没有找到行为包（manifest.json 的 modules[0].type 需为 data 或 script）"
                .to_string(),
        }));
    }
    if resource.is_empty() {
        return Err(AppError::invalid(
            "该目录下没有找到资源包（manifest.json 的 modules[0].type 需为 resources）",
        ));
    }

    // 资源包在前、行为包在后
    Ok(vec![resource.remove(0), behavior.remove(0)])
}

/// 扫描一个已有项目目录，生成项目记录。
///
/// `namespace` 与 `display_name` 由导入弹窗传入，空值表示沿用推导值：
/// 命名空间留空即未设，作品名留空则用目录名。
pub fn inspect_project_dir(
    dir: &Path,
    namespace: &str,
    display_name: &str,
) -> AppResult<Project> {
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

    // discover_packs 已保证行为包与资源包各恰好一个，缺任何一项都会在此之前报错
    let packs = discover_packs(dir)?;

    let display_name = if display_name.trim().is_empty() {
        folder_name.clone()
    } else {
        display_name.trim().to_string()
    };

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
        display_name,
        folder_name,
        namespace: namespace.to_string(),
        path: dir.to_string_lossy().to_string(),
        kind: "mod".to_string(),
        // 导入没有模板概念，留空；只有 project.create 按用户选择填值
        template: String::new(),
        pinned: false,
        updated_at,
        packs,
        game_id: None,
        last_world_id: None,
    })
}

/// 导入前的预检结果：给弹窗填默认值用，不落盘。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProbe {
    /// 用户选中的目录绝对路径
    pub path: String,
    /// 推导出的项目名称（磁盘目录名）
    pub folder_name: String,
    /// 推导出的作品名称（行为包 manifest 的 header.name，取不到时退回目录名）
    pub display_name: String,
    /// 命名空间候选（行为包脚本目录名去掉 Script 后缀，取不到时为空白）
    pub namespace: String,
    /// 识别到的包
    pub packs: Vec<PackRef>,
}

/// 删除项目的整个磁盘目录。
///
/// 与 `project.remove`（只解除登记、不动磁盘）语义完全分开：
/// 这里会把项目目录连同其中的行为包、资源包、脚本全部删掉。
///
/// **四道校验，缺一不可**，避免误删用户其它数据：
/// 1. 路径必须存在且是目录；
/// 2. 必须是绝对路径，且不能是盘符根 / 用户目录 / 桌面这类「明显不是项目」的位置；
/// 3. 该目录必须仍符合项目结构（行为包 + 资源包各一个）——目录被换掉就不再删；
/// 4. 只有上述全部通过才递归删除。
pub fn delete_project_dir(dir: &Path) -> AppResult<()> {
    let canonical = fs::canonicalize(dir)
        .map_err(|_| AppError::not_found(format!("项目目录不存在：{}", dir.display())))?;

    if !canonical.is_dir() {
        return Err(AppError::invalid(format!(
            "目标不是目录：{}",
            canonical.display()
        )));
    }

    // 不能是盘符根（C:\）或只剩一两层的浅目录
    if canonical.parent().is_none() || canonical.components().count() < 3 {
        return Err(AppError::invalid(format!(
            "拒绝删除路径过浅的目录：{}",
            canonical.display()
        )));
    }

    // 不能是用户目录、桌面、文档这类常见根位置
    if let Some(home) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        let guards = [
            home.clone(),
            home.join("Desktop"),
            home.join("Documents"),
            home.join("Downloads"),
        ];
        for guard in guards {
            if let Ok(resolved) = fs::canonicalize(&guard) {
                if resolved == canonical {
                    return Err(AppError::invalid(format!(
                        "拒绝删除系统目录：{}",
                        canonical.display()
                    )));
                }
            }
        }
    }

    // 目录必须仍符合项目结构，否则不认为是项目目录
    discover_packs(&canonical)?;

    fs::remove_dir_all(&canonical)?;
    Ok(())
}

/// 预检一个待导入目录：校验它符合项目结构，并推导弹窗的默认值。
///
/// 结构校验由 `discover_packs` 完成：必须识别到**恰好各一个**行为包与资源包，
/// 否则直接报错。这里不再重复判断，避免两处口径分叉。
pub fn probe_import_dir(dir: &Path) -> AppResult<ImportProbe> {
    if !dir.is_dir() {
        return Err(AppError::not_found(format!(
            "目录不存在：{}",
            dir.display()
        )));
    }

    let folder_name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| AppError::invalid("目录名无效"))?;

    let packs = discover_packs(dir)?;

    // 作品名与命名空间取自行为包的 manifest
    let behavior_uuid = packs
        .iter()
        .find(|p| p.kind == "behavior")
        .map(|p| p.uuid.clone());
    let mut display_name = folder_name.clone();
    let mut namespace = String::new();

    if let Some(uuid) = behavior_uuid {
        if let Some(manifest_path) = find_manifest_by_uuid(dir, &uuid) {
            if let Some((name, ns)) = read_import_hints(&manifest_path) {
                if !name.is_empty() {
                    display_name = name;
                }
                namespace = ns;
            }
        }
    }

    Ok(ImportProbe {
        path: dir.to_string_lossy().to_string(),
        folder_name,
        display_name,
        namespace,
        packs,
    })
}

/// 读 manifest 里对导入弹窗有用的两个值：header.name 与脚本目录推导的命名空间
fn read_import_hints(manifest: &Path) -> Option<(String, String)> {
    let text = fs::read_to_string(manifest).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;

    let name = value
        .get("header")?
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    // 命名空间来自包根下的 <ns>Script 目录名
    let pack_root = manifest.parent()?;
    let mut namespace = String::new();
    if let Ok(entries) = fs::read_dir(pack_root) {
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            let dir_name = entry.file_name().to_string_lossy().to_string();
            if let Some(stem) = dir_name.strip_suffix("Script") {
                if !stem.is_empty() && validate_namespace(stem).is_ok() {
                    namespace = stem.to_string();
                    break;
                }
            }
        }
    }

    Some((name, namespace))
}

/// 在目录里找某个 uuid 对应的 manifest 路径
fn find_manifest_by_uuid(root: &Path, uuid: &str) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0;

    while let Some(dir) = stack.pop() {
        visited += 1;
        if visited > 4000 {
            break;
        }

        let manifest = dir.join("manifest.json");
        if manifest.is_file() {
            if let Ok(text) = fs::read_to_string(&manifest) {
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
                    let header_uuid = value
                        .get("header")
                        .and_then(|h| h.get("uuid"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    if header_uuid.eq_ignore_ascii_case(uuid) {
                        return Some(manifest);
                    }
                }
            }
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
            if matches!(
                name.as_str(),
                "node_modules" | ".git" | "target" | "build" | "dist" | ".idea" | ".vscode"
            ) {
                continue;
            }
            stack.push(path);
        }
    }

    None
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

    /// 写一个只有 manifest.json 的最小包目录
    fn write_pack(dir: &Path, uuid: &str, module_type: &str) {
        let _ = fs::create_dir_all(dir);
        let manifest = serde_json::json!({
            "format_version": 1,
            "header": { "name": "p", "uuid": uuid, "version": [1, 0, 0] },
            "modules": [ { "type": module_type, "uuid": "m", "version": [1, 0, 0] } ]
        });
        fs::write(
            dir.join("manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
    }

    /// packs 只记录 kind 与 uuid，kind 由 modules[0].type 判定
    #[test]
    fn discover_packs_records_kind_and_uuid_only() {
        let root = temp_root("packs");
        write_pack(&root.join("behavior_pack"), "b-uuid", "data");
        write_pack(&root.join("resource_pack"), "r-uuid", "resources");

        let packs = discover_packs(&root).unwrap();
        assert_eq!(packs.len(), 2);

        let behavior = packs.iter().find(|p| p.kind == "behavior").unwrap();
        assert_eq!(behavior.uuid, "b-uuid");

        let resource = packs.iter().find(|p| p.kind == "resource").unwrap();
        assert_eq!(resource.uuid, "r-uuid");

        // 序列化后不得出现 name 字段
        let text = serde_json::to_string(&packs).unwrap();
        assert!(!text.contains("\"name\""), "packs 不应含 name 字段：{}", text);

        let _ = fs::remove_dir_all(&root);
    }

    /// script 模块也算行为包；resource 单数写法同样识别
    #[test]
    fn discover_packs_accepts_script_and_resource_alias() {
        let root = temp_root("alias");
        write_pack(&root.join("bp"), "b-uuid", "script");
        write_pack(&root.join("rp"), "r-uuid", "resource");

        let packs = discover_packs(&root).unwrap();
        assert_eq!(packs.iter().filter(|p| p.kind == "behavior").count(), 1);
        assert_eq!(packs.iter().filter(|p| p.kind == "resource").count(), 1);

        let _ = fs::remove_dir_all(&root);
    }

    /// 同类包多于一个必须直接失败，不能静默挑一个
    #[test]
    fn discover_packs_rejects_duplicate_kind() {
        let root = temp_root("dup");
        write_pack(&root.join("bp1"), "b1", "data");
        write_pack(&root.join("bp2"), "b2", "script");
        write_pack(&root.join("rp"), "r1", "resources");

        let err = discover_packs(&root).unwrap_err();
        assert!(
            err.message.contains("2 个行为包"),
            "错误信息应说明同类包数量，实际：{}",
            err.message
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// 两个资源包同样算冲突
    #[test]
    fn discover_packs_rejects_duplicate_resource() {
        let root = temp_root("dup_res");
        write_pack(&root.join("bp"), "b1", "data");
        write_pack(&root.join("rp1"), "r1", "resources");
        write_pack(&root.join("rp2"), "r2", "resources");

        let err = discover_packs(&root).unwrap_err();
        assert!(err.message.contains("2 个资源包"), "实际：{}", err.message);

        let _ = fs::remove_dir_all(&root);
    }

    /// 缺资源包 → 失败并指出缺的是资源包
    #[test]
    fn discover_packs_requires_resource_pack() {
        let root = temp_root("only_bp");
        write_pack(&root.join("behavior_pack"), "b-uuid", "data");

        let err = discover_packs(&root).unwrap_err();
        assert!(
            err.message.contains("没有找到资源包"),
            "实际：{}",
            err.message
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// 缺行为包 → 失败并指出缺的是行为包
    #[test]
    fn discover_packs_requires_behavior_pack() {
        let root = temp_root("only_rp");
        write_pack(&root.join("resource_pack"), "r-uuid", "resources");

        let err = discover_packs(&root).unwrap_err();
        assert!(
            err.message.contains("没有找到行为包"),
            "实际：{}",
            err.message
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// 两个包都没有 → 报结构不符
    #[test]
    fn discover_packs_rejects_dir_without_any_pack() {
        let root = temp_root("no_pack");
        let _ = fs::create_dir_all(root.join("empty"));

        let err = discover_packs(&root.join("empty")).unwrap_err();
        assert!(
            err.message.contains("不符合项目结构"),
            "实际：{}",
            err.message
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// modules[0].type 不认识时该目录不算包，最终因缺包失败
    #[test]
    fn discover_packs_rejects_unknown_module_type() {
        let root = temp_root("unknown");
        write_pack(&root.join("behavior_pack"), "b-uuid", "data");
        write_pack(&root.join("weird"), "w-uuid", "whatever");

        let err = discover_packs(&root).unwrap_err();
        assert!(
            err.message.contains("无法判定包类型"),
            "实际：{}",
            err.message
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// **只认一级子目录**：嵌套更深的包目录不算，必须直接放在选择目录下
    #[test]
    fn discover_packs_does_not_recurse() {
        let root = temp_root("nested");
        // 正确结构
        write_pack(&root.join("behavior_pack"), "b-uuid", "data");
        write_pack(&root.join("resource_pack"), "r-uuid", "resources");
        // 深层再放一对，不应被识别
        write_pack(&root.join("sub").join("behavior_pack"), "b2", "data");
        write_pack(&root.join("sub").join("resource_pack"), "r2", "resources");

        let packs = discover_packs(&root).unwrap();
        assert_eq!(packs.len(), 2, "只应识别一级子目录里的两个包");
        assert_eq!(packs[0].kind, "resource");
        assert_eq!(packs[1].kind, "behavior");

        let _ = fs::remove_dir_all(&root);
    }

    /// 预检成功：作品名取自行为包 header.name，项目名取自目录名
    #[test]
    fn probe_derives_display_and_folder_name() {
        let root = temp_root("probe_ok");
        let project_dir = root.join("opp");
        let _ = fs::create_dir_all(&project_dir);
        write_pack(&project_dir.join("behavior_pack"), "b-uuid", "data");
        write_pack(&project_dir.join("resource_pack"), "r-uuid", "resources");

        // 给行为包 manifest 补一个具体 name
        let manifest = project_dir.join("behavior_pack").join("manifest.json");
        let mut value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&manifest).unwrap()).unwrap();
        value["header"]["name"] = serde_json::json!("暮色森林");
        fs::write(&manifest, serde_json::to_string(&value).unwrap()).unwrap();

        let probe = probe_import_dir(&project_dir).unwrap();
        assert_eq!(probe.display_name, "暮色森林", "作品名应取自行为包 header.name");
        assert_eq!(probe.folder_name, "opp", "项目名应取自磁盘目录名");
        assert_eq!(probe.packs.len(), 2);

        let _ = fs::remove_dir_all(&root);
    }

    /// 预检：目录里没有包时直接失败，不能返回空壳
    #[test]
    fn probe_rejects_dir_without_packs() {
        let root = temp_root("probe_empty");
        let _ = fs::create_dir_all(root.join("empty"));

        let err = probe_import_dir(&root.join("empty")).unwrap_err();
        assert!(
            err.message.contains("不符合项目结构"),
            "实际：{}",
            err.message
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// 预检：只有行为包、缺资源包时失败
    #[test]
    fn probe_requires_both_packs() {
        let root = temp_root("probe_only_bp");
        let project_dir = root.join("OnlyBp");
        let _ = fs::create_dir_all(&project_dir);
        write_pack(&project_dir.join("behavior_pack"), "b-uuid", "data");

        let err = probe_import_dir(&project_dir).unwrap_err();
        assert!(
            err.message.contains("没有找到资源包"),
            "实际：{}",
            err.message
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// 预检：不存在的目录报 NotFound
    #[test]
    fn probe_rejects_missing_dir() {
        let err = probe_import_dir(Path::new("C:\\__mcdev_no_such_dir__")).unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::NotFound);
    }

    /// 导入时 display_name 传空则退回目录名
    #[test]
    fn inspect_falls_back_to_folder_name() {
        let root = temp_root("inspect_name");
        let project_dir = root.join("MyMod");
        let _ = fs::create_dir_all(&project_dir);
        write_pack(&project_dir.join("behavior_pack"), "b-uuid", "data");
        write_pack(&project_dir.join("resource_pack"), "r-uuid", "resources");

        let record = inspect_project_dir(&project_dir, "", "").unwrap();
        assert_eq!(record.display_name, "MyMod");

        let record2 = inspect_project_dir(&project_dir, "thx", "自定义名").unwrap();
        assert_eq!(record2.display_name, "自定义名");
        assert_eq!(record2.namespace, "thx");

        let _ = fs::remove_dir_all(&root);
    }

    /// **脚手架生成的项目必须能通过导入预检**，否则自己建的项目导不回来
    #[test]
    fn scaffold_output_passes_import_probe() {
        let root = temp_root("scaffold_probe");
        let target =
            scaffold_project(&root, "SelfCheck", "自检", "thsc", ProjectTemplate::Blank).unwrap();

        let probe = probe_import_dir(&target).unwrap();
        assert_eq!(probe.folder_name, "SelfCheck");
        assert_eq!(probe.packs.len(), 2, "脚手架必须产出行为包与资源包各一个");
        assert!(probe.packs.iter().any(|p| p.kind == "behavior"));
        assert!(probe.packs.iter().any(|p| p.kind == "resource"));
        assert_eq!(probe.namespace, "thsc", "命名空间应从 <ns>Script 目录推导出来");

        let _ = fs::remove_dir_all(&root);
    }

    /// 删除项目：整个目录连同内容一并消失
    #[test]
    fn delete_project_dir_removes_tree() {
        let root = temp_root("delete_ok");
        let target =
            scaffold_project(&root, "ToDelete", "待删", "thdel", ProjectTemplate::Blank).unwrap();
        assert!(target.is_dir());

        delete_project_dir(&target).unwrap();

        assert!(!target.exists(), "删除后目录不应存在");
        assert!(root.is_dir(), "只应删项目目录，不应波及父目录");

        let _ = fs::remove_dir_all(&root);
    }

    /// 删除项目：目录结构不符合项目时拒绝删除
    #[test]
    fn delete_project_dir_refuses_non_project() {
        let root = temp_root("delete_bad");
        let bogus = root.join("NotAProject");
        let _ = fs::create_dir_all(&bogus);
        fs::write(bogus.join("random.txt"), "x").unwrap();

        let err = delete_project_dir(&bogus).unwrap_err();
        assert!(
            err.message.contains("不符合项目结构") || err.message.contains("没有找到"),
            "实际：{}",
            err.message
        );
        assert!(bogus.is_dir(), "拒绝删除时目录必须保留");

        let _ = fs::remove_dir_all(&root);
    }

    /// 删除项目：结构被破坏后拒绝删除，避免删掉不认识的东西
    #[test]
    fn delete_project_dir_refuses_when_structure_broken() {
        let root = temp_root("delete_broken");
        let target =
            scaffold_project(&root, "HalfGone", "半残", "thhalf", ProjectTemplate::Blank).unwrap();

        // 破坏结构：删掉资源包 manifest
        fs::remove_file(target.join("resource_pack").join("manifest.json")).unwrap();

        let err = delete_project_dir(&target).unwrap_err();
        assert!(err.message.contains("没有找到资源包"), "实际：{}", err.message);
        assert!(target.is_dir(), "拒绝删除时目录必须保留");

        let _ = fs::remove_dir_all(&root);
    }

    /// 删除项目：不存在的路径报 NotFound
    #[test]
    fn delete_project_dir_missing_path() {
        let err = delete_project_dir(Path::new("C:\\__mcdev_no_such_project__")).unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::NotFound);
    }
}
