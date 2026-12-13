//! `mcdve doctor`：环境诊断（CLI-PRD 第 12 章）。
//!
//! 设计上只做两件事：**读**共享数据 + **写一个临时探针文件**验证权限。
//! PRD 12.4 的三条禁令（不修改用户数据、不自动删除损坏文件、不擅自修复游戏
//! 文件）在这里体现为：所有检查都是只读，探针文件用完立刻删除，
//! 发现问题只报告原因，不做任何"顺手修一下"。

use crate::cmds::Ctx;
use crate::core_api;
use crate::error::{CliError, CliResult};
use crate::model;
use crate::out::Status;
use crate::tasks;
use serde_json::{json, Value};
use std::path::Path;

struct Check {
    id: &'static str,
    label: &'static str,
    status: Status,
    detail: String,
    /// 处理建议：只在 FAIL 时填，human 模式缩进打印一行
    hint: Option<String>,
}

impl Check {
    fn ok(label: &'static str, id: &'static str, detail: impl Into<String>) -> Self {
        Self {
            id,
            label,
            status: Status::Ok,
            detail: detail.into(),
            hint: None,
        }
    }
    fn warn(label: &'static str, id: &'static str, detail: impl Into<String>) -> Self {
        Self {
            id,
            label,
            status: Status::Warn,
            detail: detail.into(),
            hint: None,
        }
    }
    fn fail(label: &'static str, id: &'static str, detail: impl Into<String>) -> Self {
        Self {
            id,
            label,
            status: Status::Fail,
            detail: detail.into(),
            hint: None,
        }
    }
    fn skip(label: &'static str, id: &'static str, detail: impl Into<String>) -> Self {
        Self {
            id,
            label,
            status: Status::Skip,
            detail: detail.into(),
            hint: None,
        }
    }

    fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    fn status_text(&self) -> &'static str {
        match self.status {
            Status::Ok => "ok",
            Status::Warn => "warn",
            Status::Fail => "fail",
            Status::Skip => "skip",
        }
    }
}

pub fn run(ctx: &Ctx) -> CliResult<Value> {
    let mut checks = Vec::new();

    checks.push(check_data_dir());
    checks.push(check_config(ctx));
    checks.push(check_projects());
    checks.push(check_games());
    checks.push(check_default_game());
    checks.push(check_downloads());
    checks.push(check_auth());
    checks.push(check_templates());
    checks.push(check_cli_tasks());
    checks.push(check_ai_skill());
    checks.push(check_path());
    checks.push(check_permissions());

    let ok = checks.iter().filter(|c| c.status == Status::Ok).count();
    let warn = checks.iter().filter(|c| c.status == Status::Warn).count();
    let fail = checks.iter().filter(|c| c.status == Status::Fail).count();

    ctx.out.head("MCDevStudio 环境诊断");
    ctx.out.blank();
    for check in &checks {
        ctx.out.status(check.status, check.label, &check.detail);
        if let Some(hint) = &check.hint {
            ctx.out.line(&format!("       {}", ctx.out.dim(hint)));
        }
    }
    ctx.out.blank();
    if fail == 0 && warn == 0 {
        ctx.out.line("全部检查通过。");
    } else {
        ctx.out.line(&format!(
            "{} 项正常，{} 项警告，{} 项失败。",
            ok, warn, fail
        ));
    }

    let data = json!({
        "checks": checks.iter().map(|c| json!({
            "id": c.id,
            "label": c.label,
            "status": c.status_text(),
            "detail": c.detail,
            "hint": c.hint,
        })).collect::<Vec<_>>(),
        "summary": { "ok": ok, "warn": warn, "fail": fail },
    });

    if fail > 0 {
        // 有失败项时退出码非 0（脚本能感知），但诊断清单照旧放在 data 里，
        // 不让调用方为了看清哪一项坏了再去解析人类文本
        return Err(CliError::internal(format!("{} 项检查未通过", fail)).with_data(data));
    }

    Ok(data)
}

fn check_data_dir() -> Check {
    match core_api::data_root() {
        Ok(root) => {
            if root.is_dir() {
                Check::ok("数据目录", "data-dir", root.display().to_string())
            } else {
                Check::warn(
                    "数据目录",
                    "data-dir",
                    format!("{}（尚未创建，首次写入时自动建立）", root.display()),
                )
            }
        }
        Err(error) => Check::fail("数据目录", "data-dir", error.message),
    }
}

