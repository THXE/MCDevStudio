//! `mcdve config …`：共享配置（CLI-PRD 第 9 章）。
//!
//! 配置键是**分层命名**（`game.install-directory`），但落盘字段是内核 `Config`
//! 里的 camelCase。这层映射只存在于 CLI：Desktop 直接传字段名，
//! 命令行给人看的是分层的键。两边读写同一份 `config.json`，读写都过内核的
//! `core.config.get/set`，所以校验规则与持久化方式完全一致。

use crate::cmds::Ctx;
use crate::core_api;
use crate::decode;
use crate::error::{CliError, CliResult};
use crate::model;
use crate::out::Status;
use clap::Subcommand;
use serde_json::{json, Value};

#[derive(Subcommand)]
pub enum ConfigCmd {
    /// 查看全部配置
    List,
    /// 查看指定配置项
    Get {
        /// 配置键（如 game.install-directory）
        #[arg(value_name = "KEY")]
        key: String,
    },
    /// 修改指定配置项
    Set {
        /// 配置键
        #[arg(value_name = "KEY")]
        key: String,
        /// 新值
        #[arg(value_name = "VALUE")]
        value: String,
    },
    /// 重置指定配置项为默认值
    Reset {
        /// 配置键
        #[arg(value_name = "KEY")]
        key: String,
    },
    /// 查看配置文件路径
    Path,
}

pub fn run(ctx: &Ctx, cmd: &ConfigCmd) -> CliResult<Value> {
    match cmd {
        ConfigCmd::List => list(ctx),
        ConfigCmd::Get { key } => get(ctx, key),
        ConfigCmd::Set { key, value } => set(ctx, key, value),
        ConfigCmd::Reset { key } => reset(ctx, key),
        ConfigCmd::Path => path(ctx),
    }
}

/// 一个配置项的元信息
struct Item {
    /// CLI 对外的分层键
    key: &'static str,
    /// 内核 `Config` 字段名（camelCase，`core.config.set` 认的形式）
    field: &'static str,
    /// 中文名称
    label: &'static str,
    /// 类型说明
    kind: Kind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Text,
    Bool,
    Number,
    /// 允许为空的字符串（空串在语义上是「未设置」）
    OptionalText,
}

const ITEMS: [Item; 14] = [
    Item {
        key: "default-game",
        field: "defaultGameId",
        label: "默认游戏版本",
        kind: Kind::OptionalText,
    },
    Item {
        key: "game.install-directory",
        field: "gameInstallRoot",
        label: "游戏安装目录",
        kind: Kind::Text,
    },
    Item {
        key: "game.auto-check",
        field: "autoCheckGames",
        label: "启动时自动检查游戏完整性",
        kind: Kind::Bool,
    },
    Item {
        key: "project.root",
        field: "projectRoot",
        label: "默认项目目录",
        kind: Kind::Text,
    },
    Item {
        key: "dev.hot-reload-key",
        field: "hotReloadKey",
        label: "热重载按键码",
        kind: Kind::Number,
    },
    Item {
        key: "dev.reload-notify",
        field: "reloadNotify",
        label: "热重载后在游戏内提示",
        kind: Kind::Bool,
    },
    Item {
        key: "dev.default-renderer",
        field: "defaultRenderer",
        label: "默认渲染引擎（opengl / renderdragon）",
        kind: Kind::Text,
    },
    Item {
        key: "dev.default-skin",
        field: "defaultSkin",
        label: "默认皮肤（steve / alex）",
        kind: Kind::Text,
    },
    Item {
        key: "dev.log-filter",
        field: "logFilter",
        label: "日志噪音过滤",
        kind: Kind::Bool,
    },
    Item {
        key: "auth.keep-login",
        field: "keepLogin",
        label: "保持登录",
        kind: Kind::Bool,
    },
    Item {
        key: "ui.theme",
        field: "theme",
        label: "界面主题",
        kind: Kind::Text,
    },
    Item {
        key: "ui.color-scheme",
        field: "colorScheme",
        label: "配色方案",
        kind: Kind::Text,
    },
    Item {
        key: "ui.font",
        field: "uiFont",
        label: "界面字体",
        kind: Kind::OptionalText,
    },
    Item {
        key: "ui.mono-font",
        field: "monoFont",
        label: "控制台字体",
        kind: Kind::OptionalText,
    },
];

fn find_item(key: &str) -> CliResult<&'static Item> {
    ITEMS
        .iter()
        .find(|item| item.key.eq_ignore_ascii_case(key))
        .ok_or_else(|| {
            CliError::config(format!("未知配置项：{}", key)).with_hint(format!(
                "可用配置项：{}",
                ITEMS
                    .iter()
                    .map(|item| item.key)
                    .collect::<Vec<_>>()
                    .join("、")
            ))
        })
}

