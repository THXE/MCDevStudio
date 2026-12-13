//! MCDevStudio 业务内核（库形态）。
//!
//! 内核同时服务两个产品入口：
//!
//! - `mcdev-core.exe`（`src/main.rs`）——stdio 上收发按行分隔的 JSON-RPC 2.0，
//!   由 Desktop 主进程以 sidecar 方式拉起；
//! - `mcdve.exe`（`cli/`，独立 crate）——命令行产品，直接调用本库的
//!   [`route::route`] 业务入口，不做任何 RPC 序列化。
//!
//! 两者共用同一份业务实现与同一份数据目录，**不允许**在任一入口里另写业务逻辑。
//!
//! ## 通知（notification）的两种去向
//!
//! 导出、下载校验这类长任务在后台线程里跑，进度通过「通知」向上汇报。
//! sidecar 场景下通知就是写进 stdout 的 JSON-RPC 通知行；CLI 场景下 stdout
//! 属于命令的输出协议（`--format json` 时只能是那一个 JSON 对象），通知必须
//! 改道。因此这里提供可插拔的通知汇聚点：
//!
//! - 未安装汇聚点时（sidecar 默认）→ 写 stdout，行为与历史一致；
//! - CLI 启动时安装汇聚点 → 由 CLI 决定打到 stderr 还是存进内存。
//!
//! 汇聚点必须自己保证线程安全：它会在导出/校验线程上被直接调用。

// 按职责分层的子模块：
//   io       —— 底层原语（原子写、哈希）
//   data     —— 数据格式与持久化（配置、NBT、gitignore、zip）
//   domain   —— 领域模型与注册表（游戏、项目、模板、世界、登录态）
//   runtime  —— 运行时与测试会话（启动、会话、日志通道、热重载）
//   transfer —— 传输与安装（下载校验提交、导出）
pub mod data;
pub mod domain;
pub mod error;
pub mod io;
pub mod route;
pub mod rpc;
pub mod runtime;
pub mod transfer;

/// 内核库版本。CLI 用它做「CLI 与内核是否同源」的自检输出。
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

use serde_json::Value;
use std::io::Write;
use std::sync::{Arc, Mutex};

/// stdout 的全局写锁。
///
/// 主循环回响应、导出/校验线程发进度通知，两个线程写同一个 stdout。没有共享锁时
/// 两行可能交错成半行，前端按行解析 JSON 就会炸——而且这种错只在导出时偶发，
/// 极难复现。所以所有整行写都必须经过 [`write_stdout_line`]。
static STDOUT_LOCK: Mutex<()> = Mutex::new(());

/// 持锁写一整行 JSON 并 flush。
///
/// 接收 `&Value` 而不是 `&str`：序列化也放进锁内，调用方就没机会「先序列化、
/// 再加换行」各写一次。锁覆盖「序列化 + 写 + flush」全程——只写不 flush 时，
/// 另一线程的 flush 可能先把本行推出去一半；反之则可能丢内容。
pub fn write_stdout_line(value: &Value) -> std::io::Result<()> {
    let stdout = std::io::stdout();
    let guard = match STDOUT_LOCK.lock() {
        Ok(guard) => guard,
        // 锁中毒仍要能写：导出线程 panic 不该让主循环再也发不出响应
        Err(poisoned) => poisoned.into_inner(),
    };
    let mut lock = stdout.lock();
    writeln!(lock, "{}", value)?;
    lock.flush()?;
    drop(guard);
    Ok(())
}

/// 通知汇聚点：`(method, params)`，会在后台线程上被调用。
pub type NotifySink = dyn Fn(&str, &Value) + Send + Sync;

static NOTIFY_SINK: Mutex<Option<Arc<NotifySink>>> = Mutex::new(None);

/// 安装（或用 `None` 卸下）通知汇聚点。
///
/// 只能在业务开始前调用一次——进程级全局状态，中间更换会让一个任务的通知
/// 一半走旧通道、一半走新通道。
pub fn set_notify_sink(sink: Option<Arc<NotifySink>>) {
    let mut guard = match NOTIFY_SINK.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    *guard = sink;
}

/// 发出一条通知。
///
/// 未安装汇聚点时退回「写 stdout 的 JSON-RPC 通知行」，即 sidecar 的历史行为。
pub fn emit_notification(method: &str, params: Value) {
    let sink = {
        let guard = match NOTIFY_SINK.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.clone()
    };

    match sink {
        Some(sink) => sink(method, &params),
        None => {
            let message = rpc::notification(method, params);
            let _ = write_stdout_line(&message);
        }
    }
}
