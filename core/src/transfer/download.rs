//! 游戏下载后的校验与安装提交（契约 3.8 / 3.9 / 3.10）。
//!
//! **解压不在这里做**：zip 由主进程用 Node 的 zlib 解到暂存区，内核从
//! 「暂存区已有文件」这一步接手：
//!
//! 1. 解析 patch.json 清单（清单即白名单）；
//! 2. 裁剪外层构建目录，定位真正的游戏根目录；
//! 3. 删除清单外的文件（防止额外 DLL 被游戏加载）；
//! 4. 逐文件 MD5 比对；
//! 5. 写 `patch.json` 与 `.mcdev-game.json`，同卷 rename 原子提交；
//! 6. 失败时清掉暂存区，绝不留半个版本目录。
//!
//! 暂存区与安装根目录都在 `%LOCALAPPDATA%\MCDevStudio\` 下，保证 rename 同卷。

use crate::data::config;
use crate::error::{AppError, AppResult};
use crate::domain::game::{now_iso8601, EXE_NAME, MARKER_NAME, PATCH_NAME};
use crate::io::hash::Md5;
use crate::rpc;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 校验时允许存在的非清单文件：它们由内核自己写入，不参与摘要比对
const ALLOWED_EXTRA: [&str; 2] = [PATCH_NAME, MARKER_NAME];

/// 外层构建目录的最大相对深度（0 表示暂存区根目录本身就是游戏目录）
const MAX_ROOT_DEPTH: usize = 2;

/* ────────────────────────────── 安全路径 ────────────────────────────── */

/// 归档路径安全预检（契约 3.9）。
///
/// 通过时返回 posix 分隔、已归一化的相对路径；任何不可信形态直接报错。
///
/// 拒绝：绝对路径与盘符、`..`、NUL、Windows 非法字符、结尾点/空格、
/// Windows 设备名（`CON/PRN/AUX/NUL/COM1-9/LPT1-9`）。
pub fn safe_archive_path(name: &str) -> AppResult<String> {
    // 统一分隔符后再判断，避免 `a\..\b` 绕过
    let normalized = name.replace('\\', "/");

    if normalized.is_empty() {
        return Err(AppError::invalid("游戏清单包含非法路径（空路径）"));
    }
    if normalized.starts_with('/') {
        return Err(AppError::invalid(format!(
            "游戏清单包含非法路径（绝对路径）：{}",
            name
        )));
    }
    // 盘符：C: / C:foo
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(AppError::invalid(format!(
            "游戏清单包含非法路径（带盘符）：{}",
            name
        )));
    }

    let mut segments: Vec<&str> = Vec::new();
    for segment in normalized.split('/') {
        // 空段与 "." 只是冗余层级，直接丢弃
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(AppError::invalid(format!(
                "游戏清单包含非法路径（越界）：{}",
                name
            )));
        }
        if segment.chars().any(is_windows_illegal_char) {
            return Err(AppError::invalid(format!(
                "游戏清单包含非法路径（非法字符）：{}",
                name
            )));
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Err(AppError::invalid(format!(
                "游戏清单包含非法路径（结尾点或空格）：{}",
                name
            )));
        }
        if is_windows_reserved_name(segment) {
            return Err(AppError::invalid(format!(
                "游戏清单包含非法路径（保留设备名）：{}",
                name
            )));
        }
        segments.push(segment);
    }

    if segments.is_empty() {
        return Err(AppError::invalid(format!(
            "游戏清单包含非法路径（无有效层级）：{}",
            name
        )));
    }

    Ok(segments.join("/"))
}

/// Windows 非法字符：`<>:"|?*` 与 0x00-0x1F
fn is_windows_illegal_char(c: char) -> bool {
    matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 0x20
}

/// Windows 设备名，带扩展名也算（`CON.txt` 同样是设备）
fn is_windows_reserved_name(segment: &str) -> bool {
    let upper = segment.to_ascii_uppercase();
    let base = match upper.find('.') {
        Some(index) => &upper[..index],
        None => upper.as_str(),
    };
    matches!(base, "CON" | "PRN" | "AUX" | "NUL")
        || (base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && base.as_bytes()[3].is_ascii_digit()
            && base.as_bytes()[3] != b'0')
}

/* ────────────────────────────── 清单解析 ────────────────────────────── */

/// 解析后的游戏清单：路径保持原大小写，MD5 统一小写。
#[derive(Debug, Clone, Default)]
pub struct GamePatch {
    entries: Vec<(String, String)>,
    /// 小写相对路径集合：Windows 文件系统大小写不敏感，白名单按小写比对
    lower: HashSet<String>,
}

impl GamePatch {
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// 清单里是否包含该相对路径（大小写不敏感）
    pub fn contains(&self, relative: &str) -> bool {
        self.lower.contains(&relative.to_ascii_lowercase())
    }

    pub fn entries(&self) -> &[(String, String)] {
        &self.entries
    }
}

