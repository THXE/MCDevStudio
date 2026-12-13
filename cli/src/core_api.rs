//! 对共享内核业务入口的薄封装。
//!
//! CLI 不复制任何业务规则：所有操作都走 `mcdev_core::route::route`——也就是
//! Desktop 通过 stdio + JSON-RPC 打到的同一个函数。区别只是这里跳过了
//! 「序列化成 JSON 行再解析回来」这一步（同进程，没必要）。

use crate::error::{CliError, CliResult};
use mcdev_core::rpc::Request;
use serde_json::Value;

/// 调用一个内核方法。
pub fn call(method: &str, params: Value) -> CliResult<Value> {
    let request = Request {
        id: None,
        method: method.to_string(),
        params,
    };
    mcdev_core::route::route(request).map_err(CliError::from)
}

/// 组装参数对象，`Value::Null` 的项自动省略。
///
/// 内核用 `opt_str` / `get(...)` 判断「有没有传」，传 `null` 与省略在个别
/// 方法里语义不同（例如 `project.update` 的 `gameId: ""` 表示清空），
/// 所以这里只做「没值就不传」，不做更聪明的推断。
pub fn params(pairs: &[(&str, Value)]) -> Value {
    let mut map = serde_json::Map::new();
    for (key, value) in pairs {
        if value.is_null() {
            continue;
        }
        map.insert((*key).to_string(), value.clone());
    }
    Value::Object(map)
}

/// 数据根目录（内核认 `--data-dir` 覆盖后的结果）
pub fn data_root() -> CliResult<std::path::PathBuf> {
    mcdev_core::data::config::data_root().map_err(CliError::from)
}