fn list(ctx: &Ctx) -> CliResult<Value> {
    let config = model::config()?;
    let raw = serde_json::to_value(&config)?;

    let rows: Vec<Vec<String>> = ITEMS
        .iter()
        .map(|item| {
            vec![
                item.key.to_string(),
                render(&raw, item.field),
                item.label.to_string(),
            ]
        })
        .collect();
    ctx.out.table(&["配置项", "值", "说明"], &rows);

    // JSON 给的是分层键 → 值 的扁平映射，脚本不必知道内核字段名
    let mut flat = serde_json::Map::new();
    for item in ITEMS.iter() {
        flat.insert(
            item.key.to_string(),
            raw.get(item.field).cloned().unwrap_or(Value::Null),
        );
    }
    Ok(json!({ "config": Value::Object(flat), "path": config_path()? }))
}

fn get(ctx: &Ctx, key: &str) -> CliResult<Value> {
    let item = find_item(key)?;
    let config = model::config()?;
    let raw = serde_json::to_value(&config)?;
    let value = raw.get(item.field).cloned().unwrap_or(Value::Null);

    ctx.out.kv(item.key, &render(&raw, item.field));
    Ok(json!({ "key": item.key, "value": value }))
}

fn set(ctx: &Ctx, key: &str, value: &str) -> CliResult<Value> {
    let item = find_item(key)?;
    let patch = build_patch(item, value)?;

    let updated = core_api::call("core.config.set", json!({ "config": patch }))
        .map_err(|error| CliError::config(error.message))?;
    let raw: Value = updated;

    ctx.out.status(Status::Ok, "已更新", item.key);
    ctx.out.kv(item.key, &render(&raw, item.field));
    Ok(json!({ "key": item.key, "value": raw.get(item.field).cloned().unwrap_or(Value::Null) }))
}

fn reset(ctx: &Ctx, key: &str) -> CliResult<Value> {
    let item = find_item(key)?;

    // 默认值取自内核的 `Config::default()`，不在这里另抄一份常量：
    // 抄一份就会出现「Desktop 改了默认值、CLI 还按旧的来」的漂移。
    let defaults = serde_json::to_value(model::Config::default())?;
    let default = defaults.get(item.field).cloned().unwrap_or(Value::Null);

    let mut patch = serde_json::Map::new();
    patch.insert(item.field.to_string(), default.clone());

    let updated = core_api::call("core.config.set", json!({ "config": patch }))
        .map_err(|error| CliError::config(error.message))?;

    ctx.out.status(Status::Ok, "已恢复默认", item.key);
    ctx.out.kv(item.key, &render(&updated, item.field));
    Ok(json!({ "key": item.key, "value": updated.get(item.field).cloned().unwrap_or(Value::Null) }))
}

fn path(ctx: &Ctx) -> CliResult<Value> {
    let path = config_path()?;
    ctx.out.line(&path);
    Ok(json!({ "path": path }))
}

fn config_path() -> CliResult<String> {
    let root = core_api::data_root()?;
    Ok(root.join("config.json").to_string_lossy().to_string())
}

/// 值 → 内核 patch 片段（含类型校验）。
///
/// 任何取值问题都改判成配置错误（退出码 7）：它确实是「这个键不能写这个值」，
/// 而不是命令用错了。
fn build_patch(item: &'static Item, value: &str) -> CliResult<Value> {
    build_patch_inner(item, value).map_err(|err| CliError::config(err.message))
}

fn build_patch_inner(item: &'static Item, value: &str) -> CliResult<Value> {
    let text = value.trim();

    let typed = match item.kind {
        Kind::Bool => json!(decode::boolean(text)?),
        Kind::Number => {
            let code: u64 = text
                .parse()
                .map_err(|_| CliError::config(format!("「{}」不是合法数字", text)))?;
            json!(code)
        }
        Kind::OptionalText => {
            if text.is_empty() {
                Value::Null
            } else {
                json!(text)
            }
        }
        Kind::Text => {
            // dev.default-renderer / default-skin 有值域，先按别名解成规范值，
            // 免得把 "opengl" 这种别名写进配置后，别处读出来不认识。
            //
            // **渲染引擎必须是数字**：内核 `Config::default_renderer` 是 u8，
            // `core.config.set` 用 `as_u64()` 取值，写字符串会被拒。
            match item.key {
                "dev.default-renderer" => json!(decode::renderer(text)?),
                "dev.default-skin" => json!(decode::skin(text)?),
                _ => json!(text),
            }
        }
    };

    let mut patch = serde_json::Map::new();
    patch.insert(item.field.to_string(), typed);
    Ok(Value::Object(patch))
}

fn render(raw: &Value, field: &str) -> String {
    match raw.get(field) {
        Some(Value::Null) | None => "(未设置)".to_string(),
        Some(Value::String(text)) if text.is_empty() => "(空)".to_string(),
        // 字符串去掉 JSON 的引号：`dev.default-skin  "alex"` 看起来像值里带引号
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => {
            if *flag {
                "是".to_string()
            } else {
                "否".to_string()
            }
        }
        Some(value) => value.to_string(),
    }
}