/// 解析 patch.json（契约 3.8）。
///
/// 结构：`{"md5": {"<相对路径>": "<32 位 MD5>"}}`
///
/// 校验规则：拒绝空清单、路径过安全预检、MD5 必须 32 位 hex、
/// 大小写去重、必须含 `Minecraft.Windows.exe`。
pub fn parse_patch(text: &str) -> AppResult<GamePatch> {
    let payload: Value = serde_json::from_str(text)
        .map_err(|_| AppError::invalid("游戏补丁清单格式无效，未安装"))?;

    let Some(entries) = payload.get("md5").and_then(Value::as_object) else {
        return Err(AppError::invalid("游戏补丁清单格式无效，未安装"));
    };
    if entries.is_empty() {
        return Err(AppError::invalid("游戏补丁清单为空，未安装"));
    }

    let mut patch = GamePatch::default();
    for (raw_path, raw_md5) in entries {
        let relative = safe_archive_path(raw_path)?;

        let Some(digest) = raw_md5.as_str() else {
            return Err(AppError::invalid("游戏清单包含无效摘要，未安装"));
        };
        if !is_md5_hex(digest) {
            return Err(AppError::invalid(format!(
                "游戏清单包含无效摘要，未安装：{}",
                raw_path
            )));
        }

        // 大小写去重：防 Win/mac 大小写不敏感文件系统上互相覆盖
        if !patch.lower.insert(relative.to_ascii_lowercase()) {
            return Err(AppError::invalid(format!(
                "游戏清单包含重复路径（大小写不同），未安装：{}",
                raw_path
            )));
        }

        patch
            .entries
            .push((relative, digest.to_ascii_lowercase()));
    }

    if !patch.contains(EXE_NAME) {
        return Err(AppError::invalid("游戏清单缺少主程序，未安装"));
    }

    Ok(patch)
}

fn is_md5_hex(text: &str) -> bool {
    text.len() == 32 && text.chars().all(|c| c.is_ascii_hexdigit())
}

/* ────────────────────────────── 目录与文件 ────────────────────────────── */

/// 是否符号链接（含 Windows 的目录联接与其它重解析点）
fn is_link(path: &Path, metadata: &fs::Metadata) -> bool {
    let file_type = metadata.file_type();
    if file_type.is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT = 0x400
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    let _ = path;
    false
}

/// 递归拒绝符号链接（契约 3.8 第 1 步）
fn reject_links(root: &Path) -> AppResult<()> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path)?;
            if is_link(&path, &metadata) {
                return Err(AppError::invalid(format!(
                    "游戏包中包含符号链接，未安装：{}",
                    relative_posix(root, &path)
                )));
            }
            if metadata.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

/// 相对路径转 posix 形式（与清单键一致）
fn relative_posix(root: &Path, path: &Path) -> String {
    let Ok(relative) = path.strip_prefix(root) else {
        return path.to_string_lossy().replace('\\', "/");
    };
    relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().to_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// 外层构建目录裁剪（契约 3.9）。
///
/// 只认「相对深度 ≤2 且目录内直接含 `Minecraft.Windows.exe`」的目录；
/// 命中唯一一个就返回它，零个或多个都报错——猜错目录会把整包结构搬错。
pub fn crop_source_root(stage: &Path) -> AppResult<PathBuf> {
    if !stage.is_dir() {
        return Err(AppError::not_found(format!(
            "解压暂存目录不存在：{}",
            stage.display()
        )));
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(stage.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        if dir.join(EXE_NAME).is_file() {
            candidates.push(dir.clone());
        }
        if depth >= MAX_ROOT_DEPTH {
            continue;
        }
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path)?;
            // 不跟随链接：链接指向的目录不该被当成游戏目录
            if metadata.is_dir() && !is_link(&path, &metadata) {
                stack.push((path, depth + 1));
            }
        }
    }

    match candidates.len() {
        1 => Ok(candidates.remove(0)),
        0 => Err(AppError::invalid("游戏包中没有唯一的游戏目录，未安装")),
        _ => Err(AppError::invalid("游戏包中没有唯一的游戏目录，未安装")),
    }
}

/// 计算单个文件的 MD5，返回小写 hex。分块读取，避免大文件整读进内存。
fn md5_file(path: &Path) -> AppResult<String> {
    let mut file = fs::File::open(path).map_err(|_| {
        AppError::invalid(format!(
            "游戏文件无法读取，未安装：{}",
            path.to_string_lossy()
        ))
    })?;
    let mut hasher = Md5::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(crate::io::hash::to_hex(&hasher.finish()))
}

/// 递归列出目录下的所有文件（不跟随链接）
fn list_files(root: &Path) -> AppResult<Vec<PathBuf>> {
    let mut files = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path)?;
            if is_link(&path, &metadata) {
                return Err(AppError::invalid(format!(
                    "游戏包中包含符号链接，未安装：{}",
                    relative_posix(root, &path)
                )));
            }
            if metadata.is_dir() {
                stack.push(path);
            } else if metadata.is_file() {
                files.push(path);
            }
        }
    }
    Ok(files)
}

/* ────────────────────────────── 校验 ────────────────────────────── */

/// 校验进度通知节流间隔。对齐 `export.rs` 的 150ms 先例：
/// 再密会把 stdout 刷满、渲染层一路重排；再疏进度条看起来像卡住。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);

/// 同一时刻只允许一个校验任务。存的是当前校验任务的取消标志，
/// `None` 表示空闲。任务线程自己在结束时清空，保证异常退出时状态不会卡死。
///
/// 与导出任务（`export.rs` 的 `ACTIVE`）互不干涉：两个任务的操作对象
/// 不同（暂存区 vs 目标 zip），没有共享可变资源，可并行。
static CHECK_ACTIVE: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

/// `download.check` 的结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckReport {
    pub ok: bool,
    pub file_count: usize,
    pub removed: usize,
    /// 裁剪后真正的游戏根目录（绝对路径）
    pub root: String,
}

/// 校验线程的三种结局。
#[derive(Debug)]
enum CheckOutcome {
    Ok(CheckReport),
    Cancelled,
    Failed(AppError),
}

impl From<AppError> for CheckOutcome {
    fn from(error: AppError) -> Self {
        CheckOutcome::Failed(error)
    }
}

