//! 统一错误类型、JSON 错误码与退出码。
//!
//! 契约见 CLI-PRD 15.3：内核内部可以细分错误，**对外只允许映射到固定的 9 个
//! 退出码**；JSON 模式下的 `error.code` 也必须稳定（脚本会按它分支）。

use mcdev_core::error::{AppError, ErrorKind};

pub const EXIT_GENERAL: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_NOT_FOUND: i32 = 3;
pub const EXIT_CONFLICT: i32 = 4;
pub const EXIT_PERMISSION: i32 = 5;
/// 网络错误：`game download` 接入后使用（当前下载能力在主进程）
#[allow(dead_code)]
pub const EXIT_NETWORK: i32 = 6;
pub const EXIT_CONFIG: i32 = 7;
pub const EXIT_CANCELLED: i32 = 8;
pub const EXIT_LAUNCH: i32 = 9;

#[derive(Debug, Clone)]
pub struct CliError {
    /// 稳定的机器可读错误码（`RESOURCE_NOT_FOUND` 等）
    pub code: &'static str,
    /// 直接给用户看的中文说明
    pub message: String,
    /// 进程退出码
    pub exit: i32,
    /// 可选的处理建议，只在 human 模式下打印
    pub hint: Option<String>,
    /// 可选的附加数据（例如 `doctor` 的诊断清单）。
    /// 失败时也会出现在 JSON 的 `data` 字段里——协议形状不变，只是不再是 null。
    pub data: Option<serde_json::Value>,
}

impl CliError {
    fn new(code: &'static str, message: impl Into<String>, exit: i32) -> Self {
        Self {
            code,
            message: message.into(),
            exit,
            hint: None,
            data: None,
        }
    }

    pub fn with_data(mut self, data: serde_json::Value) -> Self {
        self.data = Some(data);
        self
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    /// 命令参数错误（退出码 2）
    pub fn usage(message: impl Into<String>) -> Self {
        Self::new("INVALID_ARGUMENT", message, EXIT_USAGE)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("RESOURCE_NOT_FOUND", message, EXIT_NOT_FOUND)
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new("RESOURCE_CONFLICT", message, EXIT_CONFLICT)
    }

    pub fn permission(message: impl Into<String>) -> Self {
        Self::new("PERMISSION_DENIED", message, EXIT_PERMISSION)
    }

    pub fn config(message: impl Into<String>) -> Self {
        Self::new("CONFIG_ERROR", message, EXIT_CONFIG)
    }

    pub fn cancelled(message: impl Into<String>) -> Self {
        Self::new("USER_CANCELLED", message, EXIT_CANCELLED)
    }

    pub fn launch(message: impl Into<String>) -> Self {
        Self::new("PROCESS_LAUNCH_FAILED", message, EXIT_LAUNCH)
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new("NOT_SUPPORTED", message, EXIT_GENERAL)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new("IO_ERROR", message, EXIT_GENERAL)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL_ERROR", message, EXIT_GENERAL)
    }
}

/// 内核错误 → CLI 错误。
///
/// 内核的 6 个 `ErrorKind` 是业务语义，CLI 的 9 个退出码是协议语义，两者不是
/// 一一对应：`Io` 里既可能是「文件不存在」也可能是「没有权限」。这里只做能
/// 从 `kind` 直接判定的映射，其余落到通用错误，由具体命令在必要时改判
/// （例如 `config` 域的 `InvalidParam` 一律是配置错误）。
impl From<AppError> for CliError {
    fn from(value: AppError) -> Self {
        let message = value.message.clone();
        match value.kind {
            ErrorKind::InvalidParam => CliError::usage(message),
            ErrorKind::NotFound => CliError::not_found(message),
            ErrorKind::Conflict => CliError::conflict(message),
            ErrorKind::Unsupported => CliError::unsupported(message),
            ErrorKind::Io => CliError::io(message),
            ErrorKind::Internal => CliError::internal(message),
        }
    }
}

impl From<std::io::Error> for CliError {
    fn from(value: std::io::Error) -> Self {
        match value.kind() {
            std::io::ErrorKind::PermissionDenied => CliError::permission("没有访问权限"),
            std::io::ErrorKind::NotFound => CliError::not_found("文件或目录不存在"),
            _ => CliError::io(format!("文件操作失败：{}", value)),
        }
    }
}

impl From<serde_json::Error> for CliError {
    fn from(value: serde_json::Error) -> Self {
        CliError::internal(format!("数据格式错误：{}", value))
    }
}

pub type CliResult<T> = Result<T, CliError>;
