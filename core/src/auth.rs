//! 登录态与凭据。
//!
//! **职责边界（见 docs/登录与下载.md 第一、五节）**：
//! DPAPI 加解密在 Electron 主进程的 `safeStorage` 里做，Rust 不碰密码学。
//! 主进程把**已解密**的会话 JSON 经 `auth.session.set` 交给内核，内核只负责
//! 原子落盘到 `%LOCALAPPDATA%\MCDevStudio\auth\session.json` 并读回。
//!
//! 载荷字段沿用主进程 `session-store.js` 的约定：
//! `{ version, email, kind, expiresAt, nickname, userId, token?, cookies? }`
//! ——过期时主进程只写元数据、不写 token，所以「没有 token」等价于凭据过期。

use crate::config::{self, Config};
use crate::error::{AppError, AppResult};
use serde_json::{json, Value};

/// 本地占位 token。未登录时用它保证「启动测试」不被登录阻塞。
const LOCAL_PLACEHOLDER_TOKEN: &str = "mcdev-local-session";

/// 本地占位 user_id。room_id = user_id | 0x80000000 仍然成立。
const LOCAL_PLACEHOLDER_USER_ID: u64 = 1;

/* ────────────────────────────── 载荷读取 ────────────────────────────── */

/// 读取会话文件原文。文件不存在返回 `None`，不是错误。
fn load_payload() -> AppResult<Option<Value>> {
    let path = config::auth_session_path()?;
    config::read_json::<Value>(&path)
}