/// 校验暂存区（契约 3.8）：清单即白名单。**同步入口**。
///
/// 1. 拒绝符号链接；
/// 2. 裁剪出唯一的游戏根目录；
/// 3. 清单外的文件直接删除，返回删除数量；
/// 4. 清单内文件逐个 MD5 比对，任一不符即报错。
///
/// 仅单测直连；线上请走 [`start_check`]（异步 + 通知）。逻辑本体在
/// [`check_core`]，这里把取消标志与进度回调都置空。
#[cfg(test)]
fn check_inner(stage: &Path, patch_text: &str) -> AppResult<CheckReport> {
    match check_core(stage, patch_text, None, None) {
        CheckOutcome::Ok(report) => Ok(report),
        // 同步入口不设取消标志，此分支不可达；兜底防编译遗漏
        CheckOutcome::Cancelled => Err(AppError::internal("校验任务意外取消")),
        CheckOutcome::Failed(error) => Err(error),
    }
}

/// 当前是否已请求取消。
fn is_cancelled(flag: Option<&AtomicBool>) -> bool {
    flag.map_or(false, |f| f.load(Ordering::SeqCst))
}

/// 校验核心：`check_inner` 与校验线程共用的**唯一实现**。
///
/// * `flag`：取消标志，为真时在安全点（文件之间）返回 `Cancelled`；
///   主线程/同步调用传 `None` 表示不可取消。
/// * `on_progress`：每个已校验清单条目回调一次 `(done, total, current)`，
///   节流由调用方决定；`None` 表示不关心进度。
///
/// 删除清单外文件的阶段不发进度（进度按清单条目推进），但保留安全点取消
/// 检查：校验是只读 + 删除白名单外文件，重跑幂等，安全点足够。
fn check_core(
    stage: &Path,
    patch_text: &str,
    flag: Option<&AtomicBool>,
    mut on_progress: Option<&mut dyn FnMut(usize, usize, &str)>,
) -> CheckOutcome {
    let patch = match parse_patch(patch_text) {
        Ok(patch) => patch,
        // 清单格式在线程入口已同步预解析过，再失败属于异常
        Err(err) => return err.into(),
    };

    if !stage.is_dir() {
        return AppError::not_found(format!(
            "解压暂存目录不存在：{}",
            stage.display()
        ))
        .into();
    }
    if let Err(err) = reject_links(stage) {
        return err.into();
    }

    // 先裁剪再比对：清单路径相对游戏根目录，不是相对暂存区
    let root = match crop_source_root(stage) {
        Ok(root) => root,
        Err(err) => return err.into(),
    };

    // 清单即白名单：清单外的文件全部删除，防止额外 DLL 被游戏加载
    let files = match list_files(&root) {
        Ok(files) => files,
        Err(err) => return err.into(),
    };
    let mut removed = 0usize;
    for file in &files {
        if is_cancelled(flag) {
            return CheckOutcome::Cancelled;
        }
        let relative = relative_posix(&root, file);
        if patch.contains(&relative) {
            continue;
        }
        if ALLOWED_EXTRA.iter().any(|name| name.eq_ignore_ascii_case(&relative)) {
            continue;
        }
        if let Err(err) = fs::remove_file(file).map_err(|err| {
            AppError::io(format!(
                "删除清单外文件失败（{}）：{}",
                err,
                file.display()
            ))
        }) {
            return err.into();
        }
        removed += 1;
    }

    // 逐文件摘要比对：进度按清单条目推进，最后一条强制回调 100%
    let total = patch.len();
    let mut done = 0usize;
    for (relative, expected) in patch.entries() {
        if is_cancelled(flag) {
            return CheckOutcome::Cancelled;
        }
        let path = join_relative(&root, relative);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(_) => {
                return AppError::invalid(format!("游戏文件校验失败（文件缺失）：{}", relative)).into();
            }
        };
        if !metadata.is_file() || is_link(&path, &metadata) {
            return AppError::invalid(format!(
                "游戏文件校验失败（不是普通文件）：{}",
                relative
            ))
            .into();
        }
        match md5_file(&path) {
            Ok(actual) => {
                if actual != *expected {
                    return AppError::invalid(format!("游戏文件校验失败：{}", relative)).into();
                }
            }
            Err(err) => return err.into(),
        }
        done += 1;
        if let Some(callback) = on_progress.as_mut() {
            callback(done, total, relative);
        }
    }

    CheckOutcome::Ok(CheckReport {
        ok: true,
        file_count: total,
        removed,
        root: root.to_string_lossy().to_string(),
    })
}

/* ────────────────────────────── 异步校验 ────────────────────────────── */

/// `download.check` 入口：同步解析参数后起后台线程校验，结果走 stdout 通知。
///
/// 与 `export.start_*` 同一思路：校验要读 8 万级文件，几分钟的阻塞会卡死主循环，
/// 连取消都收不到。这里只做「能立刻判定对错」的事——参数与清单格式——之后
/// 立即返回 `{ started: true }`，真正的读盘/删除全部交给 `mcdev-check` 线程。
pub fn start_check(stage: &Path, patch_text: &str) -> AppResult<()> {
    // 同步预解析：清单格式错误、缺少主程序等，调用方能立刻拿到错误，
    // 不必等线程启动后才在通知里看到失败。
    let _patch = parse_patch(patch_text)?;
    // 暂存目录由调用方先建好：不存在是调用顺序错误，同步暴露，
    // 别让线程启动后第一条通知就是 failed，界面来不及切进度视图。
    if !stage.is_dir() {
        return Err(AppError::not_found(format!(
            "解压暂存目录不存在：{}",
            stage.display()
        )));
    }

    // 同一条路径下只允许一个校验任务。
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut slot = CHECK_ACTIVE
            .lock()
            .map_err(|_| AppError::internal("校验任务状态不可用"))?;
        if slot.is_some() {
            return Err(AppError::conflict("已有校验任务在进行中，请等待完成或取消"));
        }
        *slot = Some(flag.clone());
    }

    let owned_stage = stage.to_path_buf();
    let owned_patch = patch_text.to_string();
    let spawned = std::thread::Builder::new()
        .name("mcdev-check".to_string())
        .spawn(move || {
            run_check(&owned_stage, &owned_patch, flag);
            // 无论成败都释放槽位，否则一次 panic 会让校验永久不可用
            if let Ok(mut slot) = CHECK_ACTIVE.lock() {
                *slot = None;
            }
        });

    if let Err(err) = spawned {
        // 线程都起不来时必须把槽位还回去，不然界面会一直显示「校验中」
        if let Ok(mut slot) = CHECK_ACTIVE.lock() {
            *slot = None;
        }
        return Err(AppError::internal(format!("无法启动校验任务：{}", err)));
    }

    Ok(())
}

