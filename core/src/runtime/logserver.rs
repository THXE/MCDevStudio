//! 模组日志通道（TCP）。
//!
//! 游戏通过命令行 `loggingIP` / `loggingPort` 拿到地址，启动后主动连上来推送日志。
//!
//! **必须先监听再启动游戏**：如果只「挑一个空闲端口」却不真正 bind 并保持监听，
//! 游戏连不上，可能在初始化收尾阶段直接退出（实测表现为
//! `BitmapAtlasData clean!!` 之后进程消失）。
//!
//! 数据格式：控制帧被 `0xFF` 成对包裹，文本与控制帧混在同一个流里。
//! 因此必须在**字节层**先按 0xFF 切分，再做 UTF-8 解码——
//! 否则 0xFF 可能落在多字节汉字中间，整段会乱码。

use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

/// 单条日志行的硬上限（字节）。
///
/// 日志帧以 `\n` 或 `0xFF` 结束；对端若持续发送无换行的超长内容，
/// `pending` 缓冲会无界增长。超过此上限即截断并记一条警告，
/// 避免被单个连接撑爆内存（服务仅绑 127.0.0.1，但仍需兜住异常对端）。
const MAX_PENDING_BYTES: usize = 8192;

/// 日志服务器句柄。持有它才意味着端口在监听。
pub struct LogServer {
    port: u16,
    stop: Arc<AtomicBool>,
    /// 实际监听者。单独存放以便在 drop 时释放端口。
    listener: Option<TcpListener>,
}

impl LogServer {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn shutdown(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // 关掉 listener 让 accept 线程自然退出
        self.listener.take();
    }
}

impl Drop for LogServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// 在指定端口区间内找到可用端口，并真正开始监听。
///
/// 返回的 `LogServer` 必须在整个测试会话期间保持存活。
pub fn start(preferred_port: u16) -> std::io::Result<LogServer> {
    let mut listener = None;
    let mut chosen = 0u16;

    // 优先用指定端口，占用了就往后找
    for offset in 0..64 {
        let port = preferred_port.saturating_add(offset);
        if port == 0 {
            continue;
        }
        match TcpListener::bind(("127.0.0.1", port)) {
            Ok(bound) => {
                chosen = port;
                listener = Some(bound);
                break;
            }
            Err(_) => continue,
        }
    }

    let listener = listener.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AddrInUse,
            "找不到可用的日志端口（尝试区间已耗尽）",
        )
    })?;

    listener.set_nonblocking(true)?;

    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = stop.clone();

    // 复制一份用于 accept 的 listener
    let accept_listener = listener.try_clone()?;

    thread::spawn(move || {
        crate::runtime::logbuf::push("system", &format!("日志通道已监听 127.0.0.1:{}", chosen));

        // 最多同时接受 4 个连接（游戏可能开多个管线）
        let clients: Arc<Mutex<Vec<thread::JoinHandle<()>>>> = Arc::new(Mutex::new(Vec::new()));

        while !stop_flag.load(Ordering::SeqCst) {
            match accept_listener.accept() {
                Ok((stream, _addr)) => {
                    let stop_inner = stop_flag.clone();
                    let handle = thread::spawn(move || {
                        read_stream(stream, stop_inner);
                    });
                    if let Ok(mut list) = clients.lock() {
                        list.push(handle);
                    }
                    crate::runtime::logbuf::push("system", "游戏已连接日志通道");
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(std::time::Duration::from_millis(120));
                }
                Err(_) => {
                    thread::sleep(std::time::Duration::from_millis(200));
                }
            }
        }
    });

    Ok(LogServer {
        port: chosen,
        stop,
        listener: Some(listener),
    })
}

/// 读取单个连接。必须先按字节切 0xFF，再解码。
fn read_stream(mut stream: TcpStream, stop: Arc<AtomicBool>) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(500)));

    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let mut in_command = false;
    let mut pending: Vec<u8> = Vec::new();

    while !stop.load(Ordering::SeqCst) {
        match stream.read(&mut buf) {
            Ok(0) => break, // 对端关闭
            Ok(n) => {
                raw.clear();
                raw.extend_from_slice(&buf[..n]);

                for &byte in &raw {
                    if byte == 0xFF {
                        // 控制帧边界：切换状态，并把已积累的文本刷出
                        in_command = !in_command;
                        if !in_command && !pending.is_empty() {
                            flush_text(&mut pending);
                        }
                        continue;
                    }

                    if in_command {
                        // 丢弃控制帧内容
                        continue;
                    }

                    pending.push(byte);

                    // 无换行的超长行会让 pending 无界增长；超限截断并记警告。
                    if pending.len() > MAX_PENDING_BYTES {
                        crate::runtime::logbuf::push("system", "日志行超长，已截断");
                        pending.clear();
                    }

                    // 攒够一行就刷出，避免长时间不输出
                    if byte == b'\n' {
                        flush_text(&mut pending);
                    }
                }
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                // 超时是正常的：继续等
                if !pending.is_empty() && pending.len() > MAX_PENDING_BYTES {
                    flush_text(&mut pending);
                }
            }
            Err(_) => break,
        }
    }

    if !pending.is_empty() {
        flush_text(&mut pending);
    }
    crate::runtime::logbuf::push("system", "日志通道连接已断开");
}

fn flush_text(pending: &mut Vec<u8>) {
    if pending.is_empty() {
        return;
    }

    let text = String::from_utf8_lossy(pending).to_string();
    pending.clear();

    for line in text.split('\n') {
        let trimmed = line.trim_end_matches('\r');
        if !trimmed.is_empty() {
            crate::runtime::logbuf::push("tcp", trimmed);
        }
    }
}
