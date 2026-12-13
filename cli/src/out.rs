//! 输出层：human / json 双通道、表格、进度、颜色。
//!
//! 契约（CLI-PRD 14.3 / 15.2）：
//!
//! - **stdout 只承载命令结果**：json 模式下就是那一个 `{success,data,error}` 对象；
//! - **stderr 承载诊断信息**（进度、提示、警告），json 模式下也一样；
//! - human 模式下结果与提示都给人看，但进度类信息仍然走 stderr，
//!   这样 `mcdve ... > result.txt` 不会把进度条写进文件。

use crate::error::CliError;
use serde_json::Value;
use std::io::{IsTerminal, Write};
use std::sync::Mutex;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Human,
    Json,
}

pub struct Out {
    pub format: Format,
    pub color: bool,
    pub quiet: bool,
    pub verbose: bool,
}

impl Out {
    pub fn new(format: Format, color: bool, quiet: bool, verbose: bool) -> Self {
        Self {
            format,
            color,
            quiet,
            verbose,
        }
    }

    pub fn is_json(&self) -> bool {
        self.format == Format::Json
    }

    fn paint(&self, code: &str, text: &str) -> String {
        if self.color {
            format!("\u{1b}[{}m{}\u{1b}[0m", code, text)
        } else {
            text.to_string()
        }
    }

    pub fn green(&self, text: &str) -> String {
        self.paint("32", text)
    }

    pub fn yellow(&self, text: &str) -> String {
        self.paint("33", text)
    }

    pub fn red(&self, text: &str) -> String {
        self.paint("31", text)
    }

    pub fn dim(&self, text: &str) -> String {
        self.paint("90", text)
    }

    pub fn bold(&self, text: &str) -> String {
        self.paint("1", text)
    }

    /* ────────────────── 结果输出 ────────────────── */

    /// 输出命令结果。
    ///
    /// human 模式下什么都不做——人类可读内容由命令自己边算边打印；
    /// json 模式下这是**唯一**允许写 stdout 的地方。
    pub fn ok(&self, data: Value) {
        if self.is_json() {
            println!(
                "{}",
                serde_json::json!({ "success": true, "data": data, "error": Value::Null })
            );
        }
    }

    /// 输出失败结果并返回进程退出码。
    pub fn fail(&self, error: &CliError) -> i32 {
        if self.is_json() {
            println!(
                "{}",
                serde_json::json!({
                    "success": false,
                    "data": error.data.clone().unwrap_or(Value::Null),
                    "error": { "code": error.code, "message": error.message },
                })
            );
        } else {
            eprintln!("{} {}", self.red("错误："), error.message);
            if let Some(hint) = &error.hint {
                eprintln!("{} {}", self.dim("提示："), hint);
            }
        }
        error.exit
    }

    /* ────────────────── human 输出 ────────────────── */

    /// 打印一行正文（json 模式下忽略）
    pub fn line(&self, text: &str) {
        if !self.is_json() {
            println!("{}", text);
        }
    }

    pub fn blank(&self) {
        if !self.is_json() {
            println!();
        }
    }

    /// 标题行
    pub fn head(&self, text: &str) {
        if !self.is_json() {
            println!("{}", self.bold(text));
        }
    }

    /// 键值对：`名称  值`（名称列按显示宽度对齐，中文标签也整齐）
    pub fn kv(&self, key: &str, value: &str) {
        if !self.is_json() {
            let target = width(key).max(16) + 2;
            println!("{}{}", pad(key, target), value);
        }
    }

    /// 表格：按显示宽度对齐（中日韩全角字符占两列）
    pub fn table(&self, headers: &[&str], rows: &[Vec<String>]) {
        if self.is_json() {
            return;
        }
        let mut widths: Vec<usize> = headers.iter().map(|h| width(h)).collect();
        for row in rows {
            for (index, cell) in row.iter().enumerate() {
                if index < widths.len() {
                    widths[index] = widths[index].max(width(cell));
                }
            }
        }

        let mut header_line = String::new();
        for (index, head) in headers.iter().enumerate() {
            header_line.push_str(&pad(head, widths[index] + 2));
        }
        println!("{}", self.dim(header_line.trim_end()));

        for row in rows {
            let mut line = String::new();
            for (index, cell) in row.iter().enumerate() {
                let last = index + 1 == row.len();
                let padded = pad(cell, widths[index] + 2);
                line.push_str(if last { padded.trim_end() } else { &padded });
            }
            println!("{}", line.trim_end());
        }
    }

    /// 状态标记行：`[OK] 数据目录 …`
    pub fn status(&self, level: Status, label: &str, detail: &str) {
        if self.is_json() {
            return;
        }
        let tag = match level {
            Status::Ok => self.green("[OK]"),
            Status::Warn => self.yellow("[WARN]"),
            Status::Fail => self.red("[FAIL]"),
            Status::Skip => self.dim("[SKIP]"),
        };
        if detail.is_empty() {
            println!("{} {}", tag, label);
        } else {
            println!("{} {}: {}", tag, label, detail);
        }
    }

    /// 诊断/提示信息，永远写 stderr（`--quiet` 时静默）
    pub fn note(&self, text: &str) {
        if !self.quiet {
            let _ = writeln!(std::io::stderr(), "{}", text);
        }
    }

    pub fn warn(&self, text: &str) {
        if !self.quiet {
            let _ = writeln!(std::io::stderr(), "{} {}", self.yellow("注意："), text);
        }
    }