fn check_config(_ctx: &Ctx) -> Check {
    match model::config() {
        Ok(config) => {
            let path = core_api::data_root()
                .map(|root| root.join("config.json").to_string_lossy().to_string())
                .unwrap_or_default();
            if path.is_empty() {
                return Check::ok("配置文件", "config", "已加载默认配置");
            }
            if Path::new(&path).is_file() {
                Check::ok(
                    "配置文件",
                    "config",
                    format!("{}（版本 {}）", path, config.version),
                )
            } else {
                Check::warn(
                    "配置文件",
                    "config",
                    format!("{} 不存在，使用默认配置", path),
                )
            }
        }
        Err(error) => Check::fail("配置文件", "config", error.message),
    }
}

fn check_projects() -> Check {
    let projects = match model::projects() {
        Ok(list) => list,
        Err(error) => return Check::fail("项目注册表", "projects", error.message),
    };

    if projects.is_empty() {
        return Check::ok("项目注册表", "projects", "暂无项目");
    }

    let missing: Vec<String> = projects
        .iter()
        .filter(|p| !Path::new(&p.path).is_dir())
        .map(|p| p.display_name.clone())
        .collect();

    if missing.is_empty() {
        Check::ok(
            "项目注册表",
            "projects",
            format!("{} 个项目，路径均有效", projects.len()),
        )
    } else {
        // 缺目录不等于数据损坏：项目可能被移动到别处/在另一台机器上
        Check::warn(
            "项目注册表",
            "projects",
            format!(
                "{} 个项目的目录不存在：{}",
                missing.len(),
                missing.join("、")
            ),
        )
    }
}

fn check_games() -> Check {
    let games = match model::games() {
        Ok(list) => list,
        Err(error) => return Check::fail("游戏注册表", "games", error.message),
    };

    if games.is_empty() {
        return Check::warn("游戏注册表", "games", "还没有登记任何游戏环境");
    }

    let broken: Vec<String> = games
        .iter()
        .filter(|g| g.status != "ok")
        .map(|g| format!("{}（{}）", g.version, g.status))
        .collect();

    if broken.is_empty() {
        Check::ok(
            "游戏注册表",
            "games",
            format!("{} 个版本，全部可用", games.len()),
        )
    } else {
        Check::warn(
            "游戏注册表",
            "games",
            format!("{} 个版本异常：{}", broken.len(), broken.join("、")),
        )
    }
}

fn check_default_game() -> Check {
    let config = match model::config() {
        Ok(config) => config,
        Err(error) => return Check::skip("默认游戏", "default-game", error.message),
    };

    match config.default_game_id.as_deref() {
        None => Check::warn(
            "默认游戏",
            "default-game",
            "未设置默认版本，启动测试需显式指定",
        ),
        Some(id) => {
            let games = model::games().unwrap_or_default();
            match games.iter().find(|g| g.id == id) {
                Some(game) if game.status == "ok" => Check::ok(
                    "默认游戏",
                    "default-game",
                    format!("Minecraft {}（{}）", game.version, game.path),
                ),
                Some(game) => Check::warn(
                    "默认游戏",
                    "default-game",
                    format!("Minecraft {} 状态为 {}", game.version, game.status),
                ),
                None => Check::warn(
                    "默认游戏",
                    "default-game",
                    format!("配置指向的版本 {} 已不在注册表中", id),
                ),
            }
        }
    }
}

fn check_downloads() -> Check {
    let Ok(root) = core_api::data_root() else {
        return Check::skip("下载缓存", "downloads", "数据目录不可用");
    };
    let dir = root.join("downloads");
    if !dir.is_dir() {
        return Check::ok("下载缓存", "downloads", "无缓存目录（未下载过游戏）");
    }

    let mut parts = 0;
    let mut total: u64 = 0;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total += meta.len();
                    if entry
                        .file_name()
                        .to_string_lossy()
                        .ends_with(".part")
                    {
                        parts += 1;
                    }
                }
            }
        }
    }

    if parts > 0 {
        Check::warn(
            "下载缓存",
            "downloads",
            format!(
                "{} 个未完成的续传文件，共 {}（可安全删除）",
                parts,
                crate::cmds::dev::format_bytes(total)
            ),
        )
    } else {
        Check::ok(
            "下载缓存",
            "downloads",
            format!("{} 个文件，共 {}", count_files(&dir), crate::cmds::dev::format_bytes(total)),
        )
    }
}

fn count_files(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .map(|entries| entries.flatten().filter(|e| e.path().is_file()).count())
        .unwrap_or(0)
}

fn check_auth() -> Check {
    match core_api::call("auth.session.get", Value::Null) {
        Ok(state) => {
            let kind = state
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("anonymous");
            match kind {
                "signed" => Check::ok("账号状态", "auth", "已登录"),
                "expired" => Check::warn("账号状态", "auth", "登录已过期，需要重新登录"),
                _ => Check::ok("账号状态", "auth", "未登录（开发测试会用占位凭据）"),
            }
        }
        Err(error) => Check::fail("账号状态", "auth", error.message),
    }
}

