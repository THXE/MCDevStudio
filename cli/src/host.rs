//! 测试会话宿主（内部命令 `__session-host`）。
//!
//! ## 为什么需要它
//!
//! 游戏进程是本进程的子进程，测试会话（`runtime::session`）与日志缓冲
//! （`runtime::logbuf`）都是**进程内内存状态**。于是两种需求会打架：
//!
//! - `dev test --background` 要求命令返回后游戏继续跑，且之后还能查状态/读日志；
//! - `dev status` / `dev logs` / `dev stop` 是**另外的进程**。
//!
//! 唯一自洽的解法是让「持有会话的那个进程」独立存在：父命令只负责拉起它、
//! 把参数写成文件，然后（前台模式）跟着它的日志文件看。宿主把会话状态、
//! 日志与终态全部落到 `<数据目录>\cli\tasks\<id>\`，于是前台/后台/再次查询
//! 走的是同一条链路。
//!
//! ## 不做的事
//!
//! - 不解析用户参数（参数由父进程解析好写成 `request.json`）；
//! - 不复制业务逻辑：启动测试仍然调内核的 `test.start`；
//! - 不向前台输出协议数据：它没有 stdout（被父进程置空）。

use crate::core_api;
use crate::error::CliResult;
use crate::tasks::{self, HostInfo, TaskRequest, TaskResult};
use mcdev_core::runtime::{logbuf, session};
use serde_json::{json, Value};
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// 轮询间隔：日志拉取与退出检测共用
const TICK: Duration = Duration::from_millis(200);

pub fn run(task_dir: PathBuf) -> i32 {
    // 宿主是隐藏进程，stdout/stderr 都被父进程置空，只能靠落盘汇报
    match run_inner(&task_dir) {
        Ok(code) => code,
        Err(error) => {
            write_result(
                &task_dir,
                "failed",
                &format!("{}（{}）", error.message, error.code),
            );
            1
        }
    }
}

