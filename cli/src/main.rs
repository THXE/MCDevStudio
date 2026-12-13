//! MCDevStudio CLI 入口。
//!
//! 产品定位见 `docs/external/CLI-PRD.md`：这是与 Desktop **平级的第二个产品
//! 入口**，不依赖 Electron / Node，业务能力全部来自共享内核 `mcdev-core`。
//!
//! 本文件只做四件事：解析参数 → 决定输出形态 → 装好通知汇聚点 → 分发。
//! 任何业务判断都不在这里，也不在命令层（`cmds/`）。

mod cmds;
mod core_api;
mod decode;
mod error;
mod host;
mod model;
mod out;
mod prompt;
mod shell;
mod tasks;
mod winproc;

use clap::{CommandFactory, FromArgMatches, Parser, Subcommand, ValueEnum};
use error::CliResult;
use out::{Format, Notifier, Out};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Parser)]
#[command(
    name = "mcdve",
    version,
    about = "MCDevStudio 命令行工具：Minecraft 网易版 Addon 开发",
    long_about = "与 MCDevStudio Desktop 共享业务内核与数据目录（默认 %LOCALAPPDATA%\\MCDevStudio）。\n\
                  所有命令支持 --format json，用于脚本与 Desktop 调用。",
    disable_help_subcommand = true,
    // 全局 -V 会被复制到每个子命令上，子命令必须也有 version 才不会触发
    // clap 的 debug_assert（「ArgAction::Version 缺少 Command::version」）
    propagate_version = true,
    disable_help_flag = true,
    disable_version_flag = true,
    arg_required_else_help = true,
    subcommand_help_heading = "命令",
    next_help_heading = "选项",
    help_template = "{about-with-newline}\n{usage-heading} {usage}\n\n{all-args}{after-help}"
)]
struct Cli {
    /// 指定 MCDevStudio 数据目录（缺省 %LOCALAPPDATA%\MCDevStudio）
    #[arg(long, global = true, value_name = "PATH")]
    data_dir: Option<PathBuf>,

    /// 输出格式：human / json
    #[arg(long, global = true, value_name = "FORMAT", default_value = "human")]
    format: OutputFormat,

    /// 禁用终端颜色
    #[arg(long, global = true)]
    no_color: bool,

    /// 输出详细日志到 stderr
    #[arg(long, global = true)]
    verbose: bool,

    /// 减少非必要输出
    #[arg(long, global = true)]
    quiet: bool,

    /// 对危险操作跳过交互确认（脚本必须显式加）
    #[arg(long, short = 'y', global = true)]
    yes: bool,

    // 显式给 `id`：全局参数会被复制到每个子命令上，若沿用默认 id（help /
    // version），就会和子命令里的同名位置参数（如 `game info <VERSION>`）
    // 撞 id，clap 取参时按第一个定义的类型 downcast，直接 panic。
    /// 显示帮助信息
    #[arg(
        long = "help",
        short = 'h',
        id = "global-help",
        global = true,
        action = clap::ArgAction::Help
    )]
    help: Option<bool>,

    /// 显示版本
    #[arg(
        long = "version",
        short = 'V',
        id = "global-version",
        global = true,
        action = clap::ArgAction::Version
    )]
    version: Option<bool>,

    #[command(subcommand)]
    command: Command,
}

#[derive(ValueEnum, Clone, Copy, PartialEq, Eq)]
enum OutputFormat {
    Human,
    Json,
}

#[derive(Subcommand)]
enum Command {
    /// 项目管理：列出 / 创建 / 导入 / 导出 / 移除
    #[command(subcommand)]
    Project(cmds::project::ProjectCmd),

    /// 游戏环境管理：导入 / 列表 / 默认版本 / 完整性
    #[command(subcommand)]
    Game(cmds::game::GameCmd),

    /// 世界管理：项目关联的测试世界
    #[command(subcommand)]
    World(cmds::world::WorldCmd),

    /// 开发与测试：启动测试 / 状态 / 日志 / 热重载
    #[command(subcommand)]
    Dev(cmds::dev::DevCmd),

    /// 配置管理：查看 / 修改 / 重置
    #[command(subcommand)]
    Config(cmds::config::ConfigCmd),

    /// 账号管理：状态 / 登录 / 退出
    #[command(subcommand)]
    Auth(cmds::auth::AuthCmd),

    /// 模板管理：列出 / 查看 / 安装 / 移除
    #[command(subcommand)]
    Template(cmds::template::TemplateCmd),

    /// 环境诊断
    Doctor,

