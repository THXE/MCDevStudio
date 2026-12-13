//! `mcdve game …`：游戏环境管理（CLI-PRD 第 6 章）。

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
pub enum GameCmd {
    /// 查看已注册游戏
    List,
    /// 查看游戏信息
    Info {
        /// 游戏版本号（如 3.10.0.467018）
        #[arg(value_name = "VERSION")]
        version: String,
    },
    /// 导入本地已安装的游戏环境
    Import {
        /// 游戏目录（含 Minecraft.Windows.exe）
        #[arg(value_name = "PATH")]
        path: PathBuf,
    },
    /// 下载游戏环境
    Download {
        #[arg(long, value_name = "VERSION")]
        version: String,
        /// 安装根目录（缺省用全局配置）
        #[arg(long, value_name = "PATH")]
        root: Option<PathBuf>,
    },
    /// 从注册表移除游戏版本（不动文件）
    Remove {
        /// 游戏版本号
        #[arg(value_name = "VERSION")]
        version: String,
        /// 仍被项目引用时强制移除（会清除项目/世界的版本绑定）
        #[arg(long)]
        force: bool,
    },
    /// 设置默认游戏版本
    SetDefault {
        /// 游戏版本号
        #[arg(value_name = "VERSION")]
        version: String,
    },
    /// 检查已注册游戏目录的完整性
    Refresh,
    /// 在资源管理器中打开游戏目录
    Open {
        /// 游戏版本号
        #[arg(value_name = "VERSION")]
        version: String,
    },
}

pub fn run(ctx: &Ctx, cmd: &GameCmd) -> CliResult<Value> {
    match cmd {
        GameCmd::List => list(ctx),
        GameCmd::Info { version } => info(ctx, version),
        GameCmd::Import { path } => import(ctx, path),
        GameCmd::Download { version, root } => download(ctx, version, root.clone()),
        GameCmd::Remove { version, force } => remove(ctx, version, *force),
        GameCmd::SetDefault { version } => set_default(ctx, version),
        GameCmd::Refresh => refresh(ctx),
        GameCmd::Open { version } => open(ctx, version),
    }
}

fn list(ctx: &Ctx) -> CliResult<Value> {
    let games = model::games()?;

    if games.is_empty() {
        ctx.out.line("还没有已注册的游戏环境。");
        ctx.out
            .done("用 `mcdve game import <目录>` 导入已安装的网易版游戏。");
    } else {
        let rows: Vec<Vec<String>> = games
            .iter()
            .map(|g| {
                vec![
                    if g.default {
                        format!("* {}", g.version)
                    } else {
                        g.version.clone()
                    },
                    g.client_type.clone(),
                    status_label(&g.status).to_string(),
                    g.file_count.to_string(),
                    g.path.clone(),
                ]
            })
            .collect();
        ctx.out
            .table(&["版本", "客户端", "状态", "文件数", "路径"], &rows);
    }

    Ok(json!({ "games": games }))
}

fn status_label(status: &str) -> &'static str {
    match status {
        "ok" => "可用",
        "missing" => "缺少文件",
        "broken" => "目录已坏",
        _ => "未知",
    }
}

fn info(ctx: &Ctx, token: &str) -> CliResult<Value> {
    let game = model::find_game(token)?;

    ctx.out.head(&format!("Minecraft {}", game.version));
    ctx.out.blank();
    ctx.out.kv("id", &game.id);
    ctx.out.kv("路径", &game.path);
    ctx.out.kv("客户端", &game.client_type);
    ctx.out.kv("渲染引擎", &game.engines.join("、"));
    ctx.out.kv("状态", status_label(&game.status));
    ctx.out.kv("文件数", &game.file_count.to_string());
    ctx.out.kv("首次登记", &game.added_at);
    ctx.out.kv("默认版本", if game.default { "是" } else { "否" });

    Ok(serde_json::to_value(&game)?)
}

