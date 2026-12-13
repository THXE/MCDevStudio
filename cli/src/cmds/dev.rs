//! `mcdve dev …`：开发测试（CLI-PRD 第 8 章）。
//!
//! 会话由独立宿主进程持有（见 `host.rs`），命令本身只做三件事：
//! 解析参数 → 拉宿主 → （前台模式）跟着日志文件看。
//!
//! 这样 `dev test` / `dev status` / `dev logs` / `dev stop` 四个命令读的是
//! **同一份落盘状态**，不存在「前台模式查不到、后台模式查得到」的分裂。

use crate::cmds::Ctx;
use crate::core_api;
use crate::decode;
use crate::error::{CliError, CliResult};
use crate::model;
use crate::out::Status;
use crate::tasks::{self, Task, TaskRequest, TaskState};
use crate::winproc;
use clap::Subcommand;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant};

/// 日志轮询间隔
const TAIL_TICK: Duration = Duration::from_millis(150);
/// 等宿主写出身份信息的宽限时间（内核要注入包、绑端口，实测均在秒级）
const START_TIMEOUT: Duration = Duration::from_secs(40);
/// 等宿主退出的宽限时间
const STOP_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Subcommand)]
pub enum DevCmd {
    /// 启动项目开发测试
    Test {
        /// 项目 id / 目录名 / 显示名
        #[arg(value_name = "PROJECT")]
        project: String,
        /// 指定游戏版本
        #[arg(long, value_name = "VERSION")]
        game: Option<String>,
        /// 指定测试世界（world 标识或名称）
        #[arg(long, value_name = "WORLD")]
        world: Option<String>,
        /// 玩家名称
        #[arg(long, value_name = "NAME")]
        player: Option<String>,
        /// 渲染引擎：opengl / renderdragon
        #[arg(long, value_name = "ENGINE")]
        renderer: Option<String>,
        /// 皮肤：steve / alex
        #[arg(long, value_name = "SKIN")]
        skin: Option<String>,
        /// 一起加载的其它项目（可重复）
        #[arg(long = "mod", value_name = "PROJECT")]
        mods: Vec<String>,
        /// 后台运行：拉起后立即返回（--format json 时自动采用）
        #[arg(long)]
        background: bool,
    },
    /// 查看测试任务状态
    Status,
    /// 查看测试日志
    Logs {
        /// 任务 id（缺省取正在运行或最近一次任务）
        #[arg(long, value_name = "TASK")]
        task: Option<String>,
        /// 持续跟踪日志
        #[arg(long, short)]
        follow: bool,
        /// 读取最后多少行（非跟踪模式）
        #[arg(long, value_name = "N", default_value_t = 200)]
        limit: usize,
    },
    /// 停止测试任务
    Stop {
        #[arg(long, value_name = "TASK")]
        task: Option<String>,
    },
    /// 触发游戏内热重载
    Reload {
        /// 任务 id（缺省取正在运行的任务）
        #[arg(long, value_name = "TASK")]
        task: Option<String>,
    },
}

pub fn run(ctx: &Ctx, cmd: &DevCmd) -> CliResult<Value> {
    match cmd {
        DevCmd::Test {
            project,
            game,
            world,
            player,
            renderer,
            skin,
            mods,
            background,
        } => test(
            ctx,
            project,
            game.clone(),
            world.clone(),
            player.clone(),
            renderer.clone(),
            skin.clone(),
            mods.clone(),
            *background,
        ),
        DevCmd::Status => status(ctx),
        DevCmd::Logs {
            task,
            follow,
            limit,
        } => logs(ctx, task.clone(), *follow, *limit),
        DevCmd::Stop { task } => stop(ctx, task.clone()),
        DevCmd::Reload { task } => reload(ctx, task.clone()),
    }
}

/* ────────────────────────── dev test ────────────────────────── */

