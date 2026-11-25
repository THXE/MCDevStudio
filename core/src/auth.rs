//! 登录态与凭据。
//!
//! 当前阶段：登录接口尚未实现，但启动测试需要 token 与 user_id。
//! 未登录时给出可用的本地占位值，保证「启动测试」不被登录阻塞；
//! 接入 URS 登录后，这里换成读取加密凭据即可，调用方不用改。

use crate::config::Config;

/// 本地占位 token。真实登录后会被替换。
const LOCAL_PLACEHOLDER_TOKEN: &str = "mcdev-local-session";

/// 本地占位 user_id。room_id = user_id | 0x80000000 仍然成立。
const LOCAL_PLACEHOLDER_USER_ID: u64 = 1;

/// 从配置读取会话凭据。
///
/// 返回值：(login_token, user_id)
pub fn session_credentials(_cfg: &Config) -> (String, u64) {
    // 阶段一：始终使用本地占位值。
    // 这样即使未登录，也能启动单机测试世界——本地测试不需要真实账号。
    (LOCAL_PLACEHOLDER_TOKEN.to_string(), LOCAL_PLACEHOLDER_USER_ID)
}

/// 是否已接入真实登录（供前端显示状态）
pub fn is_authenticated() -> bool {
    false
}
