//! MCDevStudio 业务内核。
//! 通过 stdio 收发按行分隔的 JSON-RPC 2.0 消息。

mod auth;
mod config;
mod download;
mod error;
mod game;
mod hash;
mod hotreload;
mod launch;
mod leveldata;
mod launcher_server;
mod logbuf;
mod logserver;
mod project;
mod route;
mod rpc;
mod session;
mod template;
mod world;

use std::io::{self, BufRead, Write};

fn main() {
    // 启动后主动发一条 ready 通知，Electron 侧据此解锁界面
    {
        let ready = rpc::notification(
            "core.ready",
            serde_json::json!({ "version": env!("CARGO_PKG_VERSION") }),
        );
        let stdout = io::stdout();
        let mut lock = stdout.lock();
        let _ = writeln!(lock, "{}", ready);
        let _ = lock.flush();
    }

    let stdin = io::stdin();
    let stdout = io::stdout();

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

        let mut lock = stdout.lock();
        if writeln!(lock, "{}", response).is_err() {
            break;
        }
        if lock.flush().is_err() {
            break;
        }
    }

    // 主进程关闭 stdin 表示正在退出。
    // 必须在这里把测试会话收掉：游戏进程是本内核的子进程，
    // 内核一退出它就变成孤儿——下次启动时内存里的会话记录已丢失，
    // 界面上会误以为没有测试在跑，从而放出第二个游戏。
    session::stop().ok();
}
