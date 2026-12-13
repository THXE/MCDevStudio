//! 后台测试任务的落盘登记。
//!
//! 为什么必须有磁盘上的任务表：`dev test` 的游戏会话活在一个**独立进程**里
//! （见 `host.rs`），父进程退出后依然在跑；`dev status` / `dev logs` /
//! `dev stop` 是另一个进程，只能通过文件找到它。内存里的运行态在这儿没用。
//!
//! 目录布局（都在 `<数据目录>\cli\tasks\<taskId>\` 下）：
//!
//! ```text
//! request.json   父进程写的启动参数（宿主只读）
//! task.json      宿主写：pid + 进程创建时间 + 项目/游戏/世界
//! log.txt        宿主持续追加的测试日志
//! stop.flag      父进程（或 dev stop）写，宿主观测到就优雅停止
//! result.json    宿主写的终态：exited / stopped / failed
//! ```
//!
//! **进程身份**：`task.json` 里存 `pid` + `creation`（Win32 进程创建时间）。
//! 只比对 pid 是不够的——pid 会被系统复用，用户会在 `dev status` 里看到一个
//! 早已消失的任务显示「运行中」，甚至 `dev stop` 打死别人的进程。
//! 这与 CLI-PRD 8.7 的要求一致。

use crate::error::{CliError, CliResult};
use crate::winproc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

pub const REQUEST_FILE: &str = "request.json";
pub const TASK_FILE: &str = "task.json";
pub const LOG_FILE: &str = "log.txt";
pub const STOP_FILE: &str = "stop.flag";
pub const RESULT_FILE: &str = "result.json";

/// 宿主收到的启动参数
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRequest {
    pub project_id: String,
    pub game_id: String,
    pub level_id: String,
    #[serde(default)]
    pub player_name: String,
    #[serde(default)]
    pub renderer: u8,
    #[serde(default)]
    pub skin: String,
    /// 首次生成存档时要下发的世界参数（已生成的存档不再下发）
    #[serde(default)]
    pub world_options: Option<Value>,
    #[serde(default)]
    pub mod_project_ids: Vec<String>,
}

/// 宿主写的身份信息
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub task_id: String,
    pub pid: u32,
    /// 进程创建时间（Win32 FILETIME 计数）；取不到时为 null
    #[serde(default)]
    pub creation: Option<u64>,
    pub started_at: String,
    pub project_id: String,
    pub game_id: String,
    pub level_id: String,
    #[serde(default)]
    pub log_path: String,
    /// 游戏进程号（`test.start` 返回的 pid）。
    ///
    /// 与宿主自身的 `pid` 分开存：`dev reload` 要按这个 pid 找游戏窗口，
    /// 宿主 pid 是另一个进程（找错了就会往无关窗口发按键）。
    #[serde(default)]
    pub game_pid: Option<u32>,
}

/// 宿主写的终态
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskResult {
    /// exited（游戏自己退出） | stopped（用户停止） | failed（启动失败）
    pub status: String,
    #[serde(default)]
    pub message: String,
    pub ended_at: String,
}

#[derive(Debug, Clone)]
pub struct Task {
    pub id: String,
    pub dir: PathBuf,
    pub request: Option<TaskRequest>,
    pub host: Option<HostInfo>,
    pub result: Option<TaskResult>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskState {
    /// 宿主进程还活着，游戏在跑
    Running,
    /// 宿主已退出，游戏正常退出
    Exited,
    /// 用户停止
    Stopped,
    /// 启动失败
    Failed,
    /// 宿主异常消失（被强杀/崩溃），终态缺失
    Lost,
    /// 宿主还没写出身份信息（刚创建）
    Starting,
}

impl TaskState {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskState::Running => "running",
            TaskState::Exited => "exited",
            TaskState::Stopped => "stopped",
            TaskState::Failed => "failed",
            TaskState::Lost => "lost",
            TaskState::Starting => "starting",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            TaskState::Running => "运行中",
            TaskState::Exited => "已退出",
            TaskState::Stopped => "已停止",
            TaskState::Failed => "启动失败",
            TaskState::Lost => "宿主丢失",
            TaskState::Starting => "启动中",
        }
    }
}

