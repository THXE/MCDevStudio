//! `mcdve project …`：项目生命周期管理（CLI-PRD 第 5 章）。

use crate::cmds::Ctx;
use crate::core_api;
use crate::error::{CliError, CliResult};
use crate::model;
use crate::out::Status;
use crate::prompt;
use clap::Subcommand;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[derive(Subcommand)]
pub enum ProjectCmd {
    /// 列出已注册项目
    List,
    /// 创建项目
    Create {
        /// 项目标识名称（目录名）
        #[arg(long, value_name = "NAME")]
        name: Option<String>,
        /// 项目显示名称
        #[arg(long = "display-name", value_name = "TEXT")]
        display_name: Option<String>,
        /// 命名空间（脚本命名空间，小写字母/数字/下划线）
        #[arg(long, value_name = "NAMESPACE")]
        namespace: Option<String>,
        /// 项目类型：mod / map
        #[arg(long = "type", value_name = "TYPE")]
        kind: Option<String>,
        /// 模板 id（内置写短名，如 blank / item / block）
        #[arg(long, value_name = "TEMPLATE")]
        template: Option<String>,
        /// 创建位置（缺省用全局配置的默认项目目录）
        #[arg(long, value_name = "PATH")]
        path: Option<PathBuf>,
    },
    /// 导入已有项目
    Import {
        /// 项目目录
        #[arg(value_name = "PATH")]
        path: PathBuf,
        /// 命名空间
        #[arg(long, value_name = "NAMESPACE")]
        namespace: Option<String>,
        /// 显示名称（缺省用目录名）
        #[arg(long = "display-name", value_name = "TEXT")]
        display_name: Option<String>,
    },
    /// 查看项目信息
    Info {
        /// 项目 id / 目录名 / 显示名
        #[arg(value_name = "PROJECT")]
        project: String,
    },
    /// 导出项目为 ZIP
    Export {
        /// 项目 id / 目录名 / 显示名
        #[arg(value_name = "PROJECT")]
        project: String,
        /// 输出文件或目录（目录则用项目名命名）
        #[arg(long, short, value_name = "PATH")]
        output: PathBuf,
        /// 按项目根目录的 .gitignore 排除文件
        #[arg(long)]
        gitignore: bool,
    },
    /// 从注册表移除项目（不动文件）
    Remove {
        /// 项目 id / 目录名 / 显示名
        #[arg(value_name = "PROJECT")]
        project: String,
        /// 连同项目目录一起删除（不可逆）
        #[arg(long = "delete-files")]
        delete_files: bool,
    },
    /// 置顶项目
    Pin {
        /// 项目 id / 目录名 / 显示名
        #[arg(value_name = "PROJECT")]
        project: String,
    },
    /// 取消置顶
    Unpin {
        /// 项目 id / 目录名 / 显示名
        #[arg(value_name = "PROJECT")]
        project: String,
    },
    /// 在文件资源管理器中打开项目目录
    Open {
        /// 项目 id / 目录名 / 显示名
        #[arg(value_name = "PROJECT")]
        project: String,
    },
}

pub fn run(ctx: &Ctx, cmd: &ProjectCmd) -> CliResult<Value> {
    match cmd {
        ProjectCmd::List => list(ctx),
        ProjectCmd::Create {
            name,
            display_name,
            namespace,
            kind,
            template,
            path,
        } => create(
            ctx,
            name.clone(),
            display_name.clone(),
            namespace.clone(),
            kind.clone(),
            template.clone(),
            path.clone(),
        ),
        ProjectCmd::Import {
            path,
            namespace,
            display_name,
        } => import(ctx, path, namespace.clone(), display_name.clone()),
        ProjectCmd::Info { project } => info(ctx, project),
        ProjectCmd::Export {
            project,
            output,
            gitignore,
        } => export(ctx, project, output, *gitignore),
        ProjectCmd::Remove {
            project,
            delete_files,
        } => remove(ctx, project, *delete_files),
        ProjectCmd::Pin { project } => set_pinned(ctx, project, true),
        ProjectCmd::Unpin { project } => set_pinned(ctx, project, false),
        ProjectCmd::Open { project } => open(ctx, project),
    }
}

