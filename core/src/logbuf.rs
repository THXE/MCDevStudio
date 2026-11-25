//! 日志环形缓冲。
//!
//! 游戏进程的 stdout/stderr 由后台线程持续读取后写入这里，
//! 前端通过 `log.history` 拉取、`log.drain` 增量获取。
//!
//! 为什么必须持续读：管道缓冲区约 64KB，写满后游戏会阻塞在 write 上，
//! Windows 会把窗口判定为「未响应」。这是本模块存在的根本原因。

use std::collections::VecDeque;
use std::sync::Mutex;

/// 最多保留的行数，超出丢弃最早的
const MAX_LINES: usize = 20000;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    pub seq: u64,
    pub time: String,
    pub source: String,
    pub text: String,
}

struct Buffer {
    lines: VecDeque<LogLine>,
    next_seq: u64,
}

static BUFFER: Mutex<Buffer> = Mutex::new(Buffer {
    lines: VecDeque::new(),
    next_seq: 1,
});

/// 追加一行日志。source 取值：stdout / stderr / tcp / file / system
pub fn push(source: &str, text: &str) {
    let Ok(mut buffer) = BUFFER.lock() else {
        return;
    };

    let seq = buffer.next_seq;
    buffer.next_seq += 1;

    buffer.lines.push_back(LogLine {
        seq,
        time: crate::game::now_iso8601(),
        source: source.to_string(),
        text: text.to_string(),
    });

    while buffer.lines.len() > MAX_LINES {
        buffer.lines.pop_front();
    }
}

/// 取全部历史
pub fn history() -> Vec<LogLine> {
    BUFFER
        .lock()
        .map(|b| b.lines.iter().cloned().collect())
        .unwrap_or_default()
}

/// 取 seq 之后的新行（增量拉取）
pub fn since(seq: u64) -> Vec<LogLine> {
    BUFFER
        .lock()
        .map(|b| {
            b.lines
                .iter()
                .filter(|l| l.seq > seq)
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

/// 当前最大 seq
pub fn latest_seq() -> u64 {
    BUFFER
        .lock()
        .map(|b| b.next_seq.saturating_sub(1))
        .unwrap_or(0)
}

pub fn clear() {
    if let Ok(mut buffer) = BUFFER.lock() {
        buffer.lines.clear();
    }
}

pub fn count() -> usize {
    BUFFER.lock().map(|b| b.lines.len()).unwrap_or(0)
}