impl Task {
    pub fn state(&self) -> TaskState {
        if let Some(result) = &self.result {
            return match result.status.as_str() {
                "exited" => TaskState::Exited,
                "stopped" => TaskState::Stopped,
                "failed" => TaskState::Failed,
                _ => TaskState::Lost,
            };
        }

        match &self.host {
            // 身份信息已写但终态还没写：宿主活着就是运行中，否则是异常消失
            Some(host) => {
                if winproc::process_matches(host.pid, host.creation) {
                    TaskState::Running
                } else {
                    TaskState::Lost
                }
            }
            None => {
                // 目录已建但宿主还没登记身份：给它一点启动时间，
                // 超过宽限期仍无身份由调用方（`dev status`）判为丢失。
                TaskState::Starting
            }
        }
    }

    pub fn log_path(&self) -> PathBuf {
        match &self.host {
            Some(host) if !host.log_path.is_empty() => PathBuf::from(&host.log_path),
            _ => self.dir.join(LOG_FILE),
        }
    }

    pub fn project_id(&self) -> &str {
        self.host
            .as_ref()
            .map(|h| h.project_id.as_str())
            .or_else(|| self.request.as_ref().map(|r| r.project_id.as_str()))
            .unwrap_or("")
    }

    pub fn game_id(&self) -> &str {
        self.host
            .as_ref()
            .map(|h| h.game_id.as_str())
            .or_else(|| self.request.as_ref().map(|r| r.game_id.as_str()))
            .unwrap_or("")
    }

    pub fn level_id(&self) -> &str {
        self.host
            .as_ref()
            .map(|h| h.level_id.as_str())
            .or_else(|| self.request.as_ref().map(|r| r.level_id.as_str()))
            .unwrap_or("")
    }
}

/* ────────────────────────── 目录与读写 ────────────────────────── */

pub fn tasks_root() -> CliResult<PathBuf> {
    Ok(crate::core_api::data_root()?.join("cli").join("tasks"))
}

/// 新建一个任务目录，返回 `(taskId, dir)`
pub fn create_task_dir() -> CliResult<(String, PathBuf)> {
    let root = tasks_root()?;
    fs::create_dir_all(&root)?;

    let uuid = mcdev_core::domain::project::new_uuid();
    let hex: String = uuid.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    let id = format!("t{}-{}", now_millis(), &hex[..8.min(hex.len())]);

    let dir = root.join(&id);
    fs::create_dir_all(&dir)?;
    Ok((id, dir))
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

pub fn read_task(dir: &Path) -> Task {
    let id = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    Task {
        id,
        dir: dir.to_path_buf(),
        request: read_json(&dir.join(REQUEST_FILE)),
        host: read_json(&dir.join(TASK_FILE)),
        result: read_json(&dir.join(RESULT_FILE)),
    }
}

/// 全部任务，最新的在前
pub fn read_all() -> CliResult<Vec<Task>> {
    let root = tasks_root()?;
    if !root.is_dir() {
        return Ok(Vec::new());
    }

    let mut list = Vec::new();
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        list.push(read_task(&entry.path()));
    }
    // 目录名以毫秒时间戳开头，字典序即时间序
    list.sort_by(|a, b| b.id.cmp(&a.id));
    Ok(list)
}

/// 选任务：显式 id → 最近的运行中任务 → 最近的任务
pub fn pick(task_id: Option<&str>) -> CliResult<Task> {
    let all = read_all()?;

    if let Some(id) = task_id {
        return all
            .iter()
            .find(|t| t.id.eq_ignore_ascii_case(id))
            .cloned()
            .ok_or_else(|| CliError::not_found(format!("找不到测试任务：{}", id)));
    }

    if let Some(running) = all.iter().find(|t| t.state() == TaskState::Running) {
        return Ok(running.clone());
    }

    all.into_iter()
        .next()
        .ok_or_else(|| CliError::not_found("还没有任何测试任务").with_hint("先运行 `mcdve dev test <项目>`"))
}