fn list(ctx: &Ctx) -> CliResult<Value> {
    let mut projects = model::projects()?;
    // 与 Desktop 开发页同序：置顶优先，其次按更新时间倒序
    projects.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });

    if projects.is_empty() {
        ctx.out.line("还没有已注册的项目。");
        ctx.out
            .done("用 `mcdve project create --name <名称>` 新建，或 `mcdve project import <目录>` 导入。");
    } else {
        let rows: Vec<Vec<String>> = projects
            .iter()
            .map(|p| {
                vec![
                    if p.pinned {
                        format!("* {}", p.display_name)
                    } else {
                        p.display_name.clone()
                    },
                    p.folder_name.clone(),
                    p.kind.clone(),
                    p.namespace.clone(),
                    p.packs.len().to_string(),
                    p.path.clone(),
                ]
            })
            .collect();
        ctx.out
            .table(&["项目", "目录", "类型", "命名空间", "包", "路径"], &rows);
    }

    Ok(json!({
        "projects": projects.iter().map(project_json).collect::<Vec<_>>(),
    }))
}

fn project_json(project: &model::Project) -> Value {
    serde_json::to_value(project).unwrap_or(Value::Null)
}

fn create(
    ctx: &Ctx,
    name: Option<String>,
    display_name: Option<String>,
    namespace: Option<String>,
    kind: Option<String>,
    template: Option<String>,
    path: Option<PathBuf>,
) -> CliResult<Value> {
    // 目录名与命名空间先按内核规则校验，避免在盘上建了一半才失败
    let folder_name = prompt::value_or_ask(name, "项目标识名称（目录名）", None)?;
    mcdev_core::domain::project::validate_folder_name(&folder_name).map_err(CliError::from)?;

    let suggested_namespace = suggest_namespace(&folder_name);
    let namespace = prompt::value_or_ask(
        namespace,
        "命名空间",
        Some(suggested_namespace.as_str()),
    )?;
    mcdev_core::domain::project::validate_namespace(&namespace).map_err(CliError::from)?;

    let kind = prompt::value_or_ask(kind, "项目类型（mod / map）", Some("mod"))?;
    if kind != "mod" && kind != "map" {
        return Err(CliError::usage("项目类型只能是 mod 或 map"));
    }

    let display_name = match display_name {
        Some(value) if !value.trim().is_empty() => value.trim().to_string(),
        _ => folder_name.clone(),
    };

    // 模板：允许写短名（blank）或完整 id（builtin:blank / 已导入模板 id）
    let template_id = prompt::value_or_ask(template, "模板", Some("builtin:blank"))?;
    let template_id = if template_id.contains(':') {
        template_id
    } else {
        format!("builtin:{}", template_id)
    };

    let root = match path {
        Some(dir) => dir,
        None => {
            let config = model::config()?;
            if config.project_root.trim().is_empty() {
                prompt::value_or_ask(
                    None,
                    "项目存放位置（绝对路径）",
                    None,
                )?
                .into()
            } else {
                PathBuf::from(config.project_root)
            }
        }
    };

    // 注册表里的路径必须是绝对的：Desktop 用路径比对判断「是否已导入」，
    // 存相对路径会在换个工作目录后全部失配
    let root = absolute(&root)?;
    let target = root.join(&folder_name);
    if target.exists() {
        return Err(CliError::conflict(format!(
            "目录已存在：{}",
            target.display()
        ))
        .with_hint("换一个 --name，或先清理该目录"));
    }

    let builtin_root = if template_id.starts_with("builtin:") {
        match model::builtin_template_root() {
            Some(dir) => Some(dir),
            None => {
                return Err(CliError::not_found(
                    "找不到内置模板目录，无法使用内置模板",
                )
                .with_hint(
                    "把 templates 目录放在 mcdve.exe 同级，或用环境变量 MCDVE_TEMPLATES 指定",
                ))
            }
        }
    } else {
        None
    };

    let params = core_api::params(&[
        ("displayName", json!(display_name)),
        ("folderName", json!(folder_name)),
        ("namespace", json!(namespace)),
        ("type", json!(kind)),
        ("templateId", json!(template_id)),
        ("root", json!(root.to_string_lossy())),
        (
            "builtinRoot",
            builtin_root
                .map(|p| json!(p.to_string_lossy()))
                .unwrap_or(Value::Null),
        ),
    ]);

    let record = core_api::call("project.create", params)?;
    let project: model::Project = serde_json::from_value(record.clone())?;

    ctx.out.status(Status::Ok, "项目已创建", &project.display_name);
    ctx.out.kv("目录", &project.path);
    ctx.out.kv("命名空间", &project.namespace);
    ctx.out.kv("模板", &project.template);
    ctx.out
        .done("下一步：`mcdve dev test <项目>` 启动开发测试。");

    Ok(project_json(&project))
}

