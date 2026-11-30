//! 运行态：当前测试会话。同一时间只允许一个测试在跑。

use crate::error::{AppError, AppResult};
use crate::runtime::launcher_server::LauncherServer;
use crate::runtime::launch::{self, LaunchRequest};
use crate::runtime::logserver::LogServer;
use crate::domain::project;
use std::path::PathBuf;
use std::process::Child;
use std::sync::Mutex;

pub struct Session {
    pub child: Child,
    pub pid: u32,
    pub level_id: String,
    pub project_id: String,
    pub game_id: String,
    pub config_path: PathBuf,
    pub world_dir: PathBuf,
    pub started_at: String,
    /// 本次会话在内核日志缓冲里对应的会话 id。
    ///
    /// 日志按会话分桶后，`stop()` / `reap()` 必须知道该结束哪个桶，
    /// 否则「游戏已退出」这类收尾行会落到下一个会话或游离桶里。
    pub log_session_id: u64,
    /// 日志服务器必须随会话存活，否则端口会被释放、游戏连不上
    pub log_server: LogServer,
    /// 启动器 RPC 端口。游戏靠它完成初始化，**失效会导致游戏崩溃**
    pub launcher_server: LauncherServer,
}

/// 全局运行态。单进程内唯一。
static SESSION: Mutex<Option<Session>> = Mutex::new(None);

/// 待清理的配置文件：(路径, 生成时刻)。
///
/// 游戏要到 `launchWorld` 阶段才读配置（实测约 13 秒后），
/// 所以不能在启动瞬间删除。这里记录时间，由 `reap()` 在之后
/// 的任意请求中完成清理——不依赖后台线程，避免进程先退出导致漏删。
static PENDING_CLEANUP: Mutex<Vec<(PathBuf, std::time::Instant)>> = Mutex::new(Vec::new());

/// 配置被游戏读完后保留多久再删。13 秒是实测值，留足余量。
const CONFIG_KEEP_SECS: u64 = 30;

/// 清理到期的配置文件。
///
/// 除了内存里记录的条目，还会扫描存档目录里**孤立的**配置文件——
/// 那种是本软件上次异常退出留下的（进程重启后内存记录已丢失）。
///
/// **不能删正在使用的配置**：游戏要到 `launchWorld` 阶段才读它（实测约 13 秒），
/// 启动慢的机器上可能超过 30 秒。所以这里先取出当前会话的 config_path 作为
/// 保护名单，活跃会话的配置文件一律跳过——否则会正好命中注释里说的崩溃路径。
fn cleanup_pending() {
    // 活跃会话正在使用的配置，删除时要跳过
    let protected: Option<PathBuf> = SESSION
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|s| s.config_path.clone()));

    if let Ok(mut pending) = PENDING_CLEANUP.lock() {
        pending.retain(|(path, created)| {
            if created.elapsed() < std::time::Duration::from_secs(CONFIG_KEEP_SECS) {
                return true; // 还没到时间，继续等
            }
            if protected.as_deref() == Some(path.as_path()) {
                return true; // 会话还在用，别删
            }
            let _ = std::fs::remove_file(path);
            false
        });
    }

    // 扫描所有存档，删掉超过保留期且不属于运行中会话的配置文件
    let Ok(worlds_dir) = crate::data::config::minecraft_worlds_dir() else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(&worlds_dir) else {
        return;
    };

    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let config = entry.path().join("launch_config.cppconfig");
        if protected.as_deref() == Some(config.as_path()) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&config) else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let elapsed = modified.elapsed().unwrap_or_default();
        if elapsed.as_secs() >= CONFIG_KEEP_SECS {
            let _ = std::fs::remove_file(&config);
        }
    }
}

