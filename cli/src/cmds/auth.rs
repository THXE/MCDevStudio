//! `mcdve auth …`：账号状态（CLI-PRD 第 10 章）。
//!
//! 边界必须说清楚：
//!
//! - **登录**拿不到：官方认证链路是「主进程（Electron/Node）做 RSA/SM4/VDF →
//!   447 回环窗口 → URS 端点」，凭据再用 `safeStorage`（DPAPI）加密落盘。
//!   Rust 侧既无 HTTPS 也无 DPAPI，PRD 10.3 又明确「官方没有可用授权接口时
//!   不得自行假设或模拟登录协议」。所以 `auth login` 如实报「不支持」。
//! - **状态**读得到：内核侧 `auth/session.json` 是主进程同步下来的明文会话，
//!   命令行读它即可判断 `signed / expired / anonymous`。
//! - **退出登录**做得到：删掉本地凭据文件本身不需要解密能力。两个文件都删，
//!   否则 Desktop 下次启动会从 DPAPI 那份把登录态恢复回来。

use crate::cmds::Ctx;
use crate::core_api;
use crate::error::{CliError, CliResult};
use crate::out::Status;
use crate::prompt;
use clap::Subcommand;
use serde_json::{json, Value};

#[derive(Subcommand)]
pub enum AuthCmd {
    /// 查看账号状态
    Status,
    /// 登录账号
    Login,
    /// 退出登录
    Logout,
}

pub fn run(ctx: &Ctx, cmd: &AuthCmd) -> CliResult<Value> {
    match cmd {
        AuthCmd::Status => status(ctx),
        AuthCmd::Login => login(ctx),
        AuthCmd::Logout => logout(ctx),
    }
}

fn status(ctx: &Ctx) -> CliResult<Value> {
    let state = core_api::call("auth.session.get", Value::Null)?;

    let kind = state
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("anonymous");
    let user = state.get("user").cloned().unwrap_or(Value::Null);

    let label = match kind {
        "signed" => "已登录",
        "expired" => "登录已过期",
        _ => "未登录",
    };

    ctx.out.kv("账号状态", label);
    if let Some(name) = user
        .get("nickname")
        .or_else(|| user.get("name"))
        .and_then(Value::as_str)
    {
        ctx.out.kv("昵称", name);
    }
    if let Some(id) = user
        .get("userId")
        .or_else(|| user.get("user_id"))
        .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
    {
        ctx.out.kv("用户 id", &id);
    }

    ctx.out.verbose(&format!("原始状态：{}", state));

    Ok(state)
}

fn login(ctx: &Ctx) -> CliResult<Value> {
    let _ = ctx;
    Err(CliError::unsupported(
        "命令行暂不支持登录：官方授权链路（RSA/SM4/VDF + 447 回环验证 + DPAPI 落盘）只在 Desktop 主进程中实现",
    )
    .with_hint("请在 MCDevStudio Desktop 中登录；登录态会写入共享凭据，`mcdve auth status` 与测试启动都能用"))
}

fn logout(ctx: &Ctx) -> CliResult<Value> {
    let state = core_api::call("auth.session.get", Value::Null)?;
    let kind = state
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("anonymous");

    if kind == "anonymous" {
        ctx.out.status(Status::Skip, "当前未登录", "无需退出");
        return Ok(json!({ "state": "anonymous" }));
    }

    prompt::confirm("退出登录并清除本地凭据？", ctx.assume_yes)?;

    // 1) 内核侧明文会话
    core_api::call("auth.session.clear", Value::Null)?;

    // 2) 主进程侧的 DPAPI 密文会话
    let root = core_api::data_root()?;
    let bin = root.join("auth").join("session.bin");
    let removed_bin = if bin.is_file() {
        std::fs::remove_file(&bin)?;
        true
    } else {
        false
    };

    ctx.out.status(Status::Ok, "已退出登录", "");
    if removed_bin {
        ctx.out.kv("清除", "auth\\session.bin（DPAPI 密文）");
    }
    ctx.out
        .done("Desktop 下次启动不会再恢复登录态；如需继续开发测试，请重新在 Desktop 登录。");

    Ok(json!({
        "state": "anonymous",
        "removed": { "sessionJson": true, "sessionBin": removed_bin },
    }))
}