fn suggest_namespace(folder_name: &str) -> String {
    let mut out = String::new();
    for (index, ch) in folder_name.chars().enumerate() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() || lower == '_' {
            if index == 0 && lower.is_ascii_digit() {
                out.push('_');
            }
            out.push(lower);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "script".to_string()
    } else {
        out
    }
}

fn import(
    ctx: &Ctx,
    path: &Path,
    namespace: Option<String>,
    display_name: Option<String>,
) -> CliResult<Value> {
    let dir = absolute(path)?;
    if !dir.is_dir() {
        return Err(CliError::not_found(format!(
            "目录不存在：{}",
            dir.display()
        )));
    }

    let params = core_api::params(&[
        ("path", json!(dir.to_string_lossy())),
        ("namespace", json!(namespace.unwrap_or_default())),
        ("displayName", json!(display_name.unwrap_or_default())),
    ]);

    let record = core_api::call("project.import", params)?;
    let project: model::Project = serde_json::from_value(record.clone())?;

    ctx.out
        .status(Status::Ok, "项目已导入", &project.display_name);
    ctx.out.kv("目录", &project.path);
    ctx.out.kv("命名空间", &project.namespace);
    ctx.out.kv("包", &format!("{} 个", project.packs.len()));

    Ok(project_json(&project))
}

fn info(ctx: &Ctx, token: &str) -> CliResult<Value> {
    let project = model::find_project(token)?;

    ctx.out.head(&project.display_name);
    ctx.out.blank();
    ctx.out.kv("id", &project.id);
    ctx.out.kv("目录名", &project.folder_name);
    ctx.out.kv("类型", &project.kind);
    ctx.out.kv("命名空间", &project.namespace);
    ctx.out.kv("路径", &project.path);
    ctx.out.kv("模板", &project.template);
    ctx.out.kv("置顶", if project.pinned { "是" } else { "否" });
    ctx.out.kv("更新时间", &project.updated_at);
    ctx.out.kv(
        "绑定游戏",
        project.game_id.as_deref().unwrap_or("（跟随默认）"),
    );
    ctx.out.kv(
        "最近世界",
        project.last_world_id.as_deref().unwrap_or("（无）"),
    );
    for pack in &project.packs {
        let kind = match pack.kind.as_str() {
            "resource" => "资源包",
            "behavior" => "行为包",
            _ => "包",
        };
        ctx.out.kv(kind, &pack.uuid);
    }

    Ok(project_json(&project))
}

fn export(ctx: &Ctx, token: &str, output: &Path, gitignore: bool) -> CliResult<Value> {
    let project = model::find_project(token)?;
    let target = resolve_zip_target(output, &project.folder_name)?;

    let params = core_api::params(&[
        ("projectId", json!(project.id)),
        ("targetZip", json!(target.to_string_lossy())),
        ("useGitignore", json!(gitignore)),
    ]);

    core_api::call("export.project", params)?;
    ctx.out
        .note(&format!("正在导出 {} …", project.display_name));

    let terminal = crate::cmds::dev::wait_for_export(ctx)?;
    Ok(terminal)
}

fn remove(ctx: &Ctx, token: &str, delete_files: bool) -> CliResult<Value> {
    let project = model::find_project(token)?;

    if delete_files {
        prompt::confirm(
            &format!(
                "将递归删除项目目录及其中全部文件（不可逆）：{}\n确定继续？",
                project.path
            ),
            ctx.assume_yes,
        )?;
        let value = core_api::call(
            "project.delete",
            core_api::params(&[("id", json!(project.id))]),
        )?;
        ctx.out
            .status(Status::Ok, "项目已删除", &project.display_name);
        return Ok(value);
    }

    prompt::confirm(
        &format!(
            "从列表中移除项目「{}」？不会删除任何文件。",
            project.display_name
        ),
        ctx.assume_yes,
    )?;

    let value = core_api::call(
        "project.remove",
        core_api::params(&[("id", json!(project.id))]),
    )?;
    ctx.out
        .status(Status::Ok, "项目已移除", &project.display_name);
    ctx.out.done(&format!("项目文件仍在：{}", project.path));
    Ok(value)
}