fn run_inner(task_dir: &Path) -> CliResult<i32> {
    let request: TaskRequest = tasks::read_json(&task_dir.join(tasks::REQUEST_FILE))
        .ok_or_else(|| crate::error::CliError::internal("任务参数文件缺失或无法解析"))?;

    let log_path = task_dir.join(tasks::LOG_FILE);
    let mut log = File::create(&log_path)?;
    let task_id = task_dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    let started_at = mcdev_core::domain::game::now_iso8601();
    let _ = writeln!(
        log,
        "[{}] [system] 启动测试：项目 {} / 游戏 {} / 世界 {}",
        clock(&started_at),
        request.project_id,
        request.game_id,
        request.level_id
    );
    let _ = log.flush();

    // ── 启动 ──
    let params = core_api::params(&[
        ("projectId", json!(request.project_id)),
        ("gameId", json!(request.game_id)),
        ("levelId", json!(request.level_id)),
        ("playerName", json!(request.player_name)),
        ("skin", json!(request.skin)),
        ("renderEngine", json!(request.renderer as u64)),
        (
            "world",
            request.world_options.clone().unwrap_or(Value::Null),
        ),
        ("modProjectIds", json!(request.mod_project_ids)),
    ]);

    let outcome = match core_api::call("test.start", params) {
        Ok(value) => value,
        Err(error) => {
            let _ = writeln!(
                log,
                "[{}] [system] 启动失败：{}",
                clock(&started_at),
                error.message
            );
            let _ = log.flush();
            write_result(task_dir, "failed", &error.message);
            return Ok(1);
        }
    };

    // 游戏进程号只用于日志提示：任务身份的判定看的是宿主自身
    let game_pid = outcome
        .get("pid")
        .and_then(Value::as_u64)
        .unwrap_or_default();

    // 热重载能力：辅助包没部署时要让人知道按键不会生效
    let hot_key = outcome
        .get("hotReloadKey")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let hot_ready = outcome
        .get("hotReloadReady")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let _ = writeln!(log, "[{}] [system] 游戏进程 PID {}", clock(&started_at), game_pid);
    if hot_ready {
        let _ = writeln!(
            log,
            "[{}] [system] 热重载就绪：游戏内按 F{}（键码 {}）",
            clock(&started_at),
            key_label(hot_key),
            hot_key
        );
    } else {
        let _ = writeln!(
            log,
            "[{}] [system] 热重载辅助包未就位，按键无效",
            clock(&started_at)
        );
    }
    let _ = log.flush();

    // ── 登记身份 ──
    // 先取自己的创建时间：pid 复用会让「进程还在」变成假阳性
    let host = HostInfo {
        task_id: task_id.clone(),
        pid: crate::winproc::current_process_id(),
        creation: crate::winproc::creation_ticks(crate::winproc::current_process_id()),
        started_at: started_at.clone(),
        project_id: request.project_id.clone(),
        game_id: request.game_id.clone(),
        level_id: request.level_id.clone(),
        log_path: log_path.to_string_lossy().to_string(),
        game_pid: if game_pid == 0 { None } else { Some(game_pid as u32) },
    };
    tasks::write_json(&task_dir.join(tasks::TASK_FILE), &host)?;

    // ── 跟踪 ──
    let session_id = logbuf::resolve_default();
    let mut seq = 0u64;
    let mut stopped_by_user = false;

    loop {
        // 用户请求停止：写标记文件是跨进程唯一不需要协议的信号
        if tasks::stop_flag(task_dir).exists() && !stopped_by_user {
            stopped_by_user = true;
            let _ = writeln!(log, "[{}] [system] 收到停止请求", clock_now());
            let _ = log.flush();
            session::stop().ok();
        }

        seq = drain_logs(&mut log, session_id, seq);

        if !session::is_running() {
            break;
        }

        std::thread::sleep(TICK);
    }

    // 退出前把剩余日志收干净：游戏刚退出时日志服务器还会补几行
    let drain_deadline = Instant::now() + Duration::from_millis(1200);
    while Instant::now() < drain_deadline {
        let before = seq;
        seq = drain_logs(&mut log, session_id, seq);
        if seq == before {
            std::thread::sleep(TICK);
        }
    }

    let ended_at = mcdev_core::domain::game::now_iso8601();
    let status = if stopped_by_user { "stopped" } else { "exited" };
    let _ = writeln!(
        log,
        "[{}] [system] {}",
        clock(&ended_at),
        if stopped_by_user {
            "测试已停止"
        } else {
            "游戏已退出"
        }
    );
    let _ = log.flush();

    write_result(
        task_dir,
        status,
        if stopped_by_user { "已停止" } else { "" },
    );

    // 会话收尾：即便游戏进程已退出，session 仍持有日志服务器等资源
    session::stop().ok();

    Ok(0)
}

/// 把新日志搬进 log.txt，返回最新的 seq
fn drain_logs(log: &mut File, session_id: u64, seq: u64) -> u64 {
    let page = logbuf::since(session_id, seq);
    for line in &page.lines {
        let stamp = clock(&line.time);
        let text = line.text.trim_end_matches(['\r', '\n']);
        let _ = writeln!(log, "[{}] [{}] {}", stamp, line.source, text);
    }
    if !page.lines.is_empty() {
        let _ = log.flush();
    }
    page.latest_seq.max(seq)
}

fn write_result(task_dir: &Path, status: &str, message: &str) {
    let result = TaskResult {
        status: status.to_string(),
        message: message.to_string(),
        ended_at: mcdev_core::domain::game::now_iso8601(),
    };
    let _ = tasks::write_json(&task_dir.join(tasks::RESULT_FILE), &result);
}

fn clock_now() -> String {
    clock(&mcdev_core::domain::game::now_iso8601())
}

/// `2026-11-25T05:29:56Z` → `05:29:56`
fn clock(iso: &str) -> String {
    if iso.len() >= 19 {
        iso[11..19].to_string()
    } else {
        iso.to_string()
    }
}

/// 键码 → 可读键名（只覆盖常用几个，其余显示数字）
fn key_label(code: u64) -> String {
    let text = match code {
        119 => "8".to_string(),
        112..=124 => format!("{}", code - 111),
        32 => "空格".to_string(),
        13 => "回车".to_string(),
        _ => code.to_string(),
    };
    text
}
