//! 用系统程序打开目录。
//!
//! CLI-PRD 16.8：外部进程启动必须使用**明确的可执行文件路径与参数**，
//! 不许拼接 shell 命令字符串。因此这里：
//!
//! - 用 `%SystemRoot%\explorer.exe` 的绝对路径，而不是裸 `explorer`
//!   （PATH 被改坏时裸名会 ENOENT，而 PE 的搜索顺序还可能被当前目录劫持）；
//! - 用参数数组，不经过 `cmd /c`（`cmd` 会把路径里的 `&`、`^`、`(` 当控制符，
//!   既是功能错误也是命令注入面）；
//! - 只在 `'spawn'` 成功时就算成功——`explorer.exe` 是常驻 GUI，
//!   等它退出的调用会一直挂着。

use crate::error::{CliError, CliResult};
use std::path::Path;

#[cfg(windows)]
pub fn open_directory(dir: &Path) -> CliResult<()> {
    use std::process::{Command, Stdio};

    let explorer = std::env::var_os("SystemRoot")
        .map(|root| Path::new(&root).join("explorer.exe"))
        .unwrap_or_else(|| Path::new("explorer.exe").to_path_buf());

    let mut child = Command::new(&explorer)
        .arg(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| {
            CliError::launch(format!(
                "无法启动资源管理器（{}）：{}",
                explorer.display(),
                err
            ))
        })?;

    // 不等退出，但回收句柄，避免僵尸句柄留着
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(not(windows))]
pub fn open_directory(dir: &Path) -> CliResult<()> {
    use std::process::{Command, Stdio};

    Command::new("xdg-open")
        .arg(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| CliError::launch(format!("无法打开目录：{}", err)))?;
    Ok(())
}