    /// 内部：测试会话宿主（由 `dev test` 拉起，不要手动调用）
    #[command(name = "__session-host", hide = true)]
    SessionHost {
        #[arg(long, value_name = "DIR")]
        task_dir: PathBuf,
    },
}

fn main() {
    // 前台开测要能优雅停止游戏：默认的 Ctrl+C 会直接杀本进程，
    // 游戏子进程就变成孤儿。装有处理器后由命令循环自己决定怎么收尾。
    winproc::install_ctrl_c_handler();

    let argv: Vec<String> = std::env::args().collect();
    let wants_json = argv.iter().any(|arg| arg == "--format=json")
        || argv
            .windows(2)
            .any(|pair| pair[0] == "--format" && pair[1] == "json");

    let cli = match parse_cli(&argv) {
        Ok(cli) => cli,
        Err(err) => {
            use clap::error::ErrorKind;
            let success = matches!(
                err.kind(),
                ErrorKind::DisplayHelp
                    | ErrorKind::DisplayVersion
                    | ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
            );

            if success {
                let _ = err.print();
                std::process::exit(0);
            }

            let explained = explain_parse_error(&err);

            if wants_json {
                // 参数错误也必须是合法的 JSON 协议输出（PRD 15.2）
                println!(
                    "{}",
                    json!({
                        "success": false,
                        "data": Value::Null,
                        "error": {
                            "code": "INVALID_ARGUMENT",
                            "message": explained,
                        },
                    })
                );
            } else {
                eprintln!("错误：{}", explained);
                eprintln!("提示：用 `mcdve <命令> --help` 查看用法。");
            }
            std::process::exit(error::EXIT_USAGE);
        }
    };

    // ── 数据目录：必须在任何业务调用之前装好 ──
    if let Some(dir) = &cli.data_dir {
        let resolved = match cmds::project::absolute(dir) {
            Ok(path) => path,
            Err(err) => {
                eprintln!("错误：{}", err.message);
                std::process::exit(err.exit);
            }
        };
        mcdev_core::data::config::set_data_root_override(Some(resolved));
    }

    let data_root = match core_api::data_root() {
        Ok(root) => root,
        Err(err) => {
            eprintln!("错误：{}", err.message);
            std::process::exit(err.exit);
        }
    };

    // 内部宿主：没有 stdout（父进程置空），走文件协议
    if let Command::SessionHost { task_dir } = &cli.command {
        std::process::exit(host::run(task_dir.clone()));
    }

    let format = match cli.format {
        OutputFormat::Human => Format::Human,
        OutputFormat::Json => Format::Json,
    };
    let color = !cli.no_color && std::io::stdout().is_terminal();
    let out = Out::new(format, color, cli.quiet, cli.verbose);

    // 通知汇聚点：导出/校验的进度从这里分流，绝不写进 stdout 的 JSON 协议
    let notifier = Arc::new(Notifier::new(&out));
    let sink = notifier.clone();
    mcdev_core::set_notify_sink(Some(Arc::new(move |method: &str, params: &Value| {
        sink.handle(method, params)
    })));

    // --verbose 必须真的有点东西可看：排「CLI 与 Desktop 读到的数据是否同一份」
    // 这类问题时，第一个要看的就是数据根目录与输出形态
    out.verbose(&format!("数据目录：{}", data_root.display()));
    out.verbose(&format!(
        "输出格式：{} ｜ 颜色：{} ｜ 确认：{}",
        if out.is_json() { "json" } else { "human" },
        if color { "开" } else { "关" },
        if cli.yes { "已跳过" } else { "交互" }
    ));
    out.verbose(&format!(
        "CLI 版本 {} ｜ 内核版本 {}",
        env!("CARGO_PKG_VERSION"),
        mcdev_core_version()
    ));

    let ctx = cmds::Ctx {
        out,
        assume_yes: cli.yes,
        data_root,
        notifier,
    };

    match dispatch(&cli, &ctx) {
        Ok(data) => {
            ctx.out.ok(data);
            std::process::exit(0);
        }
        Err(err) => {
            let code = ctx.out.fail(&err);
            std::process::exit(code);
        }
    }
}

/// 解析参数，并把 clap 自带的两处英文文案换成中文。
///
/// clap 的内置 `--help` / `--version` 参数文案是写死的英文（"Print help"），
/// 只能在 `Command` 上改，而 derive 的 `try_parse` 不暴露这一步，故手动走
/// `command()` → `try_get_matches_from` → `from_arg_matches`。
fn parse_cli(argv: &[String]) -> Result<Cli, clap::Error> {
    let matches = localize(Cli::command()).try_get_matches_from(argv)?;
    Cli::from_arg_matches(&matches)
}