/// 校验线程主体：跑 [`check_core`]，把结果翻译成三条通知之一。
///
/// 进度按 150ms 节流：先发一条 0%，随后按条目推进，最后一条必发 100%。
fn run_check(stage: &Path, patch_text: &str, flag: Arc<AtomicBool>) {
    let total = match parse_patch(patch_text) {
        Ok(patch) => patch.len(),
        // 清单格式在 start_check 里已同步预解析过，再失败属于异常
        Err(_) => 0,
    };
    // 一上来先发一条 0%，让界面立刻从「准备中」切到进度视图
    notify("download.check.progress", progress_payload(0, total, "", 0));

    let mut last_emit = Instant::now();
    let mut on_progress = |done: usize, total: usize, current: &str| {
        // 节流：最后一条必发，否则进度条收不到 100%
        if last_emit.elapsed() >= PROGRESS_INTERVAL || done == total {
            notify(
                "download.check.progress",
                progress_payload(done, total, current, done),
            );
            last_emit = Instant::now();
        }
    };

    let outcome = check_core(stage, patch_text, Some(&flag), Some(&mut on_progress));

    match outcome {
        CheckOutcome::Ok(report) => {
            let value = match serde_json::to_value(&report) {
                Ok(value) => value,
                Err(err) => {
                    notify("download.check.failed", json!({ "message": err.to_string() }));
                    return;
                }
            };
            notify("download.check.done", value);
        }
        CheckOutcome::Cancelled => {
            notify("download.check.cancelled", json!({}));
        }
        CheckOutcome::Failed(error) => {
            // kind/code 让调用方区分「包内容不可信（InvalidParam，删缓存重下）」
            // 与「磁盘状态（Io/NotFound，保留缓存）」，与 JSON-RPC 错误体一致。
            notify(
                "download.check.failed",
                json!({
                    "message": error.message,
                    "kind": error.kind.as_str(),
                    "code": error.kind.code(),
                }),
            );
        }
    }
}

/// 校验进度负载。`percent` 按已处理条目数算，总数为 0 视为完成。
fn progress_payload(done: usize, total: usize, current: &str, counted: usize) -> Value {
    let percent = if total == 0 {
        100
    } else {
        ((counted as f64 / total as f64) * 100.0).round() as i64
    };
    json!({
        "kind": "check",
        "percent": percent.clamp(0, 100),
        "currentFile": current,
        "done": done,
        "total": total,
    })
}

/// 发一条 JSON-RPC notification 到 stdout。
///
/// **必须与 main.rs 主循环与 export 线程共用 stdout 锁**：两个线程各写半行会
/// 让 JSON 解析失败，前端会看到莫明其妙的协议错误。锁的作用域覆盖
/// 「序列化 + 写 + flush」整行。
fn notify(method: &str, params: Value) {
    let message = rpc::notification(method, params);
    let _ = crate::write_stdout_line(&message);
}

/// `download.check.cancel`：置取消标志。无任务也是成功（幂等）。
pub fn cancel_check() -> AppResult<()> {
    if let Ok(guard) = CHECK_ACTIVE.lock() {
        if let Some(flag) = guard.as_ref() {
            flag.store(true, Ordering::SeqCst);
        }
    }
    Ok(())
}

/// 当前是否有校验任务在跑（测试与诊断用）。
///
/// 生产链路没有调用方：前端靠「已有校验任务在进行中」的 Conflict 错误感知，
/// 不必先查询再发起。留着是因为并发/取消的单测需要它。
#[allow(dead_code)]
pub fn is_check_running() -> bool {
    CHECK_ACTIVE.lock().map(|guard| guard.is_some()).unwrap_or(false)
}

/// 把清单里的 posix 相对路径拼到根目录下
fn join_relative(root: &Path, relative: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    for segment in relative.split('/') {
        path.push(segment);
    }
    path
}

/* ────────────────────────────── 提交 ────────────────────────────── */

/// `download.commit` 的结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitReport {
    /// 最终版本目录（绝对路径）
    pub path: String,
    pub file_count: usize,
}

/// 已装判断：目标目录里有没有 `.mcdev-game.json`
fn is_installed(target: &Path) -> bool {
    target.join(MARKER_NAME).is_file()
}

/// 组装六字段元数据（契约 3.10）。
///
/// 调用方（主进程）传 camelCase，这里同时兼容 snake_case，
/// 缺省值与 `installer.js` 的 `buildGameMetadata` 保持一致。
fn build_metadata(version: &str, meta: Option<&Value>) -> Value {
    let field = |keys: &[&str]| -> Option<&str> {
        let meta = meta?;
        keys.iter()
            .find_map(|key| meta.get(*key).and_then(Value::as_str))
    };

    let patch_md5 = field(&["patchMd5", "patch_md5"]).unwrap_or_default();
    let architecture = field(&["architecture"]).unwrap_or("unknown");
    let client_type = field(&["clientType", "client_type"]).unwrap_or("opengl");
    let installed_at = field(&["installedAt", "installed_at"])
        .map(str::to_string)
        .unwrap_or_else(now_iso8601);

    let channels: Vec<String> = meta
        .and_then(|meta| meta.get("channels"))
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    json!({
        "version": version,
        "patch_md5": patch_md5,
        "architecture": architecture,
        "channels": channels,
        "client_type": client_type,
        "installed_at": installed_at,
    })
}

