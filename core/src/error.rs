//! 统一错误类型。
//!
//! 错误码与 `IMPLEMENTATION.md` §3.3 的约定一致，前端按 `kind` 分支。

use serde::Serialize;
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    InvalidParam,
    NotFound,
    Conflict,
    AuthRequired,
    AuthExpired,
    AuthChallenge,
    Network,
    Io,
    Unsupported,
    Internal,
}

impl ErrorKind {
    pub fn code(self) -> i32 {
        match self {
            ErrorKind::InvalidParam => 1,
            ErrorKind::NotFound => 2,
            ErrorKind::Conflict => 3,
            ErrorKind::AuthRequired => 4,
            ErrorKind::AuthExpired => 5,
            ErrorKind::AuthChallenge => 6,
            ErrorKind::Network => 7,
            ErrorKind::Io => 8,
            ErrorKind::Unsupported => 9,
            ErrorKind::Internal => 10,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ErrorKind::InvalidParam => "InvalidParam",
            ErrorKind::NotFound => "NotFound",
            ErrorKind::Conflict => "Conflict",
            ErrorKind::AuthRequired => "AuthRequired",
            ErrorKind::AuthExpired => "AuthExpired",
            ErrorKind::AuthChallenge => "AuthChallenge",
            ErrorKind::Network => "Network",
            ErrorKind::Io => "Io",
            ErrorKind::Unsupported => "Unsupported",
            ErrorKind::Internal => "Internal",
        }
    }
}

#[derive(Debug)]
pub struct AppError {
    pub kind: ErrorKind,
    /// 直接面向用户的中文提示
    pub message: String,
    /// 附加信息，随响应返回给前端做分支判断
    pub data: Option<serde_json::Value>,
}

impl AppError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            data: None,
        }
    }

    pub fn with_data(mut self, data: serde_json::Value) -> Self {
        self.data = Some(data);
        self
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::InvalidParam, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotFound, message)
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Conflict, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Internal, message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Io, message)
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Unsupported, message)
    }

    pub fn to_json(&self) -> serde_json::Value {
        let mut error = serde_json::json!({
            "code": self.kind.code(),
            "message": self.message,
            "data": { "kind": self.kind.as_str() },
        });

        if let Some(extra) = &self.data {
            if let Some(obj) = error.get_mut("data").and_then(|v| v.as_object_mut()) {
                if let Some(extra_obj) = extra.as_object() {
                    for (k, v) in extra_obj {
                        obj.insert(k.clone(), v.clone());
                    }
                }
            }
        }

        error
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.kind.as_str(), self.message)
    }
}

impl std::error::Error for AppError {}

impl From<std::io::Error> for AppError {
    fn from(value: std::io::Error) -> Self {
        let message = match value.kind() {
            std::io::ErrorKind::NotFound => "文件或目录不存在".to_string(),
            std::io::ErrorKind::PermissionDenied => "没有访问权限".to_string(),
            _ => format!("文件操作失败：{}", value),
        };
        AppError::new(ErrorKind::Io, message)
    }
}

impl From<serde_json::Error> for AppError {
    fn from(value: serde_json::Error) -> Self {
        AppError::internal(format!("数据格式错误：{}", value))
    }
}

pub type AppResult<T> = Result<T, AppError>;

/// 供 future 阶段使用的可序列化错误体
#[derive(Serialize)]
pub struct ErrorPayload {
    pub code: i32,
    pub message: String,
}