fn check_templates() -> Check {
    let builtin_root = model::builtin_template_root();
    let params = core_api::params(&[(
        "builtinRoot",
        builtin_root
            .as_ref()
            .map(|p| json!(p.to_string_lossy()))
            .unwrap_or(Value::Null),
    )]);

    match core_api::call("template.list", params) {
        Ok(value) => {
            let list = value
                .get("templates")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let missing: Vec<String> = list
                .iter()
                .filter(|item| {
                    let path = item.get("path").and_then(Value::as_str).unwrap_or("");
                    !path.is_empty() && !Path::new(path).is_dir()
                })
                .map(|item| {
                    item.get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("?")
                        .to_string()
                })
                .collect();

            let builtin_note = match builtin_root.as_ref() {
                Some(root) => root.display().to_string(),
                None => "内置模板目录未找到".to_string(),
            };

            if builtin_root.is_none() {
                Check::warn(
                    "模板",
                    "templates",
                    format!("{}，`project create --template` 只能使用已导入模板", builtin_note),
                )
            } else if missing.is_empty() {
                Check::ok(
                    "模板",
                    "templates",
                    format!("{} 个可用（内置目录 {}）", list.len(), builtin_note),
                )
            } else {
                Check::warn(
                    "模板",
                    "templates",
                    format!("{} 个模板目录缺失：{}", missing.len(), missing.join("、")),
                )
            }
        }
        Err(error) => Check::fail("模板", "templates", error.message),
    }
}

fn check_cli_tasks() -> Check {
    match tasks::read_all() {
        Ok(list) => {
            let running = list
                .iter()
                .filter(|task| task.state() == tasks::TaskState::Running)
                .count();
            // 残留任务表会越积越多，顺手报一下数量（不自动清理：那是用户数据）
            if running > 0 {
                Check::ok(
                    "测试任务",
                    "cli-tasks",
                    format!("{} 个任务记录，其中 {} 个正在运行", list.len(), running),
                )
            } else {
                Check::ok("测试任务", "cli-tasks", format!("{} 个任务记录", list.len()))
            }
        }
        Err(error) => Check::warn("测试任务", "cli-tasks", error.message),
    }
}

/// 本工具暴露的 5 个 agent 对应的**全局** skill 目录（与 `npx skills` 的 agents 表一致）。
///
/// 只读检测，不写任何东西：skill 是可选资产，doctor 不该因为"没装"或
/// "目录结构变了"就把环境判红。
fn skill_dirs() -> Vec<(&'static str, std::path::PathBuf)> {
    let Some(home) = std::env::var_os("USERPROFILE").map(std::path::PathBuf::from) else {
        return Vec::new();
    };
    vec![
        ("通用/Pi/Codex", home.join(".agents").join("skills")),
        ("Claude Code", home.join(".claude").join("skills")),
        ("ZCode", home.join(".zcode").join("skills")),
        ("Pi(旧路径)", home.join(".pi").join("agent").join("skills")),
    ]
}

/// 从 SKILL.md 里取 `metadata.version` 与 `compatibility` 里的 `>= x.y.z` 要求。
///
/// 不引 YAML 解析：skill 的 frontmatter 极简，逐行匹配足够，且失败时只降级成
/// "版本未知"，不该因为格式细节让诊断报错。
fn read_skill_meta(skill_md: &std::path::Path) -> Option<(String, Option<String>)> {
    let text = std::fs::read_to_string(skill_md).ok()?;
    let mut version = String::new();
    let mut requires = None;

    for line in text.lines().take(40) {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("version:") {
            version = rest.trim().trim_matches('"').trim_matches('\'').to_string();
        }
        if let Some(rest) = trimmed.strip_prefix("compatibility:") {
            // 形如 `需要 mcdve >= 1.0.0；Windows 10/11`
            if let Some(index) = rest.find(">=") {
                let req: String = rest[index + 2..]
                    .chars()
                    .take_while(|c| c.is_ascii_digit() || *c == '.')
                    .collect();
                if !req.is_empty() {
                    requires = Some(req);
                }
            }
        }
    }

    Some((version, requires))
}