/// 用系统 API 复核一个 PID 是否仍存活。
///
/// `try_wait()` 依赖内核持有的子进程句柄，正常路径下可靠；但句柄可能因为
/// 各种原因提前失效（例如子进程被外部工具强杀、句柄被继承走）。这里再用
/// 一次系统查询做交叉验证，避免把「还活着的游戏」误判成「已退出」。
///
/// 注意：Windows 上 PID 会被复用，所以这里只作为**辅助**判断——
/// 只有 `try_wait` 明确报告已退出，或 PID 查不到时，才认定会话结束。
#[cfg(windows)]
fn pid_alive(pid: u32) -> bool {
    use crate::runtime::launch::CreateNoWindow;
    use std::process::Command;

    // tasklist 是最轻量的、不引外部 crate 的存活查询方式。
    // 退出码 0 且输出里包含该 PID 才算存活。
    let output = Command::new("tasklist")
        .args(["/FI", &format!("PID eq {}", pid), "/NH", "/FO", "CSV"])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output();

    match output {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            // 没匹配时 tasklist 输出 "INFO: No tasks are running..."，
            // 命中的行形如 "electron.exe","1234",...
            text.contains(&format!("\"{}\"", pid))
        }
        // 查询失败时保守地认为还活着，避免误清理用户正在跑的游戏
        Err(_) => true,
    }
}

#[cfg(not(windows))]
fn pid_alive(pid: u32) -> bool {
    use std::path::Path;
    Path::new(&format!("/proc/{}", pid)).is_dir()
}

/// 回收已退出的子进程，避免僵尸。
///
/// 判定顺序：
///   1. `try_wait()` 明确返回 Some → 已退出（权威）
///   2. `try_wait()` 说还在跑，但 PID 查不到 → 视为已退出（兜底）
/// 两者都表明游戏真的没了，才清会话。
pub fn reap() {
    cleanup_pending();

    let Ok(mut guard) = SESSION.lock() else {
        return;
    };

    if let Some(session) = guard.as_mut() {
        let exited = matches!(session.child.try_wait(), Ok(Some(_)))
            // 句柄说还在跑时，再交叉验证一次 PID
            || !pid_alive(session.pid);

        if exited {
            // 游戏退出后清掉配置文件，不留痕迹
            let _ = std::fs::remove_file(&session.config_path);
            // 热重载辅助包随会话回收：下次启动会按新配置重新生成，
            // 留着只会成为 `behavior_packs\` 下的陈旧残留。
            crate::runtime::hotreload::remove_aux_pack();
            // 游戏自行退出也是会话结束：标记日志桶，让随后的收尾 system 行
            // （「日志通道连接已断开」等）继续落在这次会话里，而不是飘到别处。
            let log_session_id = session.log_session_id;
            *guard = None;
            crate::runtime::logbuf::end_session(log_session_id);
        }
    }
}

pub fn is_running() -> bool {
    reap();
    SESSION
        .lock()
        .map(|g| g.is_some())
        .unwrap_or(false)
}

pub fn stop() -> AppResult<()> {
    let Ok(mut guard) = SESSION.lock() else {
        return Err(AppError::internal("运行态锁不可用"));
    };

    let Some(mut session) = guard.take() else {
        return Err(AppError::conflict("当前没有正在运行的测试"));
    };

    // 先关日志服务器，游戏会收到连接断开，通常能自行收尾。
    // 这一步必须在 end_session 之前：关闭过程会 push「日志通道连接已断开」等
    // 收尾 system 行，那些行理应属于本次会话（此时 active 仍是本会话）。
    session.log_server.shutdown();

    // 等待最多 3 秒让游戏自己退出，避免强杀导致存档损坏
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let mut exited = false;

    while std::time::Instant::now() < deadline {
        match session.child.try_wait() {
            Ok(Some(_)) => {
                exited = true;
                break;
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(120)),
            Err(_) => break,
        }
    }

    if !exited {
        // 超时仍不退才强杀
        let _ = session.child.kill();
        let _ = session.child.wait();
    }

    // 会话结束后辅助包就没用了；下次启动会重新生成
    crate::runtime::hotreload::remove_aux_pack();

    // 最后才结束日志会话：此时进程已回收，不会再有管道日志进来，
    // 且前面 shutdown/remove_aux_pack 产生的收尾行都已归入本会话。
    crate::runtime::logbuf::end_session(session.log_session_id);

    Ok(())
}