/// 暂存目录前缀。与主进程 `installer` 的 `STAGE_PREFIX` 保持一致，
/// 用于清理时判定「这确实是暂存区」而非任意目录。
const STAGE_PREFIX: &str = ".game-install-";

/// 删除暂存区（失败回滚）。已提交成功时暂存区已不存在，调用无害。
///
/// 只删符合暂存命名的目录：`stage` 来自 RPC 入参，属不可信输入，
/// 直接 `remove_dir_all` 可能删除任意路径，故以命名前缀做边界校验。
fn cleanup_stage(stage: &Path) {
    let is_stage = stage
        .file_name()
        .map(|n| n.to_string_lossy().starts_with(STAGE_PREFIX))
        .unwrap_or(false);
    if stage.exists() && is_stage {
        let _ = fs::remove_dir_all(stage);
    }
}

/// 安装提交（契约 3.10）。
///
/// * `stage`：主进程解压后的暂存目录；
/// * `version`：版本号，决定目标目录名；
/// * `install_root`：安装根目录（`games/`），目标为 `install_root/version`；
/// * `meta`：元数据输入（六字段中的四项由调用方给，`installed_at` 由内核补）；
/// * `patch_text`：patch.json 原文，落盘供 `game.rs` 统计文件数。
///
/// 语义：
/// 1. 目标已装（有 `.mcdev-game.json`）→ 幂等返回，不覆盖；
/// 2. 目标存在但无元数据 → 报错，要求用户自己移走，不自动清理；
/// 3. 写 `patch.json` 与 `.mcdev-game.json`；
/// 4. `rename(stage_root, target)` 同卷原子提交；
/// 5. 无论成败都清暂存区，绝不留半个版本目录。
pub fn commit(
    stage: &Path,
    version: &str,
    install_root: &Path,
    meta: Option<&Value>,
    patch_text: &str,
) -> AppResult<CommitReport> {
    // RPC 入参属不可信输入：先做边界校验，避免相对路径被按内核 cwd 解析，
    // 或暂存/安装根指向约定之外的任意位置。
    if !stage.is_absolute() {
        return Err(AppError::invalid(format!(
            "暂存目录必须是绝对路径：{}",
            stage.display()
        )));
    }
    if !install_root.is_absolute() {
        return Err(AppError::invalid(format!(
            "安装根目录必须是绝对路径：{}",
            install_root.display()
        )));
    }

    // 前置守卫放在清理之外：暂存区都不存在时没有可清的东西
    if !stage.is_dir() {
        return Err(AppError::not_found(format!(
            "解压暂存目录不存在：{}",
            stage.display()
        )));
    }

    // 从这里开始等价于契约里的 try/finally：任何失败路径都必须清掉暂存区，
    // 否则 `games/` 下会堆一批 .game-install-* 半成品（点开头虽被扫描跳过，
    // 但会一直占盘，且下次解压可能复用脏目录）。
    let outcome = commit_inner(stage, version, install_root, meta, patch_text);
    cleanup_stage(stage);
    outcome
}

fn commit_inner(
    stage: &Path,
    version: &str,
    install_root: &Path,
    meta: Option<&Value>,
    patch_text: &str,
) -> AppResult<CommitReport> {
    if version.trim().is_empty() {
        return Err(AppError::invalid("缺少游戏版本号"));
    }
    if !crate::domain::game::looks_like_version(version) {
        return Err(AppError::invalid(format!(
            "游戏版本号格式不正确：{}",
            version
        )));
    }

    // 清单先解析：清单无效时连暂存区都不该动
    let patch = parse_patch(patch_text)?;

    let target = install_root.join(version);

    // 1. 幂等：已装直接返回
    if is_installed(&target) {
        return Ok(CommitReport {
            path: target.to_string_lossy().to_string(),
            file_count: patch.len(),
        });
    }

    // 2. 半残留目录：明确报错，不自动清理用户数据
    if target.exists() {
        return Err(AppError::conflict(
            "目标游戏目录已有未完成的数据，请保留备份后移走该目录再重试",
        ));
    }

    config::ensure_dir(install_root)?;

    // 裁剪出真正的游戏根目录：rename 的必须是它，否则会多套一层构建目录
    let game_root = crop_source_root(stage)?;

    // 3. 落盘 patch.json 与元数据（两个文件都在游戏根目录下）
    fs::write(game_root.join(PATCH_NAME), patch_text.as_bytes())?;
    let metadata = build_metadata(version, meta);
    config::write_json_atomic(&game_root.join(MARKER_NAME), &metadata)?;

    // 4. 提交：优先同卷 rename（原子），跨卷才降级为复制
    move_game_root(&game_root, &target).map_err(|err| {
        AppError::io(format!(
            "提交游戏目录失败（{}）：{} → {}",
            err,
            game_root.display(),
            target.display()
        ))
    })?;

    Ok(CommitReport {
        path: target.to_string_lossy().to_string(),
        file_count: patch.len(),
    })
}

/// rename 是否因跨卷失败。
///
/// Windows 上 `MoveFileEx` 跨卷返回 `ERROR_NOT_SAME_DEVICE`(17)，Rust 标准库目前
/// 在 Windows 上不会把它映射成 `ErrorKind::CrossesDevices`（稳定版的该 kind 判断
/// 主要在 Unix 上），所以这里既看 kind 也看 raw_os_error，两边都不漏。
fn is_cross_device(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::CrossesDevices {
        return true;
    }
    #[cfg(windows)]
    {
        if err.raw_os_error() == Some(17) {
            return true;
        }
    }
    false
}

