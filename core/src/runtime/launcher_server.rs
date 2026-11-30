//! 启动器 RPC 端口监听。
//!
//! 游戏通过 `misc.launcher_port` 指向本地回环端口，启动后会主动连上来。
//! **这个端口必须有服务在监听**，否则游戏在初始化阶段拿不到期望的响应，
//! 会走进错误分支——实测表现为申请 359GB 内存触发断言崩溃：
//!
//! ```text
//! Assertion failed: We failed to allocate 385514533639 bytes.
//! Function: void * __cdecl operator new(unsigned __int64)
//! ```
//!
//! 本模块只负责「接受连接并保持」，完整 RPC 协议（命令 518 查询游戏端口等）
//! 留待联机功能实现时补充。仅仅保持连接就足以让游戏正常走完初始化。

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

pub struct LauncherServer {
    port: u16,
    stop: Arc<AtomicBool>,
    listener: Option<TcpListener>,
}

impl LauncherServer {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn shutdown(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.listener.take();
    }
}

impl Drop for LauncherServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// 在指定端口区间内找到可用端口并开始监听。
pub fn start(preferred_port: u16) -> std::io::Result<LauncherServer> {
    let mut listener = None;
    let mut chosen = 0u16;

    for offset in 0..64 {
        let port = preferred_port.saturating_add(offset);
        if port == 0 {
            continue;
        }
        if let Ok(bound) = TcpListener::bind(("127.0.0.1", port)) {
            chosen = port;
            listener = Some(bound);
            break;
        }
    }

    let listener = listener.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AddrInUse,
            "找不到可用的启动器 RPC 端口",
        )
    })?;

    listener.set_nonblocking(true)?;

    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = stop.clone();
    let accept_listener = listener.try_clone()?;

    thread::spawn(move || {
        crate::runtime::logbuf::push(
            "system",
            &format!("启动器 RPC 已监听 127.0.0.1:{}", chosen),
        );

        while !stop_flag.load(Ordering::SeqCst) {
            match accept_listener.accept() {
                Ok((stream, _)) => {
                    let stop_inner = stop_flag.clone();
                    thread::spawn(move || serve(stream, stop_inner));
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(120));
                }
                Err(_) => thread::sleep(Duration::from_millis(200)),
            }
        }
    });

    Ok(LauncherServer {
        port: chosen,
        stop,
        listener: Some(listener),
    })
}

/// 保持连接并响应基础帧。
///
/// 帧格式（来自调研）：`[2字节长度][2字节命令][payload]`。
/// 命令 518 是「查询游戏端口」，这里先返回成功但端口为 0，
/// 等联机功能实现后再填真实值。
fn serve(mut stream: TcpStream, stop: Arc<AtomicBool>) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_nodelay(true);

    let mut header = [0u8; 4];

    while !stop.load(Ordering::SeqCst) {
        match stream.read_exact(&mut header) {
            Ok(()) => {
                let len = u16::from_le_bytes([header[0], header[1]]) as usize;
                let command = u16::from_le_bytes([header[2], header[3]]);

                // 读掉 payload，避免对端阻塞
                let mut payload = vec![0u8; len.min(64 * 1024)];
                let _ = stream.read_exact(&mut payload);

                // 只处理已知命令，未知命令静默丢弃
                if command == 518 {
                    // 响应：错误码 0 + 端口 int32（先给 0）
                    let body = [0u8, 0, 0, 0, 0, 0, 0];
                    let mut frame = Vec::with_capacity(2 + 7);
                    frame.extend_from_slice(&(body.len() as u16).to_le_bytes());
                    frame.extend_from_slice(&body);
                    if stream.write_all(&frame).is_err() {
                        break;
                    }
                    let _ = stream.flush();
                }
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(_) => break,
        }
    }
}
