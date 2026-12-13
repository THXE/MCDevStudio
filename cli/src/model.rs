//! 实体解析：把用户写的「项目/游戏/世界标识」定位到具体记录。
//!
//! 模型本身直接复用内核的 `domain` 结构体，**不在 CLI 里再抄一份字段**——
//! 抄一份就等于把「注册表长什么样」变成两处维护，字段一改就漂移。

use crate::core_api;
use crate::error::{CliError, CliResult};
use serde::Deserialize;
use serde_json::Value;

pub use mcdev_core::data::config::Config;
pub use mcdev_core::domain::game::GameVersion as Game;
pub use mcdev_core::domain::project::Project;
pub use mcdev_core::domain::world::World;

/// 注册表里的世界 + 「存档是否已生成」
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredWorld {
    #[serde(flatten)]
    pub world: World,
    #[serde(default)]
    pub exists: bool,
}

/* ────────────────────────── 读取 ────────────────────────── */

pub fn projects() -> CliResult<Vec<Project>> {
    let value = core_api::call("project.list", Value::Null)?;
    Ok(serde_json::from_value(value)?)
}

pub fn games() -> CliResult<Vec<Game>> {
    let value = core_api::call("game.list", Value::Null)?;
    Ok(serde_json::from_value(value)?)
}

pub fn registered_worlds() -> CliResult<Vec<RegisteredWorld>> {
    let value = core_api::call("world.listRegistered", Value::Null)?;
    let list = value
        .get("worlds")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    Ok(serde_json::from_value(list)?)
}

pub fn config() -> CliResult<Config> {
    let value = core_api::call("core.config.get", Value::Null)?;
    Ok(serde_json::from_value(value)?)
}

/* ────────────────────────── 解析 ────────────────────────── */

/// 定位项目：`id` → `folderName` → `displayName`，逐级收窄。
///
/// 三级顺序是有意的：id 唯一且稳定，目录名是用户在自己的文件系统里看到的名字，
/// 显示名最容易撞（用户完全可以把两个项目都叫「我的模组」）。任一级命中多个就
/// 报冲突并列出候选，而不是随便挑一个——**猜错项目等于操作错项目**。
pub fn find_project(token: &str) -> CliResult<Project> {
    let list = projects()?;
    let token = token.trim();
    if token.is_empty() {
        return Err(CliError::usage("请指定项目"));
    }

    let stages: [fn(&Project, &str) -> bool; 3] = [
        |p, t| p.id.eq_ignore_ascii_case(t),
        |p, t| p.folder_name.eq_ignore_ascii_case(t),
        |p, t| p.display_name.eq_ignore_ascii_case(t),
    ];

    for matches in stages.iter().map(|stage| {
        list.iter()
            .filter(|item| stage(item, token))
            .cloned()
            .collect::<Vec<_>>()
    }) {
        match matches.len() {
            0 => continue,
            1 => return Ok(matches.into_iter().next().unwrap()),
            _ => {
                let names: Vec<String> = matches
                    .iter()
                    .map(|p| format!("{}（{}）", p.display_name, p.folder_name))
                    .collect();
                return Err(CliError::conflict(format!(
                    "「{}」匹配到多个项目：{}",
                    token,
                    names.join("、")
                ))
                .with_hint("请改用项目 id 或目录名"));
            }
        }
    }

    Err(CliError::not_found(format!("找不到项目：{}", token))
        .with_hint("用 `mcdve project list` 查看已注册项目"))
}

/// 定位游戏版本：`id`（即版本号）→ `path` 末段
pub fn find_game(token: &str) -> CliResult<Game> {
    let list = games()?;
    let token = token.trim();
    if token.is_empty() {
        return Err(CliError::usage("请指定游戏版本"));
    }

    if let Some(found) = list
        .iter()
        .find(|g| g.id.eq_ignore_ascii_case(token) || g.version.eq_ignore_ascii_case(token))
    {
        return Ok(found.clone());
    }

    Err(CliError::not_found(format!("找不到游戏版本：{}", token))
        .with_hint("用 `mcdve game list` 查看已注册游戏"))
}

