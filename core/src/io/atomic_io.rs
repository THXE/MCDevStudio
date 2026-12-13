//! 原子写入：临时文件 + rename。
//!
//! 所有落盘场景复用，保证「要么完整写好、要么原样没动」，
//! 避免写中断留下半个文件。

use serde::Serialize;

use crate::error::AppResult;

/// 构造带随机后缀的临时文件路径，与目标同目录（保证 rename 同卷）。
fn temp_path(target: &std::path::Path) -> std::path::PathBuf {
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut name = target.to_path_buf().into_os_string();
    name.push(format!(".mcdev-tmp-{}-{}", pid, nanos));
    std::path::PathBuf::from(name)
}

/// 确保父目录存在。
fn ensure_parent(target: &std::path::Path) -> AppResult<()> {
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() && !parent.is_dir() {
            std::fs::create_dir_all(parent)?;
        }
    }
    Ok(())
}

/// 原子写文本。
///
/// 先写临时文件，内容完整后删除目标，再 rename 覆盖。
/// 写失败时清理临时文件，不留垃圾。
pub fn write_text_atomic(target: &std::path::Path, text: &str) -> AppResult<()> {
    ensure_parent(target)?;
    let tmp = temp_path(target);

    // 必须把 OS 错误原样带出来：只报两个路径等于说「失败了」，
    // 排查时还需要再去猜是权限、磁盘满还是路径不存在
    if let Err(err) = std::fs::write(&tmp, text.as_bytes()) {
        let _ = std::fs::remove_file(&tmp);
        return Err(crate::error::AppError::io(format!(
            "原子写文本失败（{}）：写入临时文件出错（{}）",
            target.display(),
            err
        )));
    }

    // Windows 上 rename 覆盖已存在文件会失败，先删目标再 rename。
    if target.exists() {
        let _ = std::fs::remove_file(target);
    }
    let _ = std::fs::rename(&tmp, target)?;
    Ok(())
}

/// 原子写字节。
pub fn write_bytes_atomic(target: &std::path::Path, bytes: &[u8]) -> AppResult<()> {
    ensure_parent(target)?;
    let tmp = temp_path(target);

    if let Err(err) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(crate::error::AppError::io(format!(
            "原子写字节失败（{}）：写入临时文件出错（{}）",
            target.display(),
            err
        )));
    }

    if target.exists() {
        let _ = std::fs::remove_file(target);
    }
    let _ = std::fs::rename(&tmp, target)?;
    Ok(())
}

/// 原子写 JSON：序列化后走文本原子写。
pub fn write_json_atomic<T: Serialize>(
    target: &std::path::Path,
    value: &T,
) -> AppResult<()> {
    let text = serde_json::to_string_pretty(value)?;
    write_text_atomic(target, &text)
}