fn import(ctx: &Ctx, path: &PathBuf) -> CliResult<Value> {
    let dir = crate::cmds::project::absolute(path)?;
    if !dir.is_dir() {
        return Err(CliError::not_found(format!(
            "目录不存在：{}",
            dir.display()
        )));
    }

    let value = core_api::call(
        "game.import",
        core_api::params(&[("path", json!(dir.to_string_lossy()))]),
    )?;
    let game: model::Game = serde_json::from_value(value.clone())?;

    ctx.out
        .status(Status::Ok, "游戏已登记", &format!("Minecraft {}", game.version));
    ctx.out.kv("路径", &game.path);
    ctx.out.kv("客户端", &game.client_type);
    ctx.out.kv("文件数", &game.file_count.to_string());
    Ok(value)
}

fn download(ctx: &Ctx, version: &str, _root: Option<PathBuf>) -> CliResult<Value> {
    let _ = version;
    ctx.out.warn(
        "命令行暂不支持下载游戏：清单校验、CDN 签名与解压依赖主进程的网络与密码学能力",
    );
    Err(CliError::unsupported(
        "`game download` 在当前 CLI 版本中尚未提供",
    )
    .with_hint("请用 Desktop 的「下载游戏」功能，或用 `mcdve game import <目录>` 登记已安装的游戏"))
}

fn remove(ctx: &Ctx, token: &str, force: bool) -> CliResult<Value> {
    let game = model::find_game(token)?;

    // 先按用户要求的 force 状态试一次：不带 force 且被项目引用时，内核会返回
    // 冲突并列出项目名——这是唯一能提前告诉用户「会影响谁」的路径，
    // 比让用户盲加 --force 安全得多。
    let first = core_api::call(
        "game.remove",
        core_api::params(&[("id", json!(game.id)), ("force", json!(force))]),
    );

    let value = match first {
        Ok(value) => value,
        Err(error) if error.code == "RESOURCE_CONFLICT" && !force => {
            ctx.out.warn(&error.message);
            prompt::confirm(
                "继续移除将清除上述项目的版本绑定，确定继续？",
                ctx.assume_yes,
            )?;
            core_api::call(
                "game.remove",
                core_api::params(&[("id", json!(game.id)), ("force", json!(true))]),
            )?
        }
        Err(error) => return Err(error),
    };

    ctx.out
        .status(Status::Ok, "已从列表移除", &format!("Minecraft {}", game.version));
    ctx.out.done(&format!("游戏文件仍在：{}", game.path));
    Ok(value)
}

fn set_default(ctx: &Ctx, token: &str) -> CliResult<Value> {
    let game = model::find_game(token)?;
    if game.status != "ok" {
        return Err(CliError::conflict(format!(
            "该版本当前状态为「{}」，设为默认会导致启动失败",
            status_label(&game.status)
        ))
        .with_hint("先修好游戏目录（`mcdve game refresh` 复查）"));
    }

    let value = core_api::call(
        "game.setDefault",
        core_api::params(&[("id", json!(game.id))]),
    )?;
    ctx.out.status(
        Status::Ok,
        "默认游戏已更新",
        &format!("Minecraft {}", game.version),
    );
    Ok(value)
}

fn refresh(ctx: &Ctx) -> CliResult<Value> {
    let value = core_api::call("game.refresh", Value::Null)?;
    let games: Vec<model::Game> = serde_json::from_value(value.clone())?;

    let ok = games.iter().filter(|g| g.status == "ok").count();
    let bad = games.len() - ok;
    ctx.out.status(
        Status::Ok,
        "完整性检查完成",
        &format!("{} 个可用，{} 个异常", ok, bad),
    );
    for game in games.iter().filter(|g| g.status != "ok") {
        ctx.out.status(
            Status::Warn,
            &format!("Minecraft {}", game.version),
            &format!("{}（{}）", status_label(&game.status), game.path),
        );
    }

    Ok(json!({ "games": games }))
}

fn open(ctx: &Ctx, token: &str) -> CliResult<Value> {
    let game = model::find_game(token)?;
    let dir = PathBuf::from(&game.path);
    if !dir.is_dir() {
        return Err(CliError::not_found(format!(
            "游戏目录不存在：{}",
            dir.display()
        )));
    }
    crate::shell::open_directory(&dir)?;
    ctx.out.status(Status::Ok, "已打开目录", &game.path);
    Ok(json!({ "path": game.path }))
}