#[allow(clippy::too_many_arguments)]
fn test(
    ctx: &Ctx,
    project_token: &str,
    game_token: Option<String>,
    world_token: Option<String>,
    player: Option<String>,
    renderer: Option<String>,
    skin: Option<String>,
    mods: Vec<String>,
    background: bool,
) -> CliResult<Value> {
    let project = model::find_project(project_token)?;
    let config = model::config()?;

    ensure_no_running_task(ctx, &project.id)?;

    // ── 游戏版本：显式参数 → 项目绑定 → 全局默认 ──
    let game = model::resolve_game_for_project(&project, game_token.as_deref(), &config)?;
    if game.status != "ok" {
        return Err(CliError::conflict(format!(
            "游戏版本 {} 当前不可用（{}）",
            game.version, game.status
        ))
        .with_hint("用 `mcdve game refresh` 复查，或重新导入该版本"));
    }

    // ── 渲染引擎：显式参数 → 全局默认 ──
    //
    // 两者的失败策略**不同**：
    // - 显式 `--renderer` 不被支持 → 报错。用户明确要的东西给不了，不能偷偷换。
    // - 全局默认不被支持 → 退回该环境支持的那个并提示。默认值表达的只是
    //   「我通常用这个」，不该让换了个游戏就完全没法开测（Desktop 的弹窗同理：
    //   选择器只列当前环境支持的引擎）。
    let explicit_renderer = renderer.is_some();
    let wanted = match renderer.as_deref() {
        Some(text) => decode::renderer(text)?,
        None => config.default_renderer,
    };
    let supported = |code: u8| game.engines.iter().any(|e| e == decode::renderer_key(code));
    let renderer_code = if supported(wanted) {
        wanted
    } else if explicit_renderer {
        return Err(CliError::usage(format!(
            "该游戏环境不支持 {}（仅支持 {}）",
            decode::renderer_label(wanted),
            game.engines.join("、")
        )));
    } else {
        let fallback = [0u8, 1u8]
            .into_iter()
            .find(|code| supported(*code))
            .ok_or_else(|| {
                CliError::conflict(format!(
                    "游戏环境 {} 没有可用的渲染引擎",
                    game.version
                ))
            })?;
        ctx.out.warn(&format!(
            "默认渲染引擎 {} 在该环境不可用，本次改用 {}",
            decode::renderer_label(wanted),
            decode::renderer_label(fallback)
        ));
        fallback
    };

    let skin_name = match skin.as_deref() {
        Some(text) => decode::skin(text)?,
        None => {
            if config.default_skin.is_empty() {
                "steve".to_string()
            } else {
                config.default_skin.clone()
            }
        }
    };

    let player_name = player
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Developer".to_string());

    // ── 世界：显式参数 → 项目最近世界 → 自动登记一个新的 ──
    let (level_id, world_options) = resolve_world(ctx, &project, world_token.as_deref())?;

    // ── 其它项目 ──
    let mut mod_ids = Vec::new();
    for token in mods {
        mod_ids.push(model::find_project(&token)?.id);
    }

    // ── 交给宿主 ──
    let (task_id, dir) = tasks::create_task_dir()?;
    let request = TaskRequest {
        project_id: project.id.clone(),
        game_id: game.id.clone(),
        level_id: level_id.clone(),
        player_name: player_name.clone(),
        renderer: renderer_code,
        skin: skin_name.clone(),
        world_options,
        mod_project_ids: mod_ids,
    };
    tasks::write_json(&dir.join(tasks::REQUEST_FILE), &request)?;

    if let Err(error) = spawn_host(ctx, &dir) {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(error);
    }

    let task = wait_host_start(&dir)?;

    let summary = json!({
        "taskId": task_id,
        "pid": task.host.as_ref().map(|h| h.pid).unwrap_or_default(),
        "project": project.display_name,
        "projectId": project.id,
        "game": game.version,
        "gameId": game.id,
        "levelId": level_id,
        "player": player_name,
        "renderer": decode::renderer_label(renderer_code),
        "skin": skin_name,
        "log": task.log_path().to_string_lossy(),
        "background": background || ctx.out.is_json(),
    });

    // JSON 模式的消费者要的是「已启动」这个事实与任务标识，不是一串日志流；
    // 因此 json 一律按后台语义立即返回，行为可预期。
    if background || ctx.out.is_json() {
        ctx.out.head("测试已启动");
        ctx.out.blank();
        ctx.out.kv("任务", &task_id);
        ctx.out
            .kv("PID", &task.host.as_ref().map(|h| h.pid.to_string()).unwrap_or_default());
        ctx.out.kv("项目", &project.display_name);
        ctx.out.kv("游戏", &game.version);
        ctx.out.kv("世界", &level_id);
        ctx.out
            .kv("日志", &task.log_path().to_string_lossy());
        ctx.out.done("用 `mcdve dev logs --follow` 跟踪日志，`mcdve dev stop` 停止。");
        return Ok(summary);
    }

    tail_foreground(ctx, &task, summary)
}