/// 解析「本次开测用哪个游戏」：显式参数 → 项目绑定 → 全局默认。
///
/// 与 CLI-PRD 8.4 的优先级一致；内核 `test.start` 只认最终 id，缺项要在这一层补。
pub fn resolve_game_for_project(
    project: &Project,
    explicit: Option<&str>,
    config: &Config,
) -> CliResult<Game> {
    if let Some(token) = explicit {
        return find_game(token);
    }

    if let Some(id) = project.game_id.as_deref() {
        let list = games()?;
        if let Some(found) = list.iter().find(|g| g.id == id) {
            return Ok(found.clone());
        }
    }

    if let Some(id) = config.default_game_id.as_deref() {
        let list = games()?;
        if let Some(found) = list.iter().find(|g| g.id == id) {
            return Ok(found.clone());
        }
    }

    let list = games()?;
    if let Some(found) = list.iter().find(|g| g.status == "ok") {
        return Ok(found.clone());
    }

    Err(CliError::not_found("没有可用的游戏环境")
        .with_hint("先用 `mcdve game import <路径>` 或 Desktop 导入/下载游戏"))
}

/// 项目下的世界（按注册表过滤）
pub fn project_worlds(project_id: &str) -> CliResult<Vec<RegisteredWorld>> {
    Ok(registered_worlds()?
        .into_iter()
        .filter(|w| w.world.project_id.as_deref() == Some(project_id))
        .collect())
}

/// 在项目下定位世界：`levelId` 或显示名
pub fn find_world(project_id: &str, token: &str) -> CliResult<RegisteredWorld> {
    let list = project_worlds(project_id)?;
    let token = token.trim();
    if token.is_empty() {
        return Err(CliError::usage("请指定世界"));
    }

    if let Some(found) = list
        .iter()
        .find(|w| w.world.level_id.eq_ignore_ascii_case(token))
    {
        return Ok(found.clone());
    }

    let by_name: Vec<&RegisteredWorld> = list
        .iter()
        .filter(|w| w.world.display_name.eq_ignore_ascii_case(token))
        .collect();

    match by_name.len() {
        0 => Err(CliError::not_found(format!(
            "项目下找不到世界：{}",
            token
        ))
        .with_hint("用 `mcdve world list --project <项目>` 查看")),
        1 => Ok(by_name[0].clone()),
        _ => Err(CliError::conflict(format!("「{}」匹配到多个世界", token))
            .with_hint("请改用世界 id")),
    }
}

/* ────────────────────────── 模板根 ────────────────────────── */

/// 定位内置模板根目录（`templates/`）。
///
/// 查找顺序：`MCDVE_TEMPLATES` 环境变量 → 可执行文件同级 `templates\` →
/// 向上最多三级的 `templates\`（覆盖 `resources/bin/mcdve.exe` 与
/// `cli/target/release/mcdve.exe` 两种布局）。
///
/// 找不到时返回 `None`，由调用方在**真正需要内置模板时**报错——
/// 不提前失败，否则 `mcdve project list` 这种无关命令也会被拖累。
pub fn builtin_template_root() -> Option<std::path::PathBuf> {
    use std::path::PathBuf;

    if let Some(dir) = std::env::var_os("MCDVE_TEMPLATES") {
        let path = PathBuf::from(dir);
        if looks_like_root(&path) {
            return Some(path);
        }
    }

    let exe = std::env::current_exe().ok()?;
    let mut current = exe.parent()?.to_path_buf();
    for _ in 0..4 {
        let candidate = current.join("templates");
        if looks_like_root(&candidate) {
            return Some(candidate);
        }
        current = current.parent()?.to_path_buf();
    }
    None
}

fn looks_like_root(path: &std::path::Path) -> bool {
    // 内置模板目录下每个模板是一个子目录；空目录不算
    std::fs::read_dir(path)
        .map(|mut iter| iter.any(|entry| entry.map(|e| e.path().is_dir()).unwrap_or(false)))
        .unwrap_or(false)
}