/// 内核版本号（`mcdev-core` 的版本，用于排查 CLI/内核不匹配）
fn mcdev_core_version() -> &'static str {
    // 内核把版本写在 route 的 core.status 里，但那是运行时取值；
    // 这里只关心「编译进二进制的版本」，直接问内核 crate 的常量
    mcdev_core::VERSION
}

/// 把帮助文案的固定前缀翻成中文，并**递归作用到每一层子命令**。
///
/// clap 的 `help_template` / `next_help_heading` 都是「每个 Command 一份」的
/// 设置，不会自动下发给子命令；只在顶层设一次，`mcdve project create --help`
/// 里出现的仍是 "Usage:" / "Options:"。
fn localize(command: clap::Command) -> clap::Command {
    let names: Vec<String> = command
        .get_subcommands()
        .map(|sub| sub.get_name().to_string())
        .collect();

    let mut command = command
        .help_template("用法: {usage}\n\n{all-args}{after-help}")
        .next_help_heading("选项")
        .subcommand_help_heading("命令")
        // 参数是在 derive 展开时就注册好的，`next_help_heading` 只影响其后
        // 新加的参数，所以既有参数要显式补标题；位置参数没有标题栏，跳过。
        .mut_args(|arg| {
            if arg.is_positional() {
                arg.help_heading("参数")
            } else {
                arg.help_heading("选项")
            }
        });

    for name in names {
        command = command.mut_subcommand(name, |sub| localize(sub));
    }
    command
}

/// 把 clap 的英文解析错误翻成一句中文。
///
/// clap 自己的输出是「error: unexpected argument '--x' found + Usage: ...」，
/// 与整个软件的中文界面不一致；JSON 协议里塞多行英文更不合适。这里只翻译
/// 常见几类，其余回退到 clap 的原文（至少不会丢信息）。
fn explain_parse_error(err: &clap::Error) -> String {
    use clap::error::{ContextKind, ContextValue, ErrorKind};

    let context_arg = |kind: ContextKind| -> Option<String> {
        err.context()
            .find(|(key, _)| *key == kind)
            .and_then(|(_, value)| match value {
                ContextValue::String(text) => Some(text.clone()),
                ContextValue::Strings(list) => Some(list.join("、")),
                _ => None,
            })
    };

    match err.kind() {
        ErrorKind::UnknownArgument => match context_arg(ContextKind::InvalidArg) {
            Some(arg) => format!("未知参数：{}", arg),
            None => "存在未知参数".to_string(),
        },
        ErrorKind::InvalidSubcommand => match context_arg(ContextKind::InvalidSubcommand) {
            Some(name) => format!("未知子命令：{}", name),
            None => "未知子命令".to_string(),
        },
        ErrorKind::MissingRequiredArgument | ErrorKind::MissingSubcommand => {
            format!("缺少必需参数：{}", context_arg(ContextKind::InvalidArg).unwrap_or_default())
        }
        ErrorKind::InvalidValue => {
            let value = context_arg(ContextKind::InvalidValue).unwrap_or_default();
            let valid = context_arg(ContextKind::ValidValue).unwrap_or_default();
            if valid.is_empty() {
                format!("参数取值不合法：{}", value)
            } else {
                format!("参数取值不合法：{}（可用 {}）", value, valid)
            }
        }
        ErrorKind::TooManyValues | ErrorKind::TooFewValues => "参数个数不正确".to_string(),
        _ => err.to_string().trim().to_string(),
    }
}

fn dispatch(cli: &Cli, ctx: &cmds::Ctx) -> CliResult<Value> {
    match &cli.command {
        Command::Project(cmd) => cmds::project::run(ctx, cmd),
        Command::Game(cmd) => cmds::game::run(ctx, cmd),
        Command::World(cmd) => cmds::world::run(ctx, cmd),
        Command::Dev(cmd) => cmds::dev::run(ctx, cmd),
        Command::Config(cmd) => cmds::config::run(ctx, cmd),
        Command::Auth(cmd) => cmds::auth::run(ctx, cmd),
        Command::Template(cmd) => cmds::template::run(ctx, cmd),
        Command::Doctor => cmds::doctor::run(ctx),
        // 在上面的 main 里已提前处理（没有 stdout 可用）
        Command::SessionHost { .. } => Ok(Value::Null),
    }
}

/// `IsTerminal` 通过 trait 提供，Rust 标准库自带，无需外部 crate
use std::io::IsTerminal;