/// 解析本次要用的世界与首启参数。
///
/// 返回 `(levelId, options)`；`options` 只在存档**还没有生成**时下发——
/// 已生成的存档由游戏自己持有世界参数，再下发只会覆盖 cppconfig 里的同一份数据。
fn resolve_world(
    ctx: &Ctx,
    project: &model::Project,
    token: Option<&str>,
) -> CliResult<(String, Option<Value>)> {
    if let Some(token) = token {
        let found = model::find_world(&project.id, token)?;
        let options = if found.exists {
            None
        } else {
            found.world.options.clone()
        };
        return Ok((found.world.level_id, options));
    }

    if let Some(last) = project.last_world_id.as_deref() {
        if let Ok(found) = model::find_world(&project.id, last) {
            let options = if found.exists {
                None
            } else {
                found.world.options.clone()
            };
            return Ok((found.world.level_id, options));
        }
    }

    // 项目下已有世界且没有任何「最近世界」记录：取第一个，避免每次都新建
    let existing = model::project_worlds(&project.id)?;
    if let Some(found) = existing.first() {
        let options = if found.exists {
            None
        } else {
            found.world.options.clone()
        };
        return Ok((found.world.level_id.clone(), options));
    }

    // 一个都没有：自动登记一个（PRD 7.1 —— 新世界必须属于创建它的项目）
    let name = format!("{}开发测试", project.display_name);
    let options = json!({
        "name": name,
        "seed": "",
        "gameType": 1,
        "difficulty": 2,
        "permissionLevel": 1,
        "cheat": true,
        "worldType": 1,
        "startWithMap": false,
        "bonusItems": false,
        "keepInventory": false,
    });

    let record = core_api::call(
        "world.create",
        core_api::params(&[
            ("projectId", json!(project.id)),
            ("displayName", json!(name)),
            ("options", options.clone()),
        ]),
    )?;
    let world: model::World = serde_json::from_value(record)?;

    let _ = core_api::call(
        "project.update",
        core_api::params(&[
            ("id", json!(project.id)),
            ("lastWorldId", json!(world.level_id)),
        ]),
    );

    ctx.out.note(&format!(
        "已自动登记测试世界「{}」（{}），首次启动时由游戏生成存档。",
        world.display_name, world.level_id
    ));

    Ok((world.level_id, Some(options)))
}

/// 同一数据目录下只允许一个 CLI 测试任务。
///
/// 内核的运行态互斥是**进程内**的（每个宿主一个进程），所以跨进程互斥必须
/// 靠任务表来判。Desktop 与 CLI 之间仍无共同锁——这与「两个 Desktop 实例」
/// 的现状一致，属于已知边界。
fn ensure_no_running_task(ctx: &Ctx, project_id: &str) -> CliResult<()> {
    let _ = ctx;
    for task in tasks::read_all()? {
        if task.state() == TaskState::Running {
            return Err(CliError::conflict(format!(
                "已有测试在运行（任务 {}，项目 {}，PID {}）",
                task.id,
                non_empty(task.project_id(), "未知"),
                task.host.as_ref().map(|h| h.pid).unwrap_or_default()
            ))
            .with_hint(format!(
                "先运行 `mcdve dev stop --task {}`，或等待游戏退出",
                task.id
            )));
        }
    }
    let _ = project_id;
    Ok(())
}