    pub fn verbose(&self, text: &str) {
        if self.verbose {
            let _ = writeln!(std::io::stderr(), "{} {}", self.dim("[debug]"), text);
        }
    }

    /// 最终提示（human 模式写 stderr，避免污染 `> file` 的结果）
    pub fn done(&self, text: &str) {
        if !self.is_json() && !self.quiet {
            let _ = writeln!(std::io::stderr(), "{}", text);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Ok,
    Warn,
    Fail,
    Skip,
}

/// 终端显示宽度：全角字符按 2 列计
pub fn width(text: &str) -> usize {
    text.chars().map(char_width).sum()
}

fn char_width(c: char) -> usize {
    let code = c as u32;
    // 常见全角/宽字符区间（中日韩 + 全角标点 + 表意文字扩展）
    let wide = (0x1100..=0x115F).contains(&code)
        || (0x2E80..=0x303E).contains(&code)
        || (0x3041..=0x33FF).contains(&code)
        || (0x3400..=0x4DBF).contains(&code)
        || (0x4E00..=0x9FFF).contains(&code)
        || (0xA000..=0xA4CF).contains(&code)
        || (0xAC00..=0xD7A3).contains(&code)
        || (0xF900..=0xFAFF).contains(&code)
        || (0xFE30..=0xFE4F).contains(&code)
        || (0xFF00..=0xFF60).contains(&code)
        || (0xFFE0..=0xFFE6).contains(&code)
        || (0x1F300..=0x1F64F).contains(&code)
        || (0x1F900..=0x1F9FF).contains(&code)
        || (0x20000..=0x3FFFD).contains(&code);
    if wide {
        2
    } else {
        1
    }
}

fn pad(text: &str, width_target: usize) -> String {
    let current = width(text);
    let mut out = text.to_string();
    for _ in current..width_target {
        out.push(' ');
    }
    out
}

/* ────────────────── 后台通知汇聚 ────────────────── */

#[derive(Default)]
struct NotifyState {
    /// 终态通知：`(method, params)`，例如 `("export.done", {...})`
    terminal: Option<(String, Value)>,
    /// 用于限制进度重绘频率
    last_percent: Option<i64>,
}

/// 长任务（导出、校验）的进度汇聚点。
///
/// 内核在**后台线程**上调用它，所以内部状态必须自己加锁；它也只做两件事：
/// 记录终态，以及在 human 模式下打一行进度。json 模式下**绝不**碰 stdout。
pub struct Notifier {
    progress: Mutex<NotifyState>,
    human: bool,
    quiet: bool,
    tty: bool,
    color: bool,
}

impl Notifier {
    pub fn new(out: &Out) -> Self {
        Self {
            progress: Mutex::new(NotifyState::default()),
            human: !out.is_json(),
            quiet: out.quiet,
            tty: std::io::stderr().is_terminal(),
            color: out.color,
        }
    }

    pub fn handle(&self, method: &str, params: &Value) {
        let terminal = matches!(
            method,
            "export.done" | "export.failed" | "export.cancelled"
        );

        let mut guard = match self.progress.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };

        if terminal {
            guard.terminal = Some((method.to_string(), params.clone()));
            return;
        }

        if !self.human || self.quiet || !self.tty {
            return;
        }

        let percent = params
            .get("percent")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        // 只在百分比真的变了才重绘：条目级进度会一秒几十次
        if guard.last_percent == Some(percent) {
            return;
        }
        guard.last_percent = Some(percent);

        let current = params
            .get("currentFile")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let name = if current.is_empty() {
            String::new()
        } else {
            short_path(current, 48)
        };

        let filled = (percent.clamp(0, 100) / 4) as usize;
        let bar = format!(
            "[{}{}] {:>3}%",
            if self.color { "█".to_string() } else { "#".to_string() }.repeat(filled),
            "-".repeat(25 - filled.min(25)),
            percent
        );
        let mut err = std::io::stderr();
        let _ = write!(err, "\r{}\u{1b}[K {}", bar, name);
        let _ = err.flush();
    }

    /// 取走终态通知（只成功一次）
    pub fn take_terminal(&self) -> Option<(String, Value)> {
        let mut guard = match self.progress.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.terminal.take()
    }

    pub fn clear_progress_line(&self) {
        if self.human && !self.quiet && self.tty {
            let mut err = std::io::stderr();
            let _ = write!(err, "\r\u{1b}[K");
            let _ = err.flush();
        }
    }
}

/// 进度行里只显示路径尾部，避免整行被长路径挤满
fn short_path(path: &str, keep: usize) -> String {
    if width(path) <= keep {
        return path.to_string();
    }
    let chars: Vec<char> = path.chars().collect();
    let mut out = String::from("…");
    let tail: String = chars[chars.len().saturating_sub(keep)..].iter().collect();
    out.push_str(&tail);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 中文按两列计，否则表格在终端里会错位
    #[test]
    fn cjk_counts_two_columns() {
        assert_eq!(width("abc"), 3);
        assert_eq!(width("测试"), 4);
        assert_eq!(width("测a"), 3);
        assert_eq!(width(""), 0);
    }

    #[test]
    fn pad_fills_until_target_width() {
        assert_eq!(pad("a", 4), "a   ");
        // 「测」占两列，补到宽度 6 需要再加 4 个空格
        assert_eq!(pad("测", 6), "测    ");
        // 已超宽不再截断
        assert_eq!(pad("测试", 2), "测试");
    }
}
