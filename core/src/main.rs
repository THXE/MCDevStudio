//! MCDevStudio 业务内核（sidecar 入口）。
//!
//! 通过 stdio 收发按行分隔的 JSON-RPC 2.0 消息。业务实现全在库（`lib.rs`）里，
//! 本文件只负责「读一行 → 分发 → 写一行」的传输层。

use mcdev_core::{rpc, runtime, write_stdout_line};
use std::io::BufRead;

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
            Ok(req) => rpc::dispatch(req, mcdev_core::route::route),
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