fn non_empty<'a>(text: &'a str, fallback: &'a str) -> &'a str {
    if text.is_empty() {
        fallback
    } else {
        text
    }
}

fn spawn_host(ctx: &Ctx, dir: &Path) -> CliResult<()> {
    use std::process::{Command, Stdio};

    let exe = std::env::current_exe()
        .map_err(|err| CliError::launch(format!("无法定位 mcdve 自身路径：{}", err)))?;

    let mut command = Command::new(&exe);
    // 显式下发数据目录：宿主与父进程必须看同一份任务表/注册表，
    // 不能依赖两边环境变量恰好一致
    command
        .arg("--data-dir")
        .arg(&ctx.data_root)
        .arg("__session-host")
        .arg("--task-dir")
        .arg(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(winproc::detach_flag());
    }

    // 清掉标准句柄的继承位再 spawn：否则宿主会漏到父进程的 stdout 管道上，
    // `out=$(mcdve dev test --background)` / `mcdve … | 脚本` 会一直等到游戏退出
    let _guard = winproc::StdioInheritGuard::block();

    command
        .spawn()
        .map(|_child| ())
        .map_err(|err| CliError::launch(format!("无法启动测试宿主进程：{}", err)))
}

fn wait_host_start(dir: &Path) -> CliResult<Task> {
    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        let task = tasks::read_task(dir);

        if task.host.is_some() {
            return Ok(task);
        }

        if let Some(result) = &task.result {
            let message = if result.message.is_empty() {
                "测试启动失败".to_string()
            } else {
                result.message.clone()
            };
            return Err(CliError::launch(message).with_hint(format!(
                "日志：{}",
                dir.join(tasks::LOG_FILE).display()
            )));
        }

        if Instant::now() > deadline {
            return Err(CliError::launch("等待测试宿主启动超时").with_hint(format!(
                "检查日志：{}",
                dir.join(tasks::LOG_FILE).display()
            )));
        }

        std::thread::sleep(Duration::from_millis(100));
    }
}

/* ────────────────────────── 前台跟踪 ────────────────────────── */

fn tail_foreground(ctx: &Ctx, task: &Task, summary: Value) -> CliResult<Value> {
    let log_path = task.log_path();
    let mut file = open_with_retry(&log_path)?;
    let mut offset = 0u64;

    ctx.out.head(&format!(
        "启动测试：{} / Minecraft {}",
        summary
            .get("project")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        summary
            .get("game")
            .and_then(Value::as_str)
            .unwrap_or_default()
    ));
    ctx.out.line(&format!(
        "任务 {} · PID {} · 世界 {}",
        summary
            .get("taskId")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        summary
            .get("pid")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        summary
            .get("levelId")
            .and_then(Value::as_str)
            .unwrap_or_default()
    ));
    ctx.out.done("按 Ctrl+C 请求停止测试。");
    ctx.out.blank();

    let mut stop_requested: Option<Instant> = None;

    loop {
        offset = pump(&mut file, offset)?;

        if winproc::ctrl_c_pressed() && stop_requested.is_none() {
            stop_requested = Some(Instant::now());
            tasks::request_stop(&task.dir)?;
            ctx.out.blank();
            ctx.out.note("正在停止测试 …（再按 Ctrl+C 强制中断本命令）");
        }

        // 停止请求发出去后宿主不响应（游戏卡死）时不能无限等：
        // 前台命令总得能退出，用户还能再按一次 Ctrl+C 强杀。
        if let Some(at) = stop_requested {
            if at.elapsed() > STOP_TIMEOUT {
                return Err(CliError::io(format!(
                    "已请求停止，但测试任务 {} 在 {} 秒内没有退出",
                    task.id,
                    STOP_TIMEOUT.as_secs()
                ))
                .with_hint("可在 Desktop 的测试日志窗确认状态，或手动结束游戏进程"));
            }
            if winproc::ctrl_c_pressed() && at.elapsed() > Duration::from_secs(2) {
                // 第二次 Ctrl+C：按取消处理，尽快退出
                return Err(CliError::cancelled("已强制中断本命令（游戏可能仍在运行）"));
            }
        }

        let result = tasks::read_json::<tasks::TaskResult>(&task.dir.join(tasks::RESULT_FILE));
        if let Some(result) = result {
            // 宿主先把日志写完再写终态，所以这里再收一次 ensure 无遗漏
            let _ = pump(&mut file, offset);
            ctx.out.blank();
            return finish(ctx, task, &result, summary);
        }

        std::thread::sleep(TAIL_TICK);
    }
}