pub struct StartOutcome {
    pub pid: u32,
    pub level_id: String,
    pub config_path: String,
    pub world_dir: String,
    pub log_port: u16,
    pub injected_packs: Vec<String>,
    /// 注入失败原因，非空时前端应提示用户
    pub pack_failures: Vec<String>,
    /// 热重载辅助包是否部署成功（false 表示游戏内按键不可用）
    pub hot_reload_ready: bool,
    /// 本次生效的热重载键码（前端据此提示用户按哪个键）
    pub hot_reload_key: u16,
}

pub fn start(
    req: LaunchRequest,
    login_token: &str,
    user_id: u64,
    log_port: u16,
    launcher_port: u16,
) -> AppResult<StartOutcome> {
    reap();

    {
        let guard = SESSION
            .lock()
            .map_err(|_| AppError::internal("运行态锁不可用"))?;
        if let Some(current) = guard.as_ref() {
            // 带上当前会话信息：前端据此弹出「运行中」面板，
            // 而不是只显示一句错误文案。
            return Err(AppError::conflict(format!(
                "已有测试在运行（PID {}），请先停止",
                current.pid
            ))
            .with_data(serde_json::json!({
                "running": true,
                "pid": current.pid,
                "levelId": current.level_id,
                "projectId": current.project_id,
                "gameId": current.game_id,
                "configPath": current.config_path.to_string_lossy(),
                "worldDir": current.world_dir.to_string_lossy(),
                "startedAt": current.started_at,
            })));
        }
    }

    // 找到项目。这里 clone 一份：后面组装附加模组注入源时还要遍历 registry，
    // 持着 &record 的借用无法同时读 registry.projects。
    let registry = project::load_registry()?;
    let record = registry
        .projects
        .iter()
        .find(|p| p.id == req.project_id)
        .ok_or_else(|| AppError::not_found("项目不存在"))?
        .clone();

    let project_path = PathBuf::from(&record.path);
    if !project_path.is_dir() {
        return Err(AppError::not_found(format!(
            "项目目录不存在：{}",
            record.path
        )));
    }

    // 找到游戏
    let games = crate::domain::game::load_registry()?;
    let game = games
        .games
        .iter()
        .find(|g| g.id == req.game_id)
        .ok_or_else(|| AppError::not_found("游戏版本未在列表中"))?;

    if game.status != "ok" {
        return Err(AppError::conflict(format!(
            "{} 文件不完整，无法启动",
            game.version
        )));
    }

    let game_exe = PathBuf::from(&game.path).join(crate::domain::game::EXE_NAME);
    if !game_exe.is_file() {
        return Err(AppError::not_found("找不到 Minecraft.Windows.exe"));
    }

    // 校验渲染引擎与客户端类型
    let engine_key = if req.render_engine == 1 {
        "renderdragon"
    } else {
        "opengl"
    };
    if !game.engines.iter().any(|e| e == engine_key) {
        return Err(AppError::invalid(format!(
            "{} 不支持该渲染引擎，请改选 OpenGL",
            game.version
        )));
    }

    // 开一个日志会话桶，**必须在 logserver::start 之前**：
    // 日志服务器一启动就会 push「日志通道已监听 …」这类 system 行，
    // 先建桶才能让它们落进本次会话，而不是掉到上一个会话或游离桶里。
    //
    // 从这里到 `start()` 成功返回之间任何一步失败，都必须把桶收尾（见下面的
    // `abort_log_session`）——否则会留下一个永远「进行中」的空会话，
    // 前端下拉框里就会多一条点进去什么都没有的条目。
    let log_session_id = crate::runtime::logbuf::begin_session(&req.project_id, &req.game_id);

    // 必须先起日志服务器（真正 bind 并保持监听），再启动游戏。
    // 否则游戏连不上 loggingPort，会在初始化收尾阶段直接退出。
    let mut log_server = match crate::runtime::logserver::start(log_port) {
        Ok(server) => server,
        Err(e) => {
            crate::runtime::logbuf::end_session(log_session_id);
            return Err(AppError::io(format!("日志端口不可用：{}", e)));
        }
    };
    let actual_log_port = log_server.port();

    // 启动器 RPC 端口同样必须先监听再启动游戏。
    // 游戏初始化阶段会连 misc.launcher_port，连不上会走进错误分支——
    // 实测表现是申请 359GB 内存触发断言崩溃。
    let mut launcher_server = match crate::runtime::launcher_server::start(launcher_port) {
        Ok(server) => server,
        Err(e) => {
            log_server.shutdown();
            crate::runtime::logbuf::end_session(log_session_id);
            return Err(AppError::io(format!("启动器 RPC 端口不可用：{}", e)));
        }
    };
    let actual_launcher_port = launcher_server.port();

    // 皮肤必须是绝对路径：按 skin 标识解析游戏自带的 steve.png / alex.png。
    // PRD 6.2 的皮肤下拉（史蒂夫 / 艾利克斯）就是靠这里生效。
    let mut req = req;
    if req.skin_path.is_empty() {
        if let Some(path) = launch::resolve_skin_path(&game_exe, &req.skin) {
            req.skin_path = path.to_string_lossy().to_string();
        }
    }

    // 组装注入来源：当前项目 + 前端勾选的附加模组项目（PRD 6.2「加载模组」）。
    let mut sources = vec![launch::InjectSource {
        project_path: project_path.clone(),
        pack_dirs: launch::collect_pack_dirs(&project_path, &record.packs),
    }];

    for extra_id in &req.mod_project_ids {
        if extra_id == &req.project_id {
            continue;
        }
        let Some(extra) = registry.projects.iter().find(|p| &p.id == extra_id) else {
            // 项目已被移除：记一条日志，不中断启动
            crate::runtime::logbuf::push(
                "system",
                &format!("附加模组项目不存在，已跳过：{}", extra_id),
            );
            continue;
        };
        let extra_path = PathBuf::from(&extra.path);
        if !extra_path.is_dir() {
            crate::runtime::logbuf::push(
                "system",
                &format!("附加模组项目目录不存在，已跳过：{}", extra.path),
            );
            continue;
        }
        sources.push(launch::InjectSource {
            pack_dirs: launch::collect_pack_dirs(&extra_path, &extra.packs),
            project_path: extra_path,
        });
    }

    let prepared = match launch::prepare(
        &req,
        &sources,
        &game_exe,
        login_token,
        user_id,
        actual_launcher_port,
        actual_log_port,
    ) {
        Ok(prepared) => prepared,
        Err(err) => {
            // 准备失败时把刚建的两个服务器与日志桶一并收掉：
            // 端口不释放会挡住下一次启动，日志桶不收会留下空会话
            log_server.shutdown();
            launcher_server.shutdown();
            crate::runtime::logbuf::end_session(log_session_id);
            return Err(err);
        }
    };

    let config_path = prepared.config_path;
    let world_dir = prepared.world_dir;

    let child = match launch::spawn_game(&game_exe, &config_path, actual_log_port, "127.0.0.1") {
        Ok(child) => child,
        Err(err) => {
            log_server.shutdown();
            launcher_server.shutdown();
            crate::runtime::logbuf::end_session(log_session_id);
            return Err(err);
        }
    };
    let pid = child.id();

    // 配置文件**不能立刻删除**：游戏要到 `launchWorld` 阶段才读它，
    // 实测在启动约 13 秒后。删早了会报
    // `Config file ... is not found` 并触发内存申请断言崩溃。
    //
    // 因此记下路径与时间，由 `reap()` 在后续请求中延迟清理。
    // 不用后台线程：线程依赖本进程存活，而本进程可能先退出。
    {
        let mut pending = PENDING_CLEANUP
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        pending.push((config_path.clone(), std::time::Instant::now()));
    }

    let level_id = req.level_id.clone();
    let hot_reload_key = req.reload_key;
    let outcome = StartOutcome {
        pid,
        level_id: level_id.clone(),
        config_path: config_path.to_string_lossy().to_string(),
        world_dir: world_dir.to_string_lossy().to_string(),
        log_port: actual_log_port,
        injected_packs: prepared.injected_packs,
        pack_failures: prepared.pack_failures,
        hot_reload_ready: prepared.hot_reload_ready,
        hot_reload_key,
    };

    {
        let mut guard = SESSION
            .lock()
            .map_err(|_| AppError::internal("运行态锁不可用"))?;
        *guard = Some(Session {
            child,
            pid,
            level_id: level_id.clone(),
            project_id: req.project_id.clone(),
            game_id: req.game_id.clone(),
            config_path: config_path.clone(),
            world_dir: world_dir.clone(),
            started_at: crate::domain::game::now_iso8601(),
            log_session_id,
            log_server,
            launcher_server,
        });
    }

    // 记录项目最近使用的世界
    let _ = update_project_last_world(&req.project_id, &level_id);

    Ok(outcome)
}