/// 目录自创建以来的秒数（用于判断「启动中」是不是卡死了）
pub fn dir_age_secs(dir: &Path) -> u64 {
    let Ok(meta) = fs::metadata(dir) else {
        return 0;
    };
    let Ok(created) = meta.created().or_else(|_| meta.modified()) else {
        return 0;
    };
    std::time::SystemTime::now()
        .duration_since(created)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn stop_flag(dir: &Path) -> PathBuf {
    dir.join(STOP_FILE)
}

pub fn request_stop(dir: &Path) -> CliResult<()> {
    fs::write(stop_flag(dir), b"stop")?;
    Ok(())
}

/* ────────────────────────── 原子写 ────────────────────────── */

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> CliResult<()> {
    mcdev_core::io::atomic_io::write_json_atomic(path, value).map_err(CliError::from)
}

pub fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    mcdev_core::data::config::read_json::<T>(path).ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> PathBuf {
        // 带上纳秒：多个用例并行 + PID 会被系统复用，只靠 tag 不够稳
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "mcdve_task_{}_{}_{}",
            tag,
            std::process::id(),
            stamp
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 环境写权限探测。
    ///
    /// 受限机器上会短时间拒绝对临时目录的文件写入（本机表现为「刚链接出来的
    /// 测试二进制被挡几秒」）。那是环境问题，不该冒充实现 bug——探测不通就
    /// 跳过并**大声说明**，别让红叉误导后来人。
    fn can_write(dir: &Path) -> bool {
        let probe = dir.join(".write-probe");
        match fs::write(&probe, b"x") {
            Ok(_) => {
                let _ = fs::remove_file(&probe);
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

    fn write_host(dir: &Path, pid: u32, creation: Option<u64>) {
        let host = HostInfo {
            task_id: "t1".into(),
            pid,
            creation,
            started_at: "2026-01-01T00:00:00Z".into(),
            project_id: "p1".into(),
            game_id: "3.10.0.1".into(),
            level_id: "lvl".into(),
            log_path: dir.join(LOG_FILE).to_string_lossy().to_string(),
            game_pid: None,
        };
        write_json(&dir.join(TASK_FILE), &host).unwrap();
    }

    /// 宿主活着 → 运行中；终态文件优先于进程状态
    #[test]
    fn state_follows_identity_then_result() {
        let dir = temp_dir("state");
        if !can_write(&dir) {
            return;
        }

        // 没有身份也没有终态 → 启动中
        assert_eq!(read_task(&dir).state(), TaskState::Starting);

        let pid = winproc::current_process_id();
        write_host(&dir, pid, winproc::creation_ticks(pid));
        assert_eq!(read_task(&dir).state(), TaskState::Running);

        // 写终态后，即使进程还在也必须报终态
        let result = TaskResult {
            status: "stopped".into(),
            message: String::new(),
            ended_at: "2026-01-01T00:00:10Z".into(),
        };
        write_json(&dir.join(RESULT_FILE), &result).unwrap();
        assert_eq!(read_task(&dir).state(), TaskState::Stopped);

        let _ = fs::remove_dir_all(&dir);
    }

    /// pid 复用不能骗过状态判定：创建时间对不上就是「宿主丢失」
    #[test]
    fn reused_pid_is_not_mistaken_for_same_task() {
        let dir = temp_dir("reuse");
        if !can_write(&dir) {
            return;
        }
        let pid = winproc::current_process_id();
        let real = winproc::creation_ticks(pid);
        if let Some(real) = real {
            write_host(&dir, pid, Some(real.wrapping_add(1)));
            assert_eq!(read_task(&dir).state(), TaskState::Lost);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    /// 宿主已退出的任务不能冒充运行中
    #[test]
    fn dead_host_without_result_is_lost() {
        let dir = temp_dir("lost");
        if !can_write(&dir) {
            return;
        }
        // 0 号进程不存在
        write_host(&dir, 0, Some(1));
        assert_eq!(read_task(&dir).state(), TaskState::Lost);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_result_status_is_lost() {
        let dir = temp_dir("unknown");
        if !can_write(&dir) {
            return;
        }
        let result = TaskResult {
            status: "???".into(),
            message: String::new(),
            ended_at: "2026-01-01T00:00:10Z".into(),
        };
        write_json(&dir.join(RESULT_FILE), &result).unwrap();
        assert_eq!(read_task(&dir).state(), TaskState::Lost);
        let _ = fs::remove_dir_all(&dir);
    }
}