fn finish(
    ctx: &Ctx,
    task: &Task,
    result: &tasks::TaskResult,
    mut summary: Value,
) -> CliResult<Value> {
    if let Some(obj) = summary.as_object_mut() {
        obj.insert("status".to_string(), json!(result.status));
        obj.insert("endedAt".to_string(), json!(result.ended_at));
    }

    match result.status.as_str() {
        "stopped" => {
            ctx.out.status(Status::Ok, "测试已停止", "");
            Err(CliError::cancelled("测试已被用户停止"))
        }
        "failed" => {
            ctx.out.status(Status::Warn, "测试启动失败", &result.message);
            Err(CliError::launch(if result.message.is_empty() {
                "测试启动失败".to_string()
            } else {
                result.message.clone()
            }))
        }
        _ => {
            ctx.out.status(Status::Ok, "游戏已退出", "");
            let _ = task;
            Ok(summary)
        }
    }
}

fn open_with_retry(path: &Path) -> CliResult<File> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match File::open(path) {
            Ok(file) => return Ok(file),
            Err(err) if Instant::now() < deadline => {
                let _ = err;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(err) => {
                return Err(CliError::io(format!(
                    "无法读取日志文件 {}：{}",
                    path.display(),
                    err
                )))
            }
        }
    }
}

/// 把新增日志写进 stdout，返回新的偏移量
fn pump(file: &mut File, offset: u64) -> CliResult<u64> {
    file.seek(SeekFrom::Start(offset))?;
    let mut buffer = Vec::new();
    let read = file.read_to_end(&mut buffer)?;
    if read == 0 {
        return Ok(offset);
    }

    // 半行保护：宿主按行写，但读的时候可能正好落在行中间
    let text = String::from_utf8_lossy(&buffer);
    let cut = match text.rfind('\n') {
        Some(index) => index + 1,
        None => 0,
    };
    if cut > 0 {
        print!("{}", &text[..cut]);
        use std::io::Write;
        let _ = std::io::stdout().flush();
    }

    Ok(offset + cut as u64)
}

/* ────────────────────────── dev status ────────────────────────── */