/// 把游戏根目录落到目标位置：同卷走 rename，跨卷降级为「复制 + 删源」。
///
/// **降级路径不是原子操作**：复制到一半断电/崩溃会留下半个版本目录，下次安装会
/// 被 `commit_inner` 的「半残留目录」守卫拦下，需要用户手动移走。首选仍是同卷：
/// 真实链路里主进程把暂存区建在 `versionsRoot` 下（installer.js），与目标同卷，
/// 走到 rename 这条路径。跨卷只可能是调用方直接调内核且 stage 在别的盘——
/// 与其硬失败让用户无从下手，不如给出可用但非原子的回落。
fn move_game_root(game_root: &Path, target: &Path) -> std::io::Result<()> {
    match fs::rename(game_root, target) {
        Ok(()) => Ok(()),
        Err(err) if is_cross_device(&err) => {
            copy_dir_recursive_inner(game_root, target)?;
            // 复制成功后删源；删失败不算致命，暂存区残留会被下次 commit 的清理覆盖
            let _ = fs::remove_dir_all(game_root);
            Ok(())
        }
        Err(err) => Err(err),
    }
}

/// 递归复制目录（跨卷回落用；本模块不引 walkdir，逻辑足够短就自己写）
fn copy_dir_recursive_inner(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let to = target.join(entry.file_name());
        let meta = entry.metadata()?;
        if meta.is_dir() {
            copy_dir_recursive_inner(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── 安全路径预检（契约 3.9） ── */

    #[test]
    fn safe_path_rejects_traversal_and_absolute() {
        for bad in [
            "../x",
            "a/../../x",
            "C:\\x",
            "c:/x",
            "/etc/x",
            "\\\\server\\share\\x",
        ] {
            assert!(
                safe_archive_path(bad).is_err(),
                "必须拒绝越界/绝对路径：{:?}",
                bad
            );
        }
    }

    #[test]
    fn safe_path_rejects_windows_illegal_chars() {
        for bad in ["a\\x:y", "a?b", "a*b", "a<b", "a>b", "a|b", "a\"b", "a\u{7}b"] {
            assert!(safe_archive_path(bad).is_err(), "必须拒绝非法字符：{:?}", bad);
        }
    }

    #[test]
    fn safe_path_rejects_trailing_dot_and_space() {
        for bad in ["dir./x", "x.", "dir /x", "x "] {
            assert!(
                safe_archive_path(bad).is_err(),
                "必须拒绝结尾点或空格：{:?}",
                bad
            );
        }
    }

    #[test]
    fn safe_path_rejects_reserved_device_names() {
        for bad in ["CON", "con.txt", "a/PRN", "AUX", "NUL", "COM1", "x/LPT9.dll"] {
            assert!(safe_archive_path(bad).is_err(), "必须拒绝设备名：{:?}", bad);
        }
        // COM0 / LPT0 不是保留名，不能误伤
        assert!(safe_archive_path("COM0").is_ok());
    }

    #[test]
    fn safe_path_normalizes_separators_and_dots() {
        assert_eq!(safe_archive_path("a\\b\\c.dll").unwrap(), "a/b/c.dll");
        assert_eq!(safe_archive_path("./a//b").unwrap(), "a/b");
        assert_eq!(safe_archive_path("Minecraft.Windows.exe").unwrap(), EXE_NAME);
    }

    /* ── 清单解析（契约 3.8） ── */

    fn patch_with(entries: &[(&str, &str)]) -> String {
        let map: serde_json::Map<String, Value> = entries
            .iter()
            .map(|(path, md5)| (path.to_string(), json!(md5)))
            .collect();
        json!({ "md5": map }).to_string()
    }

    const EXE_MD5: &str = "d41d8cd98f00b204e9800998ecf8427e";

    #[test]
    fn patch_accepts_valid_manifest() {
        let text = patch_with(&[
            (EXE_NAME, EXE_MD5),
            ("data\\a.dll", "0cc175b9c0f1b6a831c399e269772661"),
        ]);
        let patch = parse_patch(&text).unwrap();
        assert_eq!(patch.len(), 2);
        // 大小写不敏感查找
        assert!(patch.contains("minecraft.windows.exe"));
        assert!(patch.contains("DATA/A.DLL"));
        assert!(!patch.contains("data/b.dll"));
        // MD5 统一小写
        assert_eq!(patch.entries()[0].1, EXE_MD5);
    }

    #[test]
    fn patch_rejects_empty_manifest() {
        let err = parse_patch("{\"md5\": {}}").unwrap_err();
        assert!(err.message.contains("为空"), "实际：{}", err.message);
    }

    #[test]
    fn patch_rejects_bad_structure() {
        assert!(parse_patch("not json").is_err());
        assert!(parse_patch("{}").is_err());
        assert!(parse_patch("{\"md5\": []}").is_err());
    }

    #[test]
    fn patch_rejects_bad_md5() {
        let short = patch_with(&[(EXE_NAME, "abcd")]);
        assert!(parse_patch(&short).is_err());

        let non_hex = patch_with(&[(EXE_NAME, "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")]);
        assert!(parse_patch(&non_hex).is_err());

        // 值不是字符串
        let text = json!({ "md5": { EXE_NAME: 123 } }).to_string();
        assert!(parse_patch(&text).is_err());
    }

    #[test]
    fn patch_rejects_case_insensitive_duplicate() {
        let text = patch_with(&[
            (EXE_NAME, EXE_MD5),
            ("data/a.dll", EXE_MD5),
            ("DATA/A.DLL", EXE_MD5),
        ]);
        let err = parse_patch(&text).unwrap_err();
        assert!(err.message.contains("重复路径"), "实际：{}", err.message);
    }

    #[test]
    fn patch_requires_main_executable() {
        let text = patch_with(&[("data/a.dll", EXE_MD5)]);
        let err = parse_patch(&text).unwrap_err();
        assert!(err.message.contains("缺少主程序"), "实际：{}", err.message);
    }

    /* ── 外层目录裁剪（契约 3.9） ── */

    fn temp_stage(tag: &str) -> PathBuf {
        // 用与生产一致的暂存前缀：installer.js 的 STAGE_PREFIX 就是 `.game-install-`，
        // cleanup_stage 只清理该前缀下的目录，夹具必须匹配才能覆盖清理行为。
        let dir = std::env::temp_dir().join(format!(".game-install-{}", tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"x").unwrap();
    }

    #[test]
    fn crop_recognizes_single_outer_directory() {
        let stage = temp_stage("crop_single");
        touch(&stage.join("build").join("inner").join(EXE_NAME));
        let root = crop_source_root(&stage).unwrap();
        assert_eq!(root, stage.join("build").join("inner"));
        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn crop_accepts_stage_root_when_exe_at_top() {
        let stage = temp_stage("crop_top");
        touch(&stage.join(EXE_NAME));
        assert_eq!(crop_source_root(&stage).unwrap(), stage);
        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn crop_rejects_multiple_candidates() {
        let stage = temp_stage("crop_multi");
        touch(&stage.join("a").join(EXE_NAME));
        touch(&stage.join("b").join(EXE_NAME));
        let err = crop_source_root(&stage).unwrap_err();
        assert!(
            err.message.contains("没有唯一的游戏目录"),
            "实际：{}",
            err.message
        );
        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn crop_rejects_missing_exe() {
        let stage = temp_stage("crop_none");
        touch(&stage.join("a").join("other.exe"));
        assert!(crop_source_root(&stage).is_err());
        let _ = fs::remove_dir_all(&stage);
    }

    /* ── 校验与提交（契约 3.8 / 3.10） ── */

    /// 造一个「外层 build 目录 + 三个文件」的暂存区
    fn build_stage(tag: &str) -> (PathBuf, String) {
        let stage = temp_stage(tag);
        let root = stage.join("build");
        fs::create_dir_all(root.join("data")).unwrap();
        fs::write(root.join(EXE_NAME), b"exe-bytes").unwrap();
        fs::write(root.join("data").join("a.dll"), b"dll-bytes").unwrap();
        // 清单外文件，应被删除
        fs::write(root.join("evil.dll"), b"evil").unwrap();

        let exe_md5 = crate::io::hash::to_hex(&crate::io::hash::md5(b"exe-bytes"));
        let dll_md5 = crate::io::hash::to_hex(&crate::io::hash::md5(b"dll-bytes"));
        let text = patch_with(&[
            (EXE_NAME, exe_md5.as_str()),
            ("data/a.dll", dll_md5.as_str()),
        ]);
        (stage, text)
    }

    #[test]
    fn check_deletes_extra_files_and_verifies() {
        let (stage, patch) = build_stage("check_ok");
        let report = check_inner(&stage, &patch).unwrap();

        assert!(report.ok);
        assert_eq!(report.file_count, 2);
        assert_eq!(report.removed, 1, "清单外的 evil.dll 必须被删掉");
        assert!(!Path::new(&report.root).join("evil.dll").exists());
        assert!(Path::new(&report.root).join(EXE_NAME).is_file());
        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn check_reports_md5_mismatch() {
        let (stage, _) = build_stage("check_bad");
        // exe 用真实摘要，确保失败点落在 data/a.dll 而不是被 exe 提前拦下
        let exe_md5 = crate::io::hash::to_hex(&crate::io::hash::md5(b"exe-bytes"));
        let wrong = crate::io::hash::to_hex(&crate::io::hash::md5(b"other"));
        let patch = patch_with(&[(EXE_NAME, exe_md5.as_str()), ("data/a.dll", wrong.as_str())]);
        let err = check_inner(&stage, &patch).unwrap_err();
        assert!(
            err.message.contains("游戏文件校验失败：data/a.dll"),
            "实际：{}",
            err.message
        );
        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn check_reports_missing_file() {
        let (stage, _) = build_stage("check_missing");
        let exe_md5 = crate::io::hash::to_hex(&crate::io::hash::md5(b"exe-bytes"));
        let patch = patch_with(&[(EXE_NAME, exe_md5.as_str()), ("data/missing.dll", EXE_MD5)]);
        let err = check_inner(&stage, &patch).unwrap_err();
        assert!(err.message.contains("文件缺失"), "实际：{}", err.message);
        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn commit_moves_stage_to_version_dir() {
        let (stage, patch) = build_stage("commit_ok");
        let install_root = temp_stage("commit_root");
        let meta = json!({
            "patchMd5": "0123456789abcdef0123456789abcdef",
            "architecture": "win64",
            "channels": ["stable"],
            "clientType": "opengl"
        });

        let report = commit(&stage, "3.10.0.1", &install_root, Some(&meta), &patch).unwrap();
        assert_eq!(report.file_count, 2);

        let target = Path::new(&report.path);
        assert_eq!(target, install_root.join("3.10.0.1"));
        assert!(target.join(EXE_NAME).is_file());
        assert!(target.join(PATCH_NAME).is_file());
        assert!(!stage.exists(), "暂存区必须被清掉");

        // 六字段元数据
        let marker: Value =
            serde_json::from_str(&fs::read_to_string(target.join(MARKER_NAME)).unwrap()).unwrap();
        let mut keys: Vec<&str> = marker
            .as_object()
            .unwrap()
            .keys()
            .map(|k| k.as_str())
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            vec![
                "architecture",
                "channels",
                "client_type",
                "installed_at",
                "patch_md5",
                "version"
            ]
        );
        assert_eq!(marker["version"], "3.10.0.1");
        assert_eq!(marker["channels"][0], "stable");

        let _ = fs::remove_dir_all(&install_root);
    }

    #[test]
    fn commit_is_idempotent_when_installed() {
        let install_root = temp_stage("commit_idem_root");
        let target = install_root.join("3.10.0.2");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join(MARKER_NAME), b"{}").unwrap();

        let (stage, patch) = build_stage("commit_idem");
        let report = commit(&stage, "3.10.0.2", &install_root, None, &patch).unwrap();
        assert_eq!(Path::new(&report.path), target);
        // 已装目录不被覆盖
        assert_eq!(fs::read_to_string(target.join(MARKER_NAME)).unwrap(), "{}");
        let _ = fs::remove_dir_all(&install_root);
    }

    #[test]
    fn commit_rejects_half_installed_target() {
        let install_root = temp_stage("commit_half_root");
        let target = install_root.join("3.10.0.3");
        fs::create_dir_all(&target).unwrap();

        let (stage, patch) = build_stage("commit_half");
        let err = commit(&stage, "3.10.0.3", &install_root, None, &patch).unwrap_err();
        assert!(
            err.message.contains("已有未完成的数据"),
            "实际：{}",
            err.message
        );
        // 半残留目录不被自动清理
        assert!(target.is_dir());
        let _ = fs::remove_dir_all(&install_root);
    }

    #[test]
    fn commit_cleans_stage_on_invalid_patch() {
        let (stage, _) = build_stage("commit_bad_patch");
        let install_root = temp_stage("commit_bad_root");
        let err = commit(&stage, "3.10.0.4", &install_root, None, "{}").unwrap_err();
        assert!(err.message.contains("清单"), "实际：{}", err.message);
        assert!(!stage.exists(), "失败也要清掉暂存区");
        assert!(!install_root.join("3.10.0.4").exists());
        let _ = fs::remove_dir_all(&install_root);
    }

    #[test]
    fn commit_rejects_bad_version_name() {
        let (stage, patch) = build_stage("commit_badver");
        let install_root = temp_stage("commit_badver_root");
        let err = commit(&stage, "../escape", &install_root, None, &patch).unwrap_err();
        assert!(err.message.contains("版本号"), "实际：{}", err.message);
        let _ = fs::remove_dir_all(&install_root);
    }

    /* ── 跨卷降级（审查 B2 硬化） ── */

    /// 跨卷判定的依据：Windows 的 ERROR_NOT_SAME_DEVICE(17)。
    ///
    /// 真跨卷要两块盘，单测里构造不出来，所以只锁住「错误码识别」这一环——
    /// 它正是回落逻辑的唯一开关，判错就会要么硬失败、要么把普通错误当跨卷吞掉。
    #[test]
    fn cross_device_error_is_recognized() {
        #[cfg(windows)]
        {
            let err = std::io::Error::from_raw_os_error(17);
            assert!(is_cross_device(&err), "os error 17 必须被识别为跨卷");
        }
        // 普通 IO 错误不能被误判成跨卷，否则真正的失败会被静默降级
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert!(!is_cross_device(&denied));
        let not_found = std::io::Error::from(std::io::ErrorKind::NotFound);
        assert!(!is_cross_device(&not_found));
    }

    /// 非跨卷时必须仍然走 rename：源目录改名后原路径消失、目标内容完整。
    /// 这是既有行为，跨卷回落不能把它改坏。
    #[test]
    fn move_game_root_uses_rename_on_same_volume() {
        let root = temp_stage("move_same_vol");
        let source = root.join("build_inner");
        fs::create_dir_all(source.join("data")).unwrap();
        fs::write(source.join(EXE_NAME), b"exe-bytes").unwrap();
        fs::write(source.join("data").join("a.dll"), b"dll-bytes").unwrap();
        let target = root.join("3.10.0.9");

        move_game_root(&source, &target).unwrap();

        assert!(target.is_dir());
        assert!(target.join(EXE_NAME).is_file());
        assert!(target.join("data").join("a.dll").is_file());
        assert!(!source.exists(), "rename 成功后源目录不该还在");
        let _ = fs::remove_dir_all(&root);
    }

    /// V2 回归：`cleanup_stage` 只删符合暂存前缀的目录。
    ///
    /// `stage` 来自 RPC 入参，属不可信输入；若无条件 `remove_dir_all`，
    /// 可能删除任意路径。这里验证非暂存命名目录必须被保留。
    #[test]
    fn cleanup_stage_only_removes_stage_prefixed_dirs() {
        let base = std::env::temp_dir().join(format!("mcdev_cleanup_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let stage_dir = base.join(".game-install-abc123");
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("file.txt"), b"x").unwrap();

        let other_dir = base.join("not_a_stage");
        fs::create_dir_all(&other_dir).unwrap();
        fs::write(other_dir.join("user.txt"), b"keep").unwrap();

        cleanup_stage(&stage_dir);
        cleanup_stage(&other_dir);

        assert!(
            !stage_dir.exists(),
            "符合暂存前缀的目录应被清理"
        );
        assert!(
            other_dir.is_dir(),
            "非暂存命名目录必须保留，不能被误删"
        );
        assert_eq!(
            fs::read_to_string(other_dir.join("user.txt")).unwrap(),
            "keep",
            "非暂存目录的内容必须完好"
        );

        let _ = fs::remove_dir_all(&base);
    }
}
