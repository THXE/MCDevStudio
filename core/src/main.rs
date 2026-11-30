//! MCDevStudio 业务内核。
//! 通过 stdio 收发按行分隔的 JSON-RPC 2.0 消息。

// 按职责分层的子模块：
//   io       —— 底层原语（原子写、哈希）
//   data     —— 数据格式与持久化（配置、NBT、gitignore、zip）
//   domain   —— 领域模型与注册表（游戏、项目、模板、世界、登录态）
//   runtime  —— 运行时与测试会话（启动、会话、日志通道、热重载）
//   transfer —— 传输与安装（下载校验提交、导出）
mod data;
mod domain;
mod error;
mod io;
mod runtime;
mod route;
mod rpc;
mod transfer;

use std::io::{BufRead, Write};
use std::sync::Mutex;

/// stdout 的全局写锁。
///
/// 主循环回响应、导出线程发进度通知，两个线程写同一个 stdout。没有共享锁时
/// 两行可能交错成半行，前端按行解析 JSON 就会炸——而且这种错只在导出时偶发，
/// 极难复现。所以所有整行写都必须经过 [`write_stdout_line`]。
static STDOUT_LOCK: Mutex<()> = Mutex::new(());

/// 持锁写一整行 JSON 并 flush。
///
/// 接收 `&Value` 而不是 `&str`：序列化也放进锁内，调用方就没机会「先序列化、
/// 再加换行」各写一次。锁覆盖「序列化 + 写 + flush」全程——只写不 flush 时，
/// 另一线程的 flush 可能先把本行推出去一半；反之则可能丢内容。
pub fn write_stdout_line(value: &serde_json::Value) -> std::io::Result<()> {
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

fn main() {
    // 启动后主动发一条 ready 通知，Electron 侧据此解锁界面
    let ready = rpc::notification(
        "core.ready",
        serde_json::json!({ "version": env!("CARGO_PKG_VERSION") }),
    );
    let _ = write_stdout_line(&ready);

    let stdin = std::io::stdin();

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let response = match rpc::Request::parse(trimmed) {
            Ok(req) => rpc::dispatch(req, route::route),
            Err(err) => rpc::failure(None, &err),
        };

        if write_stdout_line(&response).is_err() {
            break;
        }
    }

    // 主进程关闭 stdin 表示正在退出。
    // 必须在这里把测试会话收掉：游戏进程是本内核的子进程，
    // 内核一退出它就变成孤儿——下次启动时内存里的会话记录已丢失，
    // 界面上会误以为没有测试在跑，从而放出第二个游戏。
    runtime::session::stop().ok();
}