fn version_triple(text: &str) -> Option<(u64, u64, u64)> {
    let mut parts = text.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

fn check_ai_skill() -> Check {
    let mut found: Vec<String> = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    let current = env!("CARGO_PKG_VERSION");

    for (label, dir) in skill_dirs() {
        let skill = dir.join("mcne-modsdk-test");
        if !skill.is_dir() {
            continue;
        }
        let skill_md = skill.join("SKILL.md");
        match read_skill_meta(&skill_md) {
            None => problems.push(format!("{}（SKILL.md 缺失或不可读）", label)),
            Some((version, requires)) => {
                let shown = if version.is_empty() {
                    "版本未知".to_string()
                } else {
                    format!("v{}", version)
                };
                found.push(format!("{} {}", label, shown));

                if let (Some(req), Some(req_triple), Some(cur_triple)) = (
                    requires.as_ref(),
                    requires.as_deref().and_then(version_triple),
                    version_triple(current),
                ) {
                    if req_triple > cur_triple {
                        problems.push(format!(
                            "{} 要求 mcdve >= {}，当前 {}",
                            label, req, current
                        ));
                    }
                }
            }
        }
    }

    if found.is_empty() && problems.is_empty() {
        // 绝大多数用户不装 AI 工具：报 SKIP，不制造噪音
        return Check::skip("AI Skill", "ai-skill", "未安装 AI 开发测试 Skill（可选）");
    }

    let detail = format!(
        "{} 处安装：{}{}",
        found.len() + problems.len(),
        found.join("；"),
        if problems.is_empty() {
            String::new()
        } else {
            format!("；异常：{}", problems.join("；"))
        }
    );

    if problems.is_empty() {
        Check::ok("AI Skill", "ai-skill", detail)
    } else {
        Check::warn("AI Skill", "ai-skill", detail).with_hint(
            "用安装器重装（或 `npx skills add THXE/MCDevStudio --skill mcne-modsdk-test -g`）升级 skill；版本要求高于本机 CLI 时也可反过来升级 mcdve",
        )
    }
}

/// PATH 里能否找到 `mcdve.exe`。
///
/// 找不到只给 WARN：doctor 自己就是用绝对路径跑起来的，**这是正常情况**，
/// 只有"想让 AI/脚本直接敲 mcdve"时才需要 PATH。
fn check_path() -> Check {
    let Some(path_var) = std::env::var_os("PATH") else {
        return Check::warn("PATH", "path", "无法读取 PATH 环境变量");
    };

    for entry in std::env::split_paths(&path_var) {
        if entry.join("mcdve.exe").is_file() {
            return Check::ok(
                "PATH",
                "path",
                format!("已包含 mcdve（{}）", entry.display()),
            );
        }
    }

    Check::warn("PATH", "path", "PATH 中找不到 mcdve.exe").with_hint(
        "想让命令行/AI 直接敲 `mcdve` 时，把安装目录下的 resources\\bin 加入用户 PATH（重装时勾选），或直接用绝对路径",
    )
}

fn check_permissions() -> Check {
    let Ok(root) = core_api::data_root() else {
        return Check::skip("文件权限", "permissions", "数据目录不可用");
    };
    if !root.is_dir() {
        return Check::skip("文件权限", "permissions", "数据目录尚未创建");
    }

    // 唯一的写操作：建一个探针文件并立刻删除。
    // 「能不能写」没有只读的判定方法（ACL / 只读介质 / 权限组都会骗过 metadata）。
    let exe = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "（未知）".to_string());

    let probe = root.join(".mcdve-doctor-probe");
    match std::fs::write(&probe, b"probe") {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            Check::ok("文件权限", "permissions", "数据目录可读写")
        }
        Err(error) => {
            // 数据目录写不进去有两种完全不同的原因，必须分开说，
            // 否则用户会照着错误的方向去查目录权限：
            //   A. 只有这个目录不行（ACL / 只读 / 被安全软件保护）
            //   B. 连系统临时目录都不行（进程整体被限制：安全软件、沙箱、
            //      受限令牌、或以只读介质上的程序运行）
            let temp_ok = {
                let dir = std::env::temp_dir();
                let probe = dir.join(format!(".mcdve-doctor-probe-{}", std::process::id()));
                match std::fs::write(&probe, b"probe") {
                    Ok(_) => {
                        let _ = std::fs::remove_file(&probe);
                        true
                    }
                    Err(_) => false,
                }
            };

            let detail = format!("数据目录不可写：{}", error);
            let hint = if temp_ok {
                format!(
                    "只有数据目录不可写（临时目录正常）→ 检查该目录的 ACL / 只读属性；当前程序：{}",
                    exe
                )
            } else {
                format!(
                    "连系统临时目录都不可写 → 是本进程被整体限制（安全软件/沙箱/受限身份），不是数据目录权限问题。当前程序：{}；把 mcdve.exe 复制或安装到普通目录（如 %LOCALAPPDATA%\\Programs\\MCDevStudio\\）后重试",
                    exe
                )
            };

            Check::fail("文件权限", "permissions", detail).with_hint(hint)
        }
    }
}