/// 取毫秒时间戳字段（主进程写的是 `Date.now()` 毫秒数）
fn expires_at(payload: &Value) -> Option<i64> {
    let raw = payload.get("expiresAt")?;
    raw.as_i64()
        .or_else(|| raw.as_u64().map(|n| n as i64))
        .or_else(|| raw.as_str().and_then(|s| s.parse::<i64>().ok()))
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 凭据是否已过期：显式 `expired: true`，或 `expiresAt` 已过。
fn is_expired(payload: &Value) -> bool {
    if payload.get("expired").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    match expires_at(payload) {
        Some(deadline) => deadline <= now_ms(),
        // 没有有效期字段就不判定过期，交给 token 是否存在来决定
        None => false,
    }
}

fn payload_token(payload: &Value) -> Option<String> {
    payload
        .get("token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// user_id 从 `userId` 取，兼容数字与字符串两种写法（主进程统一写字符串）
fn payload_user_id(payload: &Value) -> u64 {
    let raw = payload
        .get("userId")
        .or_else(|| payload.get("user_id"))
        .or_else(|| payload.get("id"));
    match raw {
        Some(Value::Number(number)) => number.as_u64().unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<u64>().unwrap_or(0),
        _ => 0,
    }
}

fn payload_text(payload: &Value, keys: &[&str]) -> String {
    keys.iter()
        .find_map(|key| payload.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .unwrap_or_default()
        .to_string()
}

/// 拼出对外可见的用户信息：`{ nickname, id, email }`
fn payload_user(payload: &Value) -> Value {
    let email = payload_text(payload, &["email"]);
    let nickname = {
        let value = payload_text(payload, &["nickname"]);
        if value.is_empty() {
            email.clone()
        } else {
            value
        }
    };
    let user_id = payload_user_id(payload);
    let id = {
        let value = payload_text(payload, &["userId", "user_id"]);
        if value.is_empty() && user_id > 0 {
            user_id.to_string()
        } else {
            value
        }
    };

    json!({ "nickname": nickname, "id": id, "email": email })
}

/// 载荷里是否存在任何可展示的用户身份
fn has_identity(payload: &Value) -> bool {
    !payload_text(payload, &["email"]).is_empty()
        || !payload_text(payload, &["nickname"]).is_empty()
        || payload_user_id(payload) > 0
        || !payload_text(payload, &["userId", "user_id"]).is_empty()
}

/* ────────────────────────────── 对外接口 ────────────────────────────── */

/// 当前登录态：`{ state: 'anonymous' | 'signed' | 'expired', user: {...} | null }`
///
/// 判定规则：
/// * 没有会话文件 / 文件里既无 token 又无身份信息 → `anonymous`
/// * 有 token 且未过期 → `signed`
/// * 其余（有账号记录但无 token，或已过期）→ `expired`
pub fn session_state() -> AppResult<Value> {
    let Some(payload) = load_payload().map_err(|_| {
        AppError::io("登录凭据文件无法解析，请重新登录")
    })? else {
        return Ok(json!({ "state": "anonymous", "user": Value::Null }));
    };

    let has_token = payload_token(&payload).is_some();
    let signed = has_token && !is_expired(&payload);

    if signed {
        return Ok(json!({
            "state": "signed",
            "user": payload_user(&payload),
        }));
    }

    if !has_token && !has_identity(&payload) {
        return Ok(json!({ "state": "anonymous", "user": Value::Null }));
    }

    Ok(json!({
        "state": "expired",
        "user": payload_user(&payload),
    }))
}

/// 写入（或覆盖）会话。文件是主进程解密后的明文 JSON，原子写避免断电留下半截文件。
pub fn save_session(session: &Value) -> AppResult<()> {
    if !session.is_object() {
        return Err(AppError::invalid("会话数据格式不正确"));
    }
    config::ensure_dir(&config::auth_dir()?)?;
    config::write_json_atomic(&config::auth_session_path()?, session)
}

/// 清除会话。文件本就不存在时也算成功。
pub fn clear_session() -> AppResult<()> {
    let path = config::auth_session_path()?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|err| {
            AppError::io(format!("删除登录凭据失败（{}）：{}", err, path.display()))
        })?;
    }
    Ok(())
}

/// 有效会话的真实凭据。过期或未登录时返回 `None`。
fn signed_credentials() -> Option<(String, u64)> {
    let payload = load_payload().ok().flatten()?;
    let token = payload_token(&payload)?;
    if is_expired(&payload) {
        return None;
    }
    let user_id = payload_user_id(&payload);
    if user_id == 0 {
        return None;
    }
    Some((token, user_id))
}

/// 从配置读取会话凭据。
///
/// 返回值：(login_token, user_id)
///
/// 有有效会话时返回真实值；否则回退到本地占位值，保证未登录也能启动单机测试
/// （本地测试不需要真实账号，这是既有行为，不因接入登录而改变）。
pub fn session_credentials(_cfg: &Config) -> (String, u64) {
    match signed_credentials() {
        Some((token, user_id)) => (token, user_id),
        None => (
            LOCAL_PLACEHOLDER_TOKEN.to_string(),
            LOCAL_PLACEHOLDER_USER_ID,
        ),
    }
}

/// 是否已接入真实登录态（供前端显示状态）
pub fn is_authenticated() -> bool {
    signed_credentials().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_and_user_id_parsed_from_string_payload() {
        // 主进程 session-store.js 写的 userId 是字符串
        let payload = json!({
            "version": 1,
            "email": "dev@example.com",
            "expiresAt": now_ms() + 60_000,
            "nickname": "开发者",
            "userId": "12345",
            "token": "abc"
        });
        assert_eq!(payload_token(&payload).as_deref(), Some("abc"));
        assert_eq!(payload_user_id(&payload), 12_345);
        assert!(!is_expired(&payload));

        let user = payload_user(&payload);
        assert_eq!(user["nickname"], "开发者");
        assert_eq!(user["id"], "12345");
        assert_eq!(user["email"], "dev@example.com");
    }

    #[test]
    fn expired_when_deadline_passed_or_flag_set() {
        let past = json!({ "expiresAt": now_ms() - 1_000, "token": "abc" });
        assert!(is_expired(&past));

        let future = json!({ "expiresAt": now_ms() + 60_000, "token": "abc" });
        assert!(!is_expired(&future));

        let flagged = json!({ "expired": true, "expiresAt": now_ms() + 60_000 });
        assert!(is_expired(&flagged));
    }

    #[test]
    fn placeholder_keeps_launch_test_unblocked() {
        let cfg = Config::default();
        let (token, user_id) = session_credentials(&cfg);
        // 单测环境可能已有真实会话文件，这里只断言占位值与真实值都非空
        assert!(!token.is_empty());
        assert!(user_id > 0);
    }
}