fn status(ctx: &Ctx) -> CliResult<Value> {
    let all = tasks::read_all()?;

    if all.is_empty() {
        ctx.out.line("没有测试任务。");
        return Ok(json!({ "tasks": [] }));
    }

    let projects = model::projects().unwrap_or_default();
    let rows: Vec<Vec<String>> = all
        .iter()
        .map(|task| {
            let state = effective_state(task);
            let project_name = projects
                .iter()
                .find(|p| p.id == task.project_id())
                .map(|p| p.display_name.clone())
                .unwrap_or_else(|| non_empty(task.project_id(), "-").to_string());

            vec![
                task.id.clone(),
                project_name,
                non_empty(task.game_id(), "-").to_string(),
                state.label().to_string(),
                task.host
                    .as_ref()
                    .map(|h| h.pid.to_string())
                    .unwrap_or_else(|| "-".to_string()),
                task.host
                    .as_ref()
                    .map(|h| h.started_at.clone())
                    .unwrap_or_default(),
            ]
        })
        .collect();

    ctx.out
        .table(&["任务", "项目", "游戏", "状态", "PID", "开始时间"], &rows);

    let tasks_json: Vec<Value> = all
        .iter()
        .map(|task| {
            json!({
                "taskId": task.id,
                "state": effective_state(task).as_str(),
                "projectId": task.project_id(),
                "gameId": task.game_id(),
                "levelId": task.level_id(),
                "pid": task.host.as_ref().map(|h| h.pid),
                "startedAt": task.host.as_ref().map(|h| h.started_at.clone()),
                "endedAt": task.result.as_ref().map(|r| r.ended_at.clone()),
                "log": task.log_path().to_string_lossy(),
            })
        })
        .collect();

    Ok(json!({ "tasks": tasks_json }))
}

/// 「启动中」超过宽限期仍没有身份信息 = 宿主根本没起来
fn effective_state(task: &Task) -> TaskState {
    let state = task.state();
    if state == TaskState::Starting && tasks::dir_age_secs(&task.dir) > 60 {
        return TaskState::Lost;
    }
    state
}

/* ────────────────────────── dev logs ────────────────────────── */

fn logs(ctx: &Ctx, task_id: Option<String>, follow: bool, limit: usize) -> CliResult<Value> {
    let task = tasks::pick(task_id.as_deref())?;
    let path = task.log_path();

    if !path.is_file() {
        return Err(CliError::not_found(format!(
            "任务 {} 还没有可读取的日志",
            task.id
        ))
        .with_hint("等游戏启动完成后再试"));
    }

    if !follow {
        let lines = read_tail(&path, limit)?;
        for line in &lines {
            ctx.out.line(line);
        }
        return Ok(json!({
            "taskId": task.id,
            "path": path.to_string_lossy(),
            "lines": lines,
        }));
    }

    // 跟踪：从文件头开始打印，直到任务终态且没有新内容
    let mut file = open_with_retry(&path)?;
    let mut offset = 0u64;
    let mut idle_ticks = 0;

    loop {
        let before = offset;
        offset = pump(&mut file, offset)?;
        idle_ticks = if offset == before { idle_ticks + 1 } else { 0 };

        if winproc::ctrl_c_pressed() {
            return Ok(json!({
                "taskId": task.id,
                "path": path.to_string_lossy(),
                "followed": true,
                "interrupted": true,
            }));
        }

        let finished = task.dir.join(tasks::RESULT_FILE).is_file();
        if finished && idle_ticks >= 4 {
            let _ = pump(&mut file, offset);
            return Ok(json!({
                "taskId": task.id,
                "path": path.to_string_lossy(),
                "followed": true,
                "state": effective_state(&tasks::read_task(&task.dir)).as_str(),
            }));
        }

        std::thread::sleep(TAIL_TICK);
    }
}

/// 读最后 `limit` 行；最多读文件尾部 2 MB，避免把巨大日志整份吃进内存
fn read_tail(path: &Path, limit: usize) -> CliResult<Vec<String>> {
    const MAX_BYTES: u64 = 2 * 1024 * 1024;

    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let start = size.saturating_sub(MAX_BYTES);
    file.seek(SeekFrom::Start(start))?;

    let mut buffer = String::new();
    file.read_to_string(&mut buffer)?;

    let mut lines: Vec<String> = buffer.lines().map(str::to_string).collect();
    if start > 0 && !lines.is_empty() {
        // 第一行可能是被截断的半行
        lines.remove(0);
    }
    if lines.len() > limit {
        lines = lines.split_off(lines.len() - limit);
    }
    Ok(lines)
}

/* ────────────────────────── dev stop ────────────────────────── */

