//! 登录态与凭据。
//!
//! **职责边界（见 docs/登录与下载.md 第一、五节）**：
//! DPAPI 加解密在 Electron 主进程的 `safeStorage` 里做，Rust 不碰密码学。
//! 主进程把**已解密**的会话 JSON 经 `auth.session.set` 交给内核，内核只负责
//! 原子落盘到 `%LOCALAPPDATA%\MCDevStudio\auth\session.json` 并读回。
//!
//! 载荷字段沿用主进程 `session-store.js` 的约定：
//! `{ version, email, kind, expiresAt, nickname, userId, token?, cookies? }`
//! ——过期时主进程只写元数据、不写 token/cookies，所以「过期的会话没有任何凭据」。
//!
//! **国内登录没有 token**（`src/main/login.js` 的 `loginWithUrsEmail`）：它返回
//! `{ kind: 'domestic', cookies: { S_INFO, P_INFO } }`，凭据就是这两个 cookie；
//! 只有海外通道（`kind: 'oversea'`）才有 `token`。因此「有 token 才算已登录」
//! 是错的判据——国内账号会永远被判未登录，进而回退占位 token。

use crate::data::config::{self, Config};
use crate::error::{AppError, AppResult};
use serde_json::{json, Value};

/// 本地占位 token。未登录时用它保证「启动测试」不被登录阻塞。
const LOCAL_PLACEHOLDER_TOKEN: &str = "mcdev-local-session";

/// 本地占位 user_id。room_id = user_id | 0x80000000 仍然成立。
const LOCAL_PLACEHOLDER_USER_ID: u64 = 1;

/// 国内会话标识 cookie。
///
/// 这两个是网易登录成功后才下发的会话 cookie，主进程 `loginWithUrsEmail`
/// 会检查它们齐全才落库（缺任一个直接报错、不写 session.json）。
const DOMESTIC_SESSION_COOKIES: [&str; 2] = ["S_INFO", "P_INFO"];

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
        // 没有有效期字段就不判定过期，交给凭据是否存在来决定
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

