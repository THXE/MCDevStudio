//! JSON-RPC 2.0 分发。按行分隔，stdio 传输。

use crate::error::{AppError, AppResult, ErrorKind};
use serde_json::{json, Value};

pub struct Request {
    pub id: Option<Value>,
    pub method: String,
    pub params: Value,
}

impl Request {
    pub fn parse(line: &str) -> AppResult<Self> {
        let value: Value = serde_json::from_str(line)
            .map_err(|e| AppError::invalid(format!("请求不是合法 JSON：{}", e)))?;

        let method = value
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::invalid("缺少 method 字段"))?
            .to_string();

        Ok(Self {
            id: value.get("id").cloned(),
            method,
            params: value.get("params").cloned().unwrap_or(Value::Null),
        })
    }

    /// 取必填字符串参数
    pub fn str_param(&self, key: &str) -> AppResult<String> {
        self.params
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| AppError::invalid(format!("缺少参数 {}", key)))
    }

    /// 取可选字符串参数
    pub fn opt_str(&self, key: &str) -> Option<String> {
        self.params
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.params.get(key)
    }
}

pub fn success(id: Option<Value>, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

pub fn failure(id: Option<Value>, error: &AppError) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": error.to_json() })
}

pub fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

/// 把错误统一收敛成 JSON 响应，避免主循环 panic
pub fn dispatch(req: Request, router: fn(Request) -> AppResult<Value>) -> Value {
    let id = req.id.clone();
    match router(req) {
        Ok(result) => success(id, result),
        Err(error) => {
            // 内部错误额外输出到 stderr 便于排查，但不把堆栈透给前端
            if error.kind == ErrorKind::Internal {
                eprintln!("[core] internal error: {}", error.message);
            }
            failure(id, &error)
        }
    }
}