fn update_project_last_world(project_id: &str, level_id: &str) -> AppResult<()> {
    let mut registry = project::load_registry()?;
    if let Some(item) = registry.projects.iter_mut().find(|p| p.id == project_id) {
        item.last_world_id = Some(level_id.to_string());
        item.updated_at = crate::domain::game::now_iso8601();
    }
    project::save_registry(&registry)
}

/// 当前会话状态
pub fn status() -> serde_json::Value {
    reap();
    let Ok(guard) = SESSION.lock() else {
        return serde_json::json!({ "running": false });
    };

    match guard.as_ref() {
        Some(session) => serde_json::json!({
            "running": true,
            "pid": session.pid,
            "levelId": session.level_id,
            "projectId": session.project_id,
            "gameId": session.game_id,
            "configPath": session.config_path.to_string_lossy(),
            "worldDir": session.world_dir.to_string_lossy(),
            "startedAt": session.started_at,
            // 热重载能力随会话存亡：界面重新对齐运行态时也要拿到它，
            // 否则重启软件后运行条上的按键提示会消失
            "hotReloadReady": crate::runtime::hotreload::aux_pack_path()
                .map(|p| p.is_dir())
                .unwrap_or(false),
            "hotReloadKey": crate::data::config::load_config()
                .map(|c| c.hot_reload_key)
                .unwrap_or(119),
        }),
        None => serde_json::json!({ "running": false }),
    }
}

