//! 项目注册表与项目识别。
//! 软件状态不写进用户项目目录，避免污染代码仓库。

use crate::data::config;
use crate::error::{AppError, AppResult};
use crate::domain::game::days_to_ymd;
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
        .unwrap_or_else(|_| crate::domain::game::now_iso8601());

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
    /// 推导出的作品名称（取导入目录名，详见 `probe_import_dir` 的注释）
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

/// 批量导入候选枚举：扫 `root` 下的**一级子目录**，返回所有符合项目结构的候选。
///
/// 用途：导入项目弹窗里勾选「导入 <上级目录> 中全部的包」后，前端要先把候选列出来
/// 让用户确认，再逐项走 `project.import`。
///
/// 三条语义（与 `game::scan_root` 保持同一口径）：
/// 1. **只扫一级子目录**，不递归、也不把 `root` 自身算进去——调用方选中的是「上级
///    目录」，它本身通常不是项目；
/// 2. **单个目录不符合结构就跳过，不整体报错**：上级目录里混着 README、旧备份、
///    单个包是很常见的，一个坏目录不该让整批导入失败；
/// 3. 结果为空返回空列表而不是错误——「没找到候选」是正常的业务结果，由前端提示。
///
/// 预检口径完全复用 `probe_import_dir`（它内部又复用 `discover_packs`），
/// 不在这里另写一套结构判断，避免「批量候选能过、单项导入失败」这种分叉。
pub fn scan_project_dirs(root: &Path) -> AppResult<Vec<ImportProbe>> {
    if !root.is_dir() {
        return Err(AppError::not_found(format!(
            "目录不存在：{}",
            root.display()
        )));
    }

    let mut candidates = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        // 跳过非目录（散落的 manifest.json、说明文件等）
        if !entry.file_type()?.is_dir() {
            continue;
        }

        match probe_import_dir(&entry.path()) {
            Ok(probe) => candidates.push(probe),
            Err(_) => continue,
        }
    }

    // 按项目名排序：候选列表要给人看，顺序不能依赖文件系统的枚举顺序
    candidates.sort_by(|a, b| a.folder_name.cmp(&b.folder_name));
    Ok(candidates)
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

    // 作品名**始终取导入目录名**，不再用行为包 manifest 的 header.name 覆盖。
    //
    // 为什么：作品名是用户在「项目列表」里看到、用来认领项目的名字，而他导入时
    // 唯一可见、唯一亲手选过的标识就是那个目录名。manifest 的 header.name 属于
    // 包内容——用户导入前看不到，也常常是模板生成的占位名（「我的模组」之类），
    // 拿它覆盖只会让列表里出现一堆认不出是谁的项目。这项改动的触发点就是用户
    // 反馈「导入项目推导出来的作品名称不对，应该是导入的目录名」。
    //
    // 注意这只改**推导（probe）**层：导入接口仍接受调用方显式传入 displayName，
    // 传了就用传入值（用户可以在弹窗里改名），传空则回退目录名。
    // 命名空间仍从行为包 manifest 推导——它不是用户可见的名字，没有这个问题。
    let display_name = folder_name.clone();

    let behavior_uuid = packs
        .iter()
        .find(|p| p.kind == "behavior")
        .map(|p| p.uuid.clone());
    let mut namespace = String::new();

    if let Some(uuid) = behavior_uuid {
        if let Some(manifest_path) = find_manifest_by_uuid(dir, &uuid) {
            if let Some(ns) = read_import_namespace(&manifest_path) {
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

/// 从行为包 manifest 推导导入时用的命名空间。
///
/// 命名空间来自包根下的 `<ns>Script` 目录名（模板系统的固定约定）。
/// 这里**不再读 header.name**：作品名已改为取导入目录名（见 `probe_import_dir`），
/// 留着它只会让下一个改这段代码的人以为 manifest 名还在起作用。
fn read_import_namespace(manifest: &Path) -> Option<String> {
    // 先确认 manifest 可解析：文件存在但内容坏掉时不该给出任何推导结果，
    // 否则调用方会把「读不出来」当成「命名空间为空」而静默接受
    let text = fs::read_to_string(manifest).ok()?;
    serde_json::from_str::<serde_json::Value>(&text).ok()?;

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

    Some(namespace)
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



#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mcdev_scaffold_{}", tag));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::create_dir_all(&dir);
        dir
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

    /// 预检成功：作品名与项目名都取自导入目录名。
    ///
    /// 回归点（用户反馈）：早先作品名会被行为包 manifest 的 header.name 覆盖，
    /// 导致列表里显示的是包内容里的名字（常是模板占位名），而用户导入时只看得到
    /// 目录名。现在两者必须一致。
    #[test]
    fn probe_derives_display_and_folder_name() {
        let root = temp_root("probe_ok");
        let project_dir = root.join("opp");
        let _ = fs::create_dir_all(&project_dir);
        write_pack(&project_dir.join("behavior_pack"), "b-uuid", "data");
        write_pack(&project_dir.join("resource_pack"), "r-uuid", "resources");

        // 故意给行为包 manifest 补一个不同的 name：它**不该**再影响作品名
        let manifest = project_dir.join("behavior_pack").join("manifest.json");
        let mut value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&manifest).unwrap()).unwrap();
        value["header"]["name"] = serde_json::json!("暮色森林");
        fs::write(&manifest, serde_json::to_string(&value).unwrap()).unwrap();

        let probe = probe_import_dir(&project_dir).unwrap();
        assert_eq!(
            probe.display_name, "opp",
            "作品名应取导入目录名，不能被 manifest 的 header.name 覆盖"
        );
        assert_eq!(probe.display_name, probe.folder_name, "两者必须一致");
        assert_eq!(probe.folder_name, "opp", "项目名应取自磁盘目录名");
        assert_eq!(probe.packs.len(), 2);

        let _ = fs::remove_dir_all(&root);
    }

    /// 命名空间推导不受本次改动影响：仍取自行为包的 `<ns>Script` 目录名
    #[test]
    fn probe_still_derives_namespace_from_script_dir() {
        let root = temp_root("probe_ns");
        let project_dir = root.join("NsProject");
        let _ = fs::create_dir_all(&project_dir);
        write_pack(&project_dir.join("behavior_pack"), "b-uuid", "data");
        write_pack(&project_dir.join("resource_pack"), "r-uuid", "resources");
        // 语音包根下的 <ns>Script 目录是命名空间的唯一来源
        let _ = fs::create_dir_all(project_dir.join("behavior_pack").join("thcrabScript"));

        let probe = probe_import_dir(&project_dir).unwrap();
        assert_eq!(probe.namespace, "thcrab", "命名空间推导应保持不变");
        assert_eq!(probe.display_name, "NsProject", "作品名仍取目录名");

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

    /* ── 批量导入候选枚举（project.scanDirs） ── */

    /// 造一个结构完整的项目目录（行为包 + 资源包各一个）
    fn make_project(dir: &Path, tag: &str, manifest_name: &str) {
        let _ = fs::create_dir_all(dir);
        write_pack(
            &dir.join(format!("{}_bp", tag)),
            &format!("{}-b-uuid", tag),
            "data",
        );
        write_pack(
            &dir.join(format!("{}_rp", tag)),
            &format!("{}-r-uuid", tag),
            "resources",
        );

        // 给行为包补一个**与目录名不同**的 manifest 名：用它证明作品名不再取自
        // manifest，而是取目录名（若哪天又改回去，下面的断言会立刻失败）
        let manifest = dir.join(format!("{}_bp", tag)).join("manifest.json");
        if let Ok(text) = fs::read_to_string(&manifest) {
            if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&text) {
                value["header"]["name"] = serde_json::json!(manifest_name);
                let _ = fs::write(&manifest, serde_json::to_string(&value).unwrap());
            }
        }
    }

    /// 两个合法子目录 → 两个候选，字段与单项目预检一致
    #[test]
    fn scan_dirs_returns_all_valid_children() {
        let root = temp_root("scan_valid");
        // manifest 名故意与目录名不同，确认候选的作品名取目录名
        make_project(&root.join("Alpha"), "a", "阿尔法");
        make_project(&root.join("Beta"), "b", "贝塔");

        let candidates = scan_project_dirs(&root).unwrap();
        assert_eq!(candidates.len(), 2, "两个合法子目录都应成为候选");

        // 按 folderName 排序，顺序稳定
        assert_eq!(candidates[0].folder_name, "Alpha");
        assert_eq!(candidates[1].folder_name, "Beta");
        assert_eq!(
            candidates[0].display_name, "Alpha",
            "候选的作品名应取子目录名"
        );
        assert_eq!(
            candidates[1].display_name, "Beta",
            "候选的作品名应取子目录名"
        );
        // 批量导入透传的就是 displayName，所以这里等于锁住了「导入后作品名=目录名」
        assert_eq!(candidates[0].display_name, candidates[0].folder_name);
        assert_eq!(candidates[1].display_name, candidates[1].folder_name);
        assert_eq!(candidates[0].packs.len(), 2);
        // path 是子目录的绝对路径，不是 root
        assert!(candidates[0].path.ends_with("Alpha"));

        let _ = fs::remove_dir_all(&root);
    }

    /// 混入不含 manifest 的目录 → 跳过，不影响合法项
    #[test]
    fn scan_dirs_skips_dir_without_manifest() {
        let root = temp_root("scan_no_manifest");
        make_project(&root.join("Good"), "g", "好的");
        let _ = fs::create_dir_all(root.join("JustDocs"));
        fs::write(root.join("JustDocs").join("readme.txt"), "x").unwrap();

        let candidates = scan_project_dirs(&root).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].folder_name, "Good");

        let _ = fs::remove_dir_all(&root);
    }

    /// 混入结构不符（只有一个包）的目录 → 跳过，不影响合法项
    #[test]
    fn scan_dirs_skips_dir_with_single_pack() {
        let root = temp_root("scan_single_pack");
        make_project(&root.join("Good"), "g", "好的");
        // 只有行为包，缺资源包
        write_pack(
            &root.join("HalfBaked").join("behavior_pack"),
            "h-uuid",
            "data",
        );

        let candidates = scan_project_dirs(&root).unwrap();
        assert_eq!(candidates.len(), 1, "单包目录不能成为候选");
        assert_eq!(candidates[0].folder_name, "Good");

        let _ = fs::remove_dir_all(&root);
    }

    /// 根目录下的散落文件被忽略（只枚举子目录）
    #[test]
    fn scan_dirs_ignores_files_at_root() {
        let root = temp_root("scan_files");
        make_project(&root.join("Only"), "o", "唯一");
        fs::write(root.join("manifest.json"), "{}").unwrap();

        let candidates = scan_project_dirs(&root).unwrap();
        assert_eq!(candidates.len(), 1);

        let _ = fs::remove_dir_all(&root);
    }

    /// 根目录自身符合项目结构时也**不**把它算进候选（只扫子目录）
    #[test]
    fn scan_dirs_does_not_include_root_itself() {
        let root = temp_root("scan_root_self");
        // root 自身就是一个合法项目
        write_pack(&root.join("behavior_pack"), "b-uuid", "data");
        write_pack(&root.join("resource_pack"), "r-uuid", "resources");

        let candidates = scan_project_dirs(&root).unwrap();
        assert!(
            candidates.is_empty(),
            "root 自身不是「上级目录中的包」，实际：{:?}",
            candidates
                .iter()
                .map(|c| &c.folder_name)
                .collect::<Vec<_>>()
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// 没有候选时返回空列表而不是错误
    #[test]
    fn scan_dirs_returns_empty_for_no_candidates() {
        let root = temp_root("scan_empty");
        let _ = fs::create_dir_all(root.join("NotAProject"));

        let candidates = scan_project_dirs(&root).unwrap();
        assert!(candidates.is_empty());
        assert_eq!(candidates.len(), 0);

        let _ = fs::remove_dir_all(&root);
    }

    /// 根目录不存在 → NotFound
    #[test]
    fn scan_dirs_rejects_missing_root() {
        let err = scan_project_dirs(Path::new("C:\\__mcdev_no_such_scan_dir__")).unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::NotFound);
        assert!(err.message.contains("目录不存在"), "实际：{}", err.message);
    }

    /// 根目录是文件 → NotFound（is_dir 校验失败）
    #[test]
    fn scan_dirs_rejects_file_as_root() {
        let root = temp_root("scan_file_root");
        let file = root.join("not_a_dir.txt");
        fs::write(&file, "x").unwrap();

        let err = scan_project_dirs(&file).unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::NotFound);

        let _ = fs::remove_dir_all(&root);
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

    /// 造一个结构完整的项目目录（行为包 + 资源包各一个）。
    ///
    /// 原先这里调 `scaffold_project` 生成目录；脚手架已整体迁到模板系统
    /// （`template.rs` 的 `instantiate_template`），而删除相关测试要的只是
    /// 「一个符合项目结构的目录」，直接造比依赖模板系统更贴合测试意图。
    fn build_project_dir(root: &Path, name: &str) -> PathBuf {
        let target = root.join(name);
        write_pack(&target.join("behavior_pack"), "b-uuid", "data");
        write_pack(&target.join("resource_pack"), "r-uuid", "resources");
        target
    }

    /// 删除项目：整个目录连同内容一并消失
    #[test]
    fn delete_project_dir_removes_tree() {
        let root = temp_root("delete_ok");
        let target = build_project_dir(&root, "ToDelete");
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
        let target = build_project_dir(&root, "HalfGone");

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