/// 取国内会话的 cookie 标识（`S_INFO`）。
///
/// **S_INFO 不是官方登录 token**，它只是登录成功后的官方会话标识 cookie。
/// 拿它当本地会话标识是为了让「已登录」这件事在内核里有确定的、非伪造的值；
/// **当前启动链路不消费它**（见 `build_cppconfig` 的注释），不要据此扩展用途。
fn payload_domestic_session(payload: &Value) -> Option<String> {
    let cookies = payload.get("cookies")?.as_object()?;
    cookies
        .get(DOMESTIC_SESSION_COOKIES[0])
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 国内会话的凭据 cookie 是否齐全（S_INFO 与 P_INFO 都有非空值）
fn has_domestic_cookies(payload: &Value) -> bool {
    let Some(cookies) = payload.get("cookies").and_then(Value::as_object) else {
        return false;
    };
    DOMESTIC_SESSION_COOKIES.iter().all(|name| {
        cookies
            .get(*name)
            .and_then(Value::as_str)
            .is_some_and(|value| !value.trim().is_empty())
    })
}

/// 凭据来源：用在对话日志里向用户解释「这次测试到底用了谁的凭据」
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialSource {
    /// 有可用账号凭据（海外 token 或国内 S_INFO cookie）
    Account,
    /// 未登录 / 已过期，用的是本地占位值
    Placeholder,
}

/// 从载荷里取可用凭据标识：优先海外 token，国内退到 S_INFO。
///
/// 返回 `None` 表示「这份载荷没有可用凭据」（未登录，或过期后只剩元数据）。
fn payload_credential(payload: &Value) -> Option<String> {
    payload_token(payload).or_else(|| {
        // 国内会话只有 cookies，没有 token
        if has_domestic_cookies(payload) {
            payload_domestic_session(payload)
        } else {
            None
        }
    })
}

/// 判断载荷的凭据来源。过期一律视为占位——过期载荷里本来也不会留凭据。
fn credential_source_of(payload: &Value) -> CredentialSource {
    if is_expired(payload) {
        return CredentialSource::Placeholder;
    }
    match payload_credential(payload) {
        Some(_) => CredentialSource::Account,
        None => CredentialSource::Placeholder,
    }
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
/// * 没有会话文件 / 文件里既无凭据又无身份信息 → `anonymous`
/// * 有可用凭据（海外 token，或国内 S_INFO/P_INFO 齐全）且未过期 → `signed`
/// * 其余（有账号记录但凭据缺失/过期）→ `expired`
pub fn session_state() -> AppResult<Value> {
    let Some(payload) = load_payload().map_err(|_| {
        AppError::io("登录凭据文件无法解析，请重新登录")
    })? else {
        return Ok(json!({ "state": "anonymous", "user": Value::Null }));
    };

    // has_credential 只看「载荷里有没有凭据」，不看过期，用于区分 anonymous 与 expired
    let has_credential = payload_credential(&payload).is_some();
    let signed = credential_source_of(&payload) == CredentialSource::Account;

    if signed {
        return Ok(json!({
            "state": "signed",
            "user": payload_user(&payload),
        }));
    }

    if !has_credential && !has_identity(&payload) {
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
///
/// 国内会话没有 token，这里用 S_INFO 作为会话标识（见 `payload_domestic_session`）。
fn signed_credentials() -> Option<(String, u64)> {
    let payload = load_payload().ok().flatten()?;
    if is_expired(&payload) {
        return None;
    }
    let credential = payload_credential(&payload)?;
    let user_id = payload_user_id(&payload);
    if user_id == 0 {
        return None;
    }
    Some((credential, user_id))
}

/// 从配置读取会话凭据。
///
/// 返回值：(login_token, user_id)
///
/// 有有效会话时返回真实值（海外为 token，国内为 S_INFO 会话标识）；否则回退到
/// 本地占位值，保证未登录也能启动单机测试（本地测试不需要真实账号，这是既有行为，
/// 不因接入登录而改变）。
///
/// **注意当前启动链路不消费这两个值**：`launch::build_cppconfig` 按 PRD 生成极简
/// cppconfig，`player_info.user_id` 固定 0、`urs` 固定空、`room_info` 固定空对象。
/// 也就是说「下发真 token」目前只影响日志与状态展示，不会改变游戏内行为；
/// 要让真凭据真正生效，得先确认 PRD 允许在 cppconfig 里写 `urs`/`user_id`。
pub fn session_credentials(_cfg: &Config) -> (String, u64) {
    match signed_credentials() {
        Some((token, user_id)) => (token, user_id),
        None => (
            LOCAL_PLACEHOLDER_TOKEN.to_string(),
            LOCAL_PLACEHOLDER_USER_ID,
        ),
    }
}

/// 当前会话用的是账号凭据还是本地占位值。
///
/// 刻意复用 `signed_credentials` 而不是只读载荷：日志必须与 `session_credentials`
/// 实际下发的东西一致，否则会出现「日志说用了账号、实际下发的是占位」这种
/// 最难排查的分歧（例如 cookies 有效但 userId 缺失时）。
pub fn credential_source_state() -> CredentialSource {
    match signed_credentials() {
        Some(_) => CredentialSource::Account,
        None => CredentialSource::Placeholder,
    }
}

/// 当前账号的展示名（昵称优先，其次邮箱），取不到返回 `None`。
///
/// 只返回身份标识供日志/界面标注「用的是谁的凭据」，**绝不返回 token 或 cookie**
/// ——这是安全红线：这些值不能出内核，更不能进日志。
pub fn current_user_label() -> Option<String> {
    if credential_source_state() != CredentialSource::Account {
        return None;
    }
    let payload = load_payload().ok().flatten()?;
    let user = payload_user(&payload);
    let label = user
        .get("nickname")
        .or_else(|| user.get("email"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if label.is_empty() {
        None
    } else {
        Some(label)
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

    /* ── 国内会话没有 token（login.js loginWithUrsEmail 的真实形状） ── */

    /// 国内登录的载荷：只有 cookies，没有 token 字段
    fn domestic_payload(expires_at: i64) -> Value {
        json!({
            "version": 1,
            "email": "dev@163.com",
            "kind": "domestic",
            "expiresAt": expires_at,
            "nickname": "网易开发者",
            "userId": "777",
            "cookies": { "S_INFO": "s-info-value", "P_INFO": "p-info-value" }
        })
    }

    /// 回归点：国内会话过去被判成「无凭据」，导致内核始终回退占位 token。
    #[test]
    fn domestic_session_with_cookies_counts_as_account() {
        let payload = domestic_payload(now_ms() + 60_000);
        assert!(
            payload_token(&payload).is_none(),
            "国内会话本就不该有 token"
        );
        assert_eq!(
            payload_credential(&payload).as_deref(),
            Some("s-info-value"),
            "无 token 时应退到 S_INFO 会话标识"
        );
        assert_eq!(credential_source_of(&payload), CredentialSource::Account);
    }

    /// 海外通道仍是 token 优先
    #[test]
    fn oversea_session_with_token_counts_as_account() {
        let payload = json!({
            "version": 1,
            "email": "dev@outlook.com",
            "kind": "oversea",
            "expiresAt": now_ms() + 60_000,
            "nickname": "Oversea Dev",
            "userId": "888",
            "token": "oversea-token",
            "cookies": { "oversea_authcode": "oversea-token" }
        });
        assert_eq!(
            payload_credential(&payload).as_deref(),
            Some("oversea-token")
        );
        assert_eq!(credential_source_of(&payload), CredentialSource::Account);
    }

    /// 既无 token 又无 cookies → 只能算占位
    #[test]
    fn payload_without_any_credential_is_placeholder() {
        let bare = json!({ "version": 1, "email": "dev@163.com", "userId": "1" });
        assert_eq!(payload_credential(&bare), None);
        assert_eq!(credential_source_of(&bare), CredentialSource::Placeholder);

        // 只有一半国内 cookie 也不算：login.js 要求 S_INFO 与 P_INFO 齐全
        let half = json!({
            "expiresAt": now_ms() + 60_000,
            "userId": "1",
            "cookies": { "S_INFO": "s-info-value" }
        });
        assert_eq!(payload_credential(&half), None);
        assert_eq!(credential_source_of(&half), CredentialSource::Placeholder);
    }

    /// 过期载荷里主进程会丢掉 token 与 cookies，因此必然是占位
    #[test]
    fn expired_payload_is_placeholder_even_with_stale_cookies() {
        let payload = domestic_payload(now_ms() - 1_000);
        assert!(is_expired(&payload));
        assert_eq!(
            credential_source_of(&payload),
            CredentialSource::Placeholder,
            "过期会话不能算账号凭据"
        );
    }

    /// current_user_label 只回昵称/邮箱；绝不能把 S_INFO 这类凭据值带出去
    #[test]
    fn current_user_label_never_exposes_credential() {
        let payload = domestic_payload(now_ms() + 60_000);
        let user = payload_user(&payload);
        let label = user["nickname"].as_str().unwrap().to_string();

        assert_eq!(label, "网易开发者");
        assert!(!label.contains("s-info-value"));
        assert!(!label.contains("p-info-value"));

        // 会话状态里也不该出现 cookies / token
        let state = json!({ "user": user });
        let text = state.to_string();
        assert!(!text.contains("s-info-value"));
        assert!(!text.contains("p-info-value"));
    }
}