fn stop(ctx: &Ctx, task_id: Option<String>) -> CliResult<Value> {
    let task = tasks::pick(task_id.as_deref())?;
    let state = effective_state(&task);

    if state != TaskState::Running {
        return Err(CliError::conflict(format!(
            "任务 {} 当前状态是「{}」，没有在运行",
            task.id,
            state.label()
        )));
    }

    tasks::request_stop(&task.dir)?;
    ctx.out
        .note(&format!("已请求停止任务 {}，等待游戏退出 …", task.id));

    let deadline = Instant::now() + STOP_TIMEOUT;
    while Instant::now() < deadline {
        let current = tasks::read_task(&task.dir);
        if let Some(result) = &current.result {
            ctx.out
                .status(Status::Ok, "测试已停止", &task.id);
            return Ok(json!({
                "taskId": task.id,
                "state": result.status,
                "endedAt": result.ended_at,
            }));
        }
        std::thread::sleep(Duration::from_millis(200));
    }

    Err(CliError::io(format!(
        "任务 {} 未在 {} 秒内退出",
        task.id,
        STOP_TIMEOUT.as_secs()
    ))
    .with_hint("可在 Desktop 的测试日志窗确认状态，或手动结束游戏进程"))
}

/* ────────────────────────── dev reload ────────────────────────── */

/// 触发热重载：向**本任务自己的**游戏窗口投递一次热重载按键。
///
/// ## 为什么这么做
///
/// 重载必须发生在游戏主线程：真正的执行体是辅助行为包里的客户端系统
/// （监听 `OnKeyPressInGame` → 调 `common.utils.xupdate`）。内核在另一个进程，
/// 拿不到 `xupdate`，所以**没有任何"直接调用重载"的办法**。
///
/// 能做的只有两条：往游戏窗口投递按键（本实现），或在游戏内 Python 与内核之间
/// 加一条控制通道（需改辅助包，且验证依赖实机）。这里选前者：
///
/// - 不改游戏内代码，今天的辅助包就能用；
/// - 参考项目 MCDK 的 UI 热重载同样用 `PostMessageW` 模拟按键，是已被验证的做法。
///
/// ## 安全边界（PRD 8.9「不得错误地向其他无关游戏进程发送操作」）
///
/// 目标窗口**只按本任务的 `gamePid` 反查**，绝不按标题猜；窗口不存在就报错，
/// 不做任何"广播按键"的兜底。
///
/// ## 能力边界
///
/// 投递成功 ≠ 一定重载成功：游戏若不在主界面（HUD）、窗口不在前台、
/// 或按键被引擎过滤，都不会有反应。因此返回里明确是 `delivered`，
/// 并且**不谎报**"已重载"。
fn reload(ctx: &Ctx, task_id: Option<String>) -> CliResult<Value> {
    let task = tasks::pick(task_id.as_deref())?;
    let state = effective_state(&task);

    if state != TaskState::Running {
        return Err(CliError::conflict(format!(
            "任务 {} 当前状态是「{}」，没有正在运行的游戏",
            task.id,
            state.label()
        ))
        .with_hint("热重载只能作用于正在运行的测试实例"));
    }

    // 辅助包没就位时按键永远不会生效——先拦住，别让人对着无反应的窗口反复试
    let status = core_api::call("hotreload.status", Value::Null)?;
    let ready = status
        .get("ready")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !ready {
        return Err(CliError::conflict(
            "热重载辅助包未就位，游戏内按键不会生效",
        )
        .with_hint("重新执行 `mcdve dev test` 以重新部署辅助包"));
    }

    let key = status
        .get("reloadKey")
        .and_then(Value::as_u64)
        .unwrap_or(119) as u32;

    // 老任务（本轮之前创建）没有记录 gamePid，只能要求重启
    let game_pid = task.host.as_ref().and_then(|h| h.game_pid).ok_or_else(|| {
        CliError::conflict("该任务没有记录游戏进程号，无法精确定位游戏窗口")
            .with_hint("重新执行 `mcdve dev test` 后再试")
    })?;

    let window = winproc::find_main_window(game_pid).ok_or_else(|| {
        CliError::conflict(format!(
            "没有找到游戏进程 {} 的窗口",
            game_pid
        ))
        .with_hint("游戏可能仍在初始化，或已最小化到托盘；稍后重试或先切回游戏窗口")
    })?;

    // 引擎普遍会过滤「窗口不在激活状态」的按键，所以先尽量把它带到前台。
    // 失败是常态（Windows 对前台切换有限制），如实上报，不假装成功。
    let was_foreground = window.foreground || winproc::is_foreground(window.handle);
    let focused = was_foreground || winproc::focus_window(&window);

    if !winproc::post_key(&window, key) {
        return Err(CliError::io(format!(
            "无法向游戏窗口投递按键（窗口句柄 {:#x}）",
            window.handle
        )));
    }

    ctx.out
        .status(Status::Ok, "已投递热重载按键", &window.title);
    ctx.out.kv("按键", &format!("键码 {}", key));
    ctx.out.kv("游戏进程", &game_pid.to_string());
    if !focused {
        ctx.out.warn(
            "游戏窗口未能切到前台，部分引擎会忽略后台按键——请先点一下游戏窗口再执行本命令",
        );
    }
    ctx.out.done(
        "游戏内需处于主界面（HUD）；若没有看到提示，请确认游戏已加载完成、且位于游戏画面内。",
    );

    Ok(json!({
        "taskId": task.id,
        "mode": "window-message",
        "virtualKey": key,
        "gamePid": game_pid,
        "windowTitle": window.title,
        "windowHandle": window.handle,
        "foreground": focused,
        // 用 delivered 而不是 reloaded：投递成功不等于游戏真的重载了，
        // 结果只能在游戏内看到（这点必须说清楚）
        "delivered": true,
    }))
}

