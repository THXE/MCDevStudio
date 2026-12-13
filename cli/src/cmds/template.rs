//! `mcdve template …`：模板管理（CLI-PRD 第 11 章）。
//!
//! 一个必须承认的能力缺口：**模板包是 zip，解压在主进程（Node zlib）**。
//! 内核零依赖没有 zip 库（见 `docs/模板系统.md` 第一节），命令行也没有。
//! 因此 `template install` 接受的是**已解压的目录**（结构须符合
//! 「根下恰好一个项目根目录」）；传 zip 会明确报错并给出替代路径，
//! 而不是把半个模板写进注册表。

use crate::cmds::Ctx;
use crate::core_api;
use crate::error::{CliError, CliResult};
use crate::model;
use crate::out::Status;
use crate::prompt;
use clap::Subcommand;
use serde_json::{json, Value};
use std::path::PathBuf;

#[derive(Subcommand)]
pub enum TemplateCmd {
    /// 列出可用模板（含内置）
    List,
    /// 查看模板详情
    Info {
        /// 模板 id（内置可写短名）
        #[arg(value_name = "TEMPLATE")]
        template: String,
    },
    /// 安装模板（传已解压的目录）
    Install {
        /// 已解压的模板目录
        #[arg(value_name = "PATH")]
        path: PathBuf,
        /// 模板 id（缺省用目录名）
        #[arg(long, value_name = "ID")]
        id: Option<String>,
        /// 模板名称（缺省用目录名）
        #[arg(long, value_name = "NAME")]
        name: Option<String>,
        /// 说明
        #[arg(long, value_name = "TEXT")]
        description: Option<String>,
    },
    /// 移除模板（不影响已创建的项目）
    Remove {
        /// 模板 id
        #[arg(value_name = "TEMPLATE")]
        template: String,
    },
}

pub fn run(ctx: &Ctx, cmd: &TemplateCmd) -> CliResult<Value> {
    match cmd {
        TemplateCmd::List => list(ctx),
        TemplateCmd::Info { template } => info(ctx, template),
        TemplateCmd::Install {
            path,
            id,
            name,
            description,
        } => install(ctx, path, id.clone(), name.clone(), description.clone()),
        TemplateCmd::Remove { template } => remove(ctx, template),
    }
}