/// 探测一个可用端口号。
///
/// **注意**：这只是探测，bind 之后立即释放。真正需要监听请用
/// `logserver::start()`——它返回的句柄会保持端口处于监听状态。
/// 只调本函数而不监听，游戏会连不上日志端口。
pub fn pick_free_port() -> u16 {
    pick_free_port_from(8470)
}

/// 从指定起点往后找空闲端口（仅探测，不保持监听）
pub fn pick_free_port_from(start: u16) -> u16 {
    use std::net::TcpListener;
    for port in start..(start.saturating_add(130)) {
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
    start
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 冲突响应必须带上完整会话信息。
    ///
    /// 前端靠这份数据渲染「运行中」面板；只回一句错误文案的话，
    /// 用户不知道是哪个测试在占着，也没法提供停止入口。
    #[test]
    fn conflict_error_carries_session_info() {
        let err = AppError::conflict("已有测试在运行（PID 42），请先停止").with_data(
            serde_json::json!({
                "running": true,
                "pid": 42,
                "levelId": "mcdev_test_abc",
            }),
        );

        let body = err.to_json();
        assert_eq!(body["code"], 3);
        assert_eq!(body["data"]["kind"], "Conflict");
        assert_eq!(body["data"]["running"], true);
        assert_eq!(body["data"]["pid"], 42);
        assert_eq!(body["data"]["levelId"], "mcdev_test_abc");
    }

    /// 没有会话时状态必须是 running=false，前端据此解锁开测按钮。
    #[test]
    fn idle_status_reports_not_running() {
        let status = status();
        assert_eq!(status["running"], false);
    }

    /// PID 存活复核：**当前进程自己的 PID 必须被判为存活**。
    ///
    /// 这条覆盖 reap() 的兜底分支——如果系统查询总是返回「不存活」，
    /// 正在跑的游戏会被误判成已退出，界面上的运行态就会自己消失。
    #[test]
    fn current_process_is_alive() {
        assert!(
            pid_alive(std::process::id()),
            "当前进程的 PID 必须被判定为存活"
        );
    }

    /// 一个几乎不可能存在的 PID 必须被判为不存活。
    ///
    /// 用 u32::MAX - 1 这种极端值，避免撞上真实进程。
    #[test]
    fn nonexistent_pid_is_dead() {
        assert!(
            !pid_alive(u32::MAX - 1),
            "不存在的 PID 必须被判定为已退出"
        );
    }
}