/* ────────────────────────── 导出等待 ────────────────────────── */

/// 等一次导出跑完，返回 `export.done` 的负载。
///
/// 导出在线程里跑、进度走内核通知（已由 `Notifier` 汇聚），这里只做两件事：
/// 响应 Ctrl+C（转成 `export.cancel`）与判定终态。
pub fn wait_for_export(ctx: &Ctx) -> CliResult<Value> {
    let mut cancel_sent = false;

    while mcdev_core::transfer::export::is_running() {
        if winproc::ctrl_c_pressed() && !cancel_sent {
            cancel_sent = true;
            ctx.out.note("正在取消导出 …");
            let _ = mcdev_core::transfer::export::cancel();
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    ctx.notifier.clear_progress_line();

    let terminal = ctx.notifier.take_terminal();
    let Some((method, params)) = terminal else {
        return Err(CliError::internal("导出结束但没有收到终态通知"));
    };

    match method.as_str() {
        "export.done" => {
            let path = params
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let bytes = params
                .get("bytes")
                .and_then(Value::as_u64)
                .unwrap_or_default();
            let entries = params
                .get("entries")
                .and_then(Value::as_u64)
                .unwrap_or_default();
            ctx.out.status(Status::Ok, "导出完成", path);
            ctx.out.kv("条目", &entries.to_string());
            ctx.out.kv("大小", &format_bytes(bytes));
            Ok(params)
        }
        "export.cancelled" => Err(CliError::cancelled("导出已取消")),
        _ => {
            let message = params
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("导出失败");
            Err(CliError::io(message.to_string()))
        }
    }
}

pub fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut value = bytes as f64;
    let mut index = 0;
    while value >= 1024.0 && index + 1 < UNITS.len() {
        value /= 1024.0;
        index += 1;
    }
    if index == 0 {
        format!("{} {}", bytes, UNITS[index])
    } else {
        format!("{:.1} {}", value, UNITS[index])
    }
}