fn list_templates() -> CliResult<Vec<Value>> {
    let builtin_root = model::builtin_template_root();
    let value = core_api::call(
        "template.list",
        core_api::params(&[(
            "builtinRoot",
            builtin_root
                .map(|p| json!(p.to_string_lossy()))
                .unwrap_or(Value::Null),
        )]),
    )?;
    Ok(value
        .get("templates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn list(ctx: &Ctx) -> CliResult<Value> {
    let templates = list_templates()?;

    if templates.is_empty() {
        ctx.out.line("没有可用模板。");
    } else {
        let rows: Vec<Vec<String>> = templates
            .iter()
            .map(|item| {
                vec![
                    field(item, "id"),
                    field(item, "name"),
                    field(item, "source"),
                    field(item, "projectRootName"),
                    field(item, "path"),
                ]
            })
            .collect();
        ctx.out
            .table(&["id", "名称", "来源", "项目根目录", "路径"], &rows);
    }

    Ok(json!({ "templates": templates }))
}

fn info(ctx: &Ctx, token: &str) -> CliResult<Value> {
    let templates = list_templates()?;
    let found = templates
        .iter()
        .find(|item| {
            field(item, "id").eq_ignore_ascii_case(token)
                || field(item, "id").eq_ignore_ascii_case(&format!("builtin:{}", token))
        })
        .cloned()
        .ok_or_else(|| {
            CliError::not_found(format!("找不到模板：{}", token))
                .with_hint("用 `mcdve template list` 查看可用模板")
        })?;

    ctx.out.head(&field(&found, "name"));
    ctx.out.blank();
    ctx.out.kv("id", &field(&found, "id"));
    ctx.out.kv("来源", &field(&found, "source"));
    ctx.out.kv("项目根目录", &field(&found, "projectRootName"));
    ctx.out.kv("路径", &field(&found, "path"));
    let description = field(&found, "description");
    if !description.is_empty() {
        ctx.out.kv("说明", &description);
    }
    if let Some(packs) = found.get("packs").and_then(Value::as_array) {
        for pack in packs {
            let kind = match field(pack, "kind").as_str() {
                "resource" => "资源包",
                "behavior" => "行为包",
                _ => "包",
            };
            ctx.out.kv(kind, &field(pack, "uuid"));
        }
    }

    Ok(found)
}

fn install(
    ctx: &Ctx,
    path: &PathBuf,
    id: Option<String>,
    name: Option<String>,
    description: Option<String>,
) -> CliResult<Value> {
    let dir = crate::cmds::project::absolute(path)?;

    if dir.is_file() {
        let is_zip = dir
            .extension()
            .map(|ext| ext.eq_ignore_ascii_case("zip"))
            .unwrap_or(false);
        if is_zip {
            return Err(CliError::unsupported(
                "命令行无法解压模板 zip（内核零依赖不含 zip 库）",
            )
            .with_hint(
                "选择一：用 Desktop 的「导入模板」；选择二：先解压到目录，再 `mcdve template install <目录>`",
            ));
        }
        return Err(CliError::usage("模板必须是一个目录"));
    }

    if !dir.is_dir() {
        return Err(CliError::not_found(format!(
            "目录不存在：{}",
            dir.display()
        )));
    }

    // 先做只读校验，再决定 id/name 的缺省值——不合规的包不该让人先起名
    let probe = core_api::call(
        "template.probe",
        core_api::params(&[("staging", json!(dir.to_string_lossy()))]),
    )?;

    let fallback = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "template".to_string());

    let id = prompt::value_or_ask(id, "模板 id", Some(&fallback))?;
    let name = prompt::value_or_ask(name, "模板名称", Some(&fallback))?;

    let info = core_api::call(
        "template.import",
        core_api::params(&[
            ("staging", json!(dir.to_string_lossy())),
            ("id", json!(id)),
            ("name", json!(name)),
            ("description", json!(description.unwrap_or_default())),
        ]),
    )?;

    ctx.out.status(Status::Ok, "模板已安装", &field(&info, "name"));
    ctx.out.kv("id", &field(&info, "id"));
    ctx.out.kv("路径", &field(&info, "path"));
    ctx.out
        .kv("项目根目录", &field(&probe, "projectRootName"));

    Ok(info)
}

fn remove(ctx: &Ctx, token: &str) -> CliResult<Value> {
    let id = if token.starts_with("builtin:") {
        token.to_string()
    } else {
        format!("builtin:{}", token)
    };

    let templates = list_templates()?;
    let found = templates
        .iter()
        .find(|item| {
            let item_id = field(item, "id");
            item_id.eq_ignore_ascii_case(token) || item_id.eq_ignore_ascii_case(&id)
        })
        .cloned()
        .ok_or_else(|| CliError::not_found(format!("找不到模板：{}", token)))?;

    let source = field(&found, "source");
    if source == "builtin" {
        return Err(CliError::conflict(
            "内置模板随软件发行、只读，不能移除",
        )
        .with_hint("只有导入的模板可以从列表中移除"));
    }

    prompt::confirm(
        &format!(
            "移除模板「{}」？已用它创建的项目不受影响。",
            field(&found, "name")
        ),
        ctx.assume_yes,
    )?;

    let value = core_api::call(
        "template.remove",
        core_api::params(&[("id", json!(field(&found, "id")))]),
    )?;
    ctx.out
        .status(Status::Ok, "模板已移除", &field(&found, "name"));
    Ok(value)
}

fn field(value: &Value, key: &str) -> String {
    match value.get(key) {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}
