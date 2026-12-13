//! 交互问答与危险操作确认。
//!
//! 两条硬约束：
//!
//! 1. **只有 stdin 是终端时才允许追问**。管道/脚本里追问会挂住，
//!    所以非交互模式下缺参数必须立刻报错（CLI-PRD 5.3「不得意外进入交互流程」）。
//! 2. **危险操作必须显式确认**，`--yes` 是脚本里的代理确认；两者都没有时，
//!    非交互环境一律拒绝执行，而不是「默认同意」。

use crate::error::{CliError, CliResult};
use std::io::{BufRead, IsTerminal, Write};

pub fn interactive() -> bool {
    std::io::stdin().is_terminal()
}

/// 追问一个值；`default` 非空时回车即采用。
pub fn ask(label: &str, default: Option<&str>) -> CliResult<String> {
    if !interactive() {
        return Err(CliError::usage(format!(
            "非交互模式无法询问「{}」，请用参数指定",
            label
        )));
    }

    match default {
        Some(value) if !value.is_empty() => {
            eprint!("{} [{}]: ", label, value);
        }
        _ => eprint!("{}: ", label),
    }
    let _ = std::io::stderr().flush();

    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line).is_err() {
        return Err(CliError::cancelled("已取消"));
    }
    let value = line.trim().to_string();

    if value.is_empty() {
        match default {
            Some(default) if !default.is_empty() => Ok(default.to_string()),
            _ => Err(CliError::usage(format!("「{}」不能为空", label))),
        }
    } else {
        Ok(value)
    }
}

/// 取一个必填值：参数 > 交互追问 > 内置默认（仅非交互模式）。
///
/// 非交互模式下**有默认值就直接用**，不再报错：脚本里 `--type` 这种带默认值的
/// 选项省略是正常写法，为它失败只会逼用户把所有默认值又抄一遍。
pub fn value_or_ask(
    explicit: Option<String>,
    label: &str,
    default: Option<&str>,
) -> CliResult<String> {
    if let Some(value) = explicit {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }

    if interactive() {
        return ask(label, default);
    }

    match default {
        Some(value) if !value.is_empty() => Ok(value.to_string()),
        _ => Err(CliError::usage(format!(
            "非交互模式必须指定「{}」",
            label
        ))),
    }
}

/// 确认一项危险操作。
///
/// 返回 `Ok(())` 表示可以继续；`Err` 里可能是 `用户取消`（退出码 8），
/// 也可能是「非交互模式且没有 --yes」（退出码 2）。
pub fn confirm(question: &str, assume_yes: bool) -> CliResult<()> {
    if assume_yes {
        return Ok(());
    }
    if !interactive() {
        return Err(CliError::usage(format!(
            "非交互模式下不会自动确认危险操作，请加 --yes（待确认：{}）",
            question
        )));
    }

    eprint!("{} [y/N]: ", question);
    let _ = std::io::stderr().flush();

    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line).is_err() {
        return Err(CliError::cancelled("已取消"));
    }

    match line.trim().to_ascii_lowercase().as_str() {
        "y" | "yes" | "是" => Ok(()),
        _ => Err(CliError::cancelled("已取消")),
    }
}