fn set_pinned(ctx: &Ctx, token: &str, pinned: bool) -> CliResult<Value> {
    let project = model::find_project(token)?;
    let value = core_api::call(
        "project.pin",
        core_api::params(&[("id", json!(project.id)), ("pinned", json!(pinned))]),
    )?;
    ctx.out.status(
        Status::Ok,
        if pinned { "已置顶" } else { "已取消置顶" },
        &project.display_name,
    );
    Ok(value)
}

fn open(ctx: &Ctx, token: &str) -> CliResult<Value> {
    let project = model::find_project(token)?;
    let dir = PathBuf::from(&project.path);
    if !dir.is_dir() {
        return Err(CliError::not_found(format!(
            "项目目录不存在：{}",
            dir.display()
        )));
    }
    crate::shell::open_directory(&dir)?;
    ctx.out.status(Status::Ok, "已打开目录", &project.path);
    Ok(json!({ "path": project.path }))
}

/* ────────────────────────── 小工具 ────────────────────────── */

pub fn absolute(path: &Path) -> CliResult<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let cwd = std::env::current_dir()?;
        cwd.join(path)
    };
    // 归一化 `..` 与 `.`，同时保留尚未存在的末段（导出目标通常还不存在）
    Ok(normalize(&absolute))
}

pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 导出目标：目录 → `<目录>/<项目名>.zip`；其它 → 补 `.zip` 后缀。
///
/// 内核的 `validate_target` 要求绝对路径 + `.zip` 结尾 + 父目录存在，
/// 这里在触盘前把「人写的相对路径/目录名」翻译成那个形态。
pub fn resolve_zip_target(output: &Path, default_stem: &str) -> CliResult<PathBuf> {
    let path = absolute(output)?;

    if path.is_dir() {
        return Ok(path.join(format!("{}.zip", default_stem)));
    }

    let is_zip = path
        .extension()
        .map(|ext| ext.eq_ignore_ascii_case("zip"))
        .unwrap_or(false);

    let target = if is_zip {
        path
    } else {
        path.with_extension("zip")
    };

    match target.parent() {
        Some(parent) if parent.is_dir() => Ok(target),
        // 路径是用户显式给定的，缺目录就建：`--output build/out/x.zip` 是
        // 命令行里最自然的写法，为此报错只会逼人先跑一次 mkdir
        Some(parent) => {
            std::fs::create_dir_all(parent).map_err(|err| {
                CliError::io(format!("无法创建输出目录 {}：{}", parent.display(), err))
            })?;
            Ok(target)
        }
        None => Err(CliError::usage("输出路径不合法")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_removes_dot_segments() {
        let path = normalize(Path::new(r"D:\a\.\b\..\c"));
        assert_eq!(path.to_string_lossy(), r"D:\a\c");
    }

    /// 目录形态的输出路径 → 在目录里用默认名；其它 → 补 .zip
    /// 每个用例一个独占的临时目录（PID + 纳秒，避免上一轮的残留被复用）
    fn temp_root(tag: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        std::env::temp_dir().join(format!("mcdve_{}_{}_{}", tag, std::process::id(), stamp))
    }

    /// 环境写权限探测：受限机器会短暂拒绝写入，跳过而不是误报失败
    fn can_write(dir: &std::path::Path) -> bool {
        let probe = dir.join(".write-probe");
        match std::fs::write(&probe, b"x") {
            Ok(_) => {
                let _ = std::fs::remove_file(&probe);
                true
            }
            Err(_) => {
                eprintln!(
                    "跳过：当前环境拒绝对 {} 的写入（不是实现缺陷）",
                    dir.display()
                );
                false
            }
        }
    }

    #[test]
    fn zip_target_follows_output_shape() {
        let dir = temp_root("zip");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        if !can_write(&dir) {
            return;
        }

        let inside = resolve_zip_target(&dir, "MyAddon").unwrap();
        assert_eq!(inside, dir.join("MyAddon.zip"));

        let named = resolve_zip_target(&dir.join("pack"), "MyAddon").unwrap();
        assert_eq!(named, dir.join("pack.zip"));

        let kept = resolve_zip_target(&dir.join("a.ZIP"), "MyAddon").unwrap();
        assert_eq!(kept, dir.join("a.ZIP"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 缺失的父目录自动创建（用户显式给的输出路径）
    #[test]
    fn zip_target_creates_missing_parent() {
        let root = temp_root("zip2");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        if !can_write(&root) {
            return;
        }

        let target = resolve_zip_target(&root.join("nested").join("out.zip"), "x").unwrap();
        assert!(root.join("nested").is_dir());
        assert_eq!(target, root.join("nested").join("out.zip"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
