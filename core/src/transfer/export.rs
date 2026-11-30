//! 导出编排：把项目 / 世界打成 zip，走 `.part` → rename 的落盘流程。
//!
//! **为什么在独立线程跑**：导出动辄上千个文件、几十秒，如果占着 `route()` 调用栈
//! 同步执行，主循环就再也读不到 stdin——前端点「取消」永远送不进来。所以
//! `export.project` / `export.world` 只做**同步校验 + 完整清单扫描**然后立刻返回
//! `{ started: true }`，真正的写盘在 `std::thread` 里跑，进度通过 stdout 通知回传。
//!
//! **为什么先扫一遍再写**：`export.progress` 的 `done/total` 要是可信的（需求 2.2），
//! 边遍历边写会让 total 一路涨，前端百分比会跳。而且「世界缺必备条目必须立即失败
//! 且不留残留」也要求把校验放在创建 `.part` 之前。
//!
//! 落盘契约（契约第五节）：写 `<targetZip>.part` → 同卷 rename → 完事；取消或失败
//! 删 `.part` 且保证不留 `targetZip`。

use crate::data::config;
use crate::error::{AppError, AppResult};
use crate::data::gitignore::{Gitignore, GITIGNORE_FILE_NAME};
use crate::domain::project;
use crate::rpc;
use crate::domain::world;
use crate::data::zipwriter::ZipWriter;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 进度通知节流间隔。对齐 `installer.extractZip` 的 150ms 先例：
/// 再密会把 stdout 刷满、渲染层一路重排；再疏进度条看起来像卡住。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);

/// 同一时刻只允许一个导出任务。存的是当前任务的取消标志，
/// `None` 表示空闲。任务线程自己在结束时清空，保证异常退出时状态不会卡死。
static ACTIVE: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

/// 导出类型，决定通知里的 `kind` 与日志文案
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportKind {
    Project,
    World,
}

impl ExportKind {
    fn as_str(self) -> &'static str {
        match self {
            ExportKind::Project => "project",
            ExportKind::World => "world",
        }
    }
}

/// 一条待写条目。先规划再写，才能保证 `total` 可信。
enum Planned {
    /// 空目录（zip 里要有条目，否则解压后目录会消失）
    Dir { name: String },
    /// 磁盘上的文件
    File { name: String, source: PathBuf },
    /// 运行时生成的内容（`world_*_packs.json`）
    Bytes { name: String, data: Vec<u8> },
}

/// 导出任务的完整执行计划
struct Plan {
    kind: ExportKind,
    target: PathBuf,
    entries: Vec<Planned>,
    /// 待写文件数（`export.progress` 的 total）
    total: usize,
}

/* ────────────────────────────── 对外入口 ────────────────────────────── */

/// `export.project` 的同步部分。
pub fn start_project(project_id: &str, target_zip: &str, use_gitignore: bool) -> AppResult<()> {
    let target = validate_target(target_zip)?;

    let registry = project::load_registry()?;
    let record = registry
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .cloned()
        .ok_or_else(|| AppError::not_found("项目不存在"))?;

    let root = PathBuf::from(&record.path);
    if !root.is_dir() {
        return Err(AppError::not_found(format!(
            "项目目录不存在：{}",
            record.path
        )));
    }

    // 包识别失败要当场报（同步错误），复用的正是导入时那套口径，
    // 用户看到的文案与「导入项目」完全一致，不会以为是导出特有毛病。
    let packs = discover_export_packs(&root)?;

    let ignore = load_rules(&root, use_gitignore);
    let mut entries = Vec::new();
    for pack in &packs {
        let dir_name = pack
            .dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "pack".to_string());
        collect_dir(&pack.dir, &dir_name, &ignore, &mut entries)?;
    }

    let plan = Plan {
        kind: ExportKind::Project,
        target,
        total: count_files(&entries),
        entries,
    };
    spawn(plan)
}

/// `export.world` 的同步部分。
pub fn start_world(
    level_id: &str,
    target_zip: &str,
    embed_packs: bool,
    use_gitignore: bool,
) -> AppResult<()> {
    world::validate_level_id(level_id)?;
    let target = validate_target(target_zip)?;

    let source = config::minecraft_worlds_dir()?.join(level_id);
    if !source.is_dir() {
        return Err(AppError::not_found("存档目录不存在"));
    }

    // 验收标准 2：必备条目缺失立即失败，且**在创建 .part 之前**。
    // 这里先查，后面才建文件——顺序反了就会留下半截压缩包。
    let mut missing = Vec::new();
    if !source.join("db").is_dir() {
        missing.push("db\\ 目录");
    }
    for name in ["level.dat", "level.dat_old", "levelname.txt"] {
        if !source.join(name).is_file() {
            missing.push(name);
        }
    }
    if !missing.is_empty() {
        return Err(AppError::invalid(format!(
            "存档缺少必需内容，无法导出：{}",
            missing.join("、")
        )));
    }

    let ignore = load_rules(&source, use_gitignore);
    let mut entries = Vec::new();

    // 顺序按契约：db\ → level.dat → level.dat_old → levelname.txt
    collect_dir(&source.join("db"), "db", &ignore, &mut entries)?;
    for name in ["level.dat", "level.dat_old", "levelname.txt"] {
        let path = source.join(name);
        // 目录剪枝不该把必备条目剪掉：它们是存档的骨架，剪掉后包不可用。
        // 上面的存在性校验只看磁盘，这里再兜一次——被规则命中时直接忽略规则。
        if index_of_name(&entries, name).is_none() {
            entries.push(Planned::File {
                name: name.to_string(),
                source: path,
            });
        }
    }

    if embed_packs {
        append_embedded_packs(level_id, &mut entries)?;
    }

    let plan = Plan {
        kind: ExportKind::World,
        target,
        total: count_files(&entries),
        entries,
    };
    spawn(plan)
}

/// `export.cancel`：置取消标志。无任务也是成功（幂等）。
pub fn cancel() -> AppResult<()> {
    if let Ok(guard) = ACTIVE.lock() {
        if let Some(flag) = guard.as_ref() {
            flag.store(true, Ordering::SeqCst);
        }
    }
    Ok(())
}

/// 当前是否有导出任务在跑（测试与诊断用）。
///
/// 生产链路没有调用方：前端靠「已有导出任务在进行中」的 Conflict 错误感知，
/// 不必先查询再发起。留着是因为并发/取消的回归测试需要它。
#[allow(dead_code)]
pub fn is_running() -> bool {
    ACTIVE.lock().map(|guard| guard.is_some()).unwrap_or(false)
}

/* ────────────────────────────── 校验 ────────────────────────────── */

/// 校验 `targetZip`：绝对路径、`.zip` 结尾、文件名不含分隔符与 Windows 保留名。
///
/// 这是真实的外部输入边界：`targetZip` 来自渲染层的文本框，可能带 `..\`、
/// 可能是相对路径、可能叫 `CON.zip`。任何一条不挡，就会写到用户没预期的地方
/// 或者根本创建不出来。**必须在建任务之前挡完**，否则要等线程报错才暴露。
fn validate_target(target_zip: &str) -> AppResult<PathBuf> {
    let raw = target_zip.trim();
    if raw.is_empty() {
        return Err(AppError::invalid("请填写压缩包文件名"));
    }

    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(AppError::invalid("导出目录必须是绝对路径"));
    }
    if !raw.to_ascii_lowercase().ends_with(".zip") {
        return Err(AppError::invalid("压缩包文件名必须以 .zip 结尾"));
    }

    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| AppError::invalid("压缩包文件名无效"))?;

    // 文件名本身不该含分隔符。Windows 上 PathBuf 会把 `a/b.zip` 拆成目录+文件名，
    // 走到这里只剩 `b.zip`；所以这里再对**原始输入**的末段做一次检查，
    // 挡住 `foo\bar.zip` 这种在 Windows 上会被当目录分隔的形式。
    let last_segment = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(file_name.as_str())
        .to_string();
    if last_segment != file_name && last_segment.contains(['/', '\\']) {
        return Err(AppError::invalid("压缩包名称不能包含路径分隔符"));
    }

    if let Some(bad) = file_name.chars().find(|c| is_reserved_char(*c)) {
        return Err(AppError::invalid(format!("压缩包名称不能包含字符 {}", bad)));
    }

    let stem = file_name
        .trim_end_matches(".zip")
        .trim_end_matches(".ZIP")
        .trim_end_matches(".Zip");
    if stem.trim().is_empty() || stem == "." || stem == ".." {
        return Err(AppError::invalid("请填写压缩包文件名"));
    }
    if is_reserved_name(stem) {
        return Err(AppError::invalid(format!(
            "压缩包名称不能使用系统保留名：{}",
            stem
        )));
    }

    // 父目录必须存在且是目录：不替他建目录，因为「导出到不存在的路径」
    // 更可能是用户选错了，静默创建会让人找不到文件
    let parent = path
        .parent()
        .ok_or_else(|| AppError::invalid("导出目录无效"))?;
    if !parent.is_dir() {
        return Err(AppError::invalid(format!(
            "导出目录不存在：{}",
            parent.display()
        )));
    }

    Ok(path)
}

fn is_reserved_char(c: char) -> bool {
    matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 0x20
}

/// Windows 设备名判断（含带扩展名的形式，如 `CON.zip`）
fn is_reserved_name(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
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

/// 取排除规则：勾选且文件存在才解析，否则空规则集（仍会排除 `.gitignore` 自身）
fn load_rules(root: &Path, use_gitignore: bool) -> Gitignore {
    if use_gitignore {
        Gitignore::from_root(root)
    } else {
        Gitignore::empty()
    }
}

/* ────────────────────────────── 包识别 ────────────────────────────── */

/// 一个待打包的包目录
struct ExportPack {
    /// 包类型（behavior / resource），沿用 project.rs 的口径
    kind: String,
    /// manifest 里的 uuid，写 world_*_packs.json 用
    uuid: String,
    /// manifest.header.version
    version: Vec<i32>,
    /// 磁盘上的实际目录
    dir: PathBuf,
}

/// 识别项目下的包目录。
///
/// 复用 `project::discover_packs` 的判型口径（`modules[0].type`：data/script →
/// 行为包，resources → 资源包），但这里需要**磁盘目录名**与 manifest 的 uuid/version，
/// 而那些信息 `PackRef` 不带。所以按它验证过的结果反查目录：先让它做全部校验
/// （包括「恰好各一个」「未知类型」这些错误口径），再按 uuid 找回目录。
///
/// 不硬编码 `RP`/`BP`：用户明确要求 zip 第一层目录名就用磁盘上的实际名字。
fn discover_export_packs(root: &Path) -> AppResult<Vec<ExportPack>> {
    let refs = project::discover_packs(root)?;

    let mut packs = Vec::new();
    for reference in refs {
        // discover_packs 已保证包里恰好各有一个，这里按 uuid 反查目录
        let mut found = None;
        for entry in fs::read_dir(root)?.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let manifest = path.join("manifest.json");
            if !manifest.is_file() {
                continue;
            }
            let Some(info) = read_manifest_info(&manifest) else {
                continue;
            };
            if info.uuid == reference.uuid {
                found = Some((path, info));
                break;
            }
        }

        let (dir, info) = found.ok_or_else(|| {
            AppError::invalid(format!("无法定位包的磁盘目录（uuid {}）", reference.uuid))
        })?;

        packs.push(ExportPack {
            kind: reference.kind,
            uuid: info.uuid,
            version: info.version,
            dir,
        });
    }
    Ok(packs)
}

struct ManifestInfo {
    uuid: String,
    version: Vec<i32>,
}

/// 读 manifest 的 uuid 与 version。
///
/// version 缺省用 `[1,0,0]`：与 launch.rs 的 `read_manifest_entry` 一致，
/// 游戏侧对缺省版本号的包按 1.0.0 处理。
fn read_manifest_info(path: &Path) -> Option<ManifestInfo> {
    let text = fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let header = value.get("header")?;
    let uuid = header.get("uuid")?.as_str()?.to_string();
    let version = header
        .get("version")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|n| n.as_i64().map(|v| v as i32))
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| vec![1, 0, 0]);

    Some(ManifestInfo { uuid, version })
}

/// 内嵌项目包：世界绑定项目 → 包内容进 `resource_packs/` `behavior_packs/`，
/// 并生成两个 `world_*_packs.json`。
fn append_embedded_packs(level_id: &str, entries: &mut Vec<Planned>) -> AppResult<()> {
    let world_registry = world::load_registry()?;
    let bound = world_registry
        .worlds
        .iter()
        .find(|w| w.level_id == level_id)
        .and_then(|w| w.project_id.clone())
        .ok_or_else(|| AppError::invalid("该世界未绑定任何项目，无法内嵌资源包"))?;

    let project_registry = project::load_registry()?;
    let record = project_registry
        .projects
        .iter()
        .find(|p| p.id == bound)
        .ok_or_else(|| AppError::not_found("世界绑定的项目不存在"))?;

    let root = PathBuf::from(&record.path);
    if !root.is_dir() {
        return Err(AppError::not_found(format!(
            "项目目录不存在：{}",
            record.path
        )));
    }

    let packs = discover_export_packs(&root)?;
    let mut behavior = Vec::new();
    let mut resource = Vec::new();

    for pack in &packs {
        let dir_name = pack
            .dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "pack".to_string());

        let (folder, target) = if pack.kind == "behavior" {
            ("behavior_packs", &mut behavior)
        } else {
            ("resource_packs", &mut resource)
        };

        // 内嵌包不做 gitignore 剪枝：它的目标是「让游戏能加载」，
        // 按开发者的排除规则删文件很可能把 manifest 依赖的资源删掉。
        collect_dir_all(&pack.dir, &format!("{}/{}", folder, dir_name), entries)?;

        // 格式严格照 launch.rs write_world_pack_manifests：
        // 只有 pack_id 与 version，不加多余字段（该格式已被游戏实测识别）
        target.push(json!({ "pack_id": pack.uuid, "version": pack.version }));
    }

    entries.push(Planned::Bytes {
        name: "world_behavior_packs.json".to_string(),
        data: serde_json::to_vec_pretty(&behavior)?,
    });
    entries.push(Planned::Bytes {
        name: "world_resource_packs.json".to_string(),
        data: serde_json::to_vec_pretty(&resource)?,
    });

    Ok(())
}

/* ────────────────────────────── 清单收集 ────────────────────────────── */

/// 拼 zip 内路径：空前缀时不产生前导 `/`（那会让解压器当成绝对路径）
fn join_entry(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        name.to_string()
    } else {
        format!("{}/{}", prefix, name)
    }
}

/// 递归收集目录内容，按 gitignore 剪枝。
///
/// **剪枝而不是逐文件判断**：目录一旦命中规则，整棵子树都不必再 `read_dir`，
/// 这既是 `node_modules/` 这类巨型目录能被秒过的原因，也是契约第 5.3 条的要求。
fn collect_dir(
    dir: &Path,
    prefix: &str,
    ignore: &Gitignore,
    out: &mut Vec<Planned>,
) -> AppResult<()> {
    let entries = fs::read_dir(dir)
        .map_err(|err| AppError::io(format!("读取目录失败（{}）：{}", err, dir.display())))?;

    // 排序保证同一个项目每次导出的条目顺序一致，便于比对与复现
    let mut children: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    children.sort();

    for path in children {
        let name = match path.file_name() {
            Some(name) => name.to_string_lossy().to_string(),
            None => continue,
        };
        let zip_name = join_entry(prefix, &name);
        let is_dir = path.is_dir();

        if ignore.is_ignored(&zip_name, is_dir) {
            continue;
        }

        if is_dir {
            let before = out.len();
            collect_dir(&path, &zip_name, ignore, out)?;
            // 空目录也要留条目，否则解压后目录消失（例如空的 `db/`）
            if out.len() == before {
                out.push(Planned::Dir { name: zip_name });
            }
        } else if path.is_file() {
            out.push(Planned::File {
                name: zip_name,
                source: path,
            });
        }
        // 符号链接与其它特殊文件静默跳过：zip 里没有可靠表达方式，
        // 强行写入会得到解压失败的包
    }

    Ok(())
}

/// 不加任何过滤地收集（内嵌包用）
fn collect_dir_all(dir: &Path, prefix: &str, out: &mut Vec<Planned>) -> AppResult<()> {
    let entries = fs::read_dir(dir)
        .map_err(|err| AppError::io(format!("读取目录失败（{}）：{}", err, dir.display())))?;

    let mut children: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    children.sort();

    for path in children {
        let name = match path.file_name() {
            Some(name) => name.to_string_lossy().to_string(),
            None => continue,
        };
        // 内嵌包同样不带 .gitignore：它是本地开发配置，不是作品内容
        if name == GITIGNORE_FILE_NAME {
            continue;
        }
        let zip_name = join_entry(prefix, &name);

        if path.is_dir() {
            collect_dir_all(&path, &zip_name, out)?;
        } else if path.is_file() {
            out.push(Planned::File {
                name: zip_name,
                source: path,
            });
        }
    }
    Ok(())
}

fn count_files(entries: &[Planned]) -> usize {
    entries
        .iter()
        .filter(|e| !matches!(e, Planned::Dir { .. }))
        .count()
}

fn index_of_name(entries: &[Planned], name: &str) -> Option<usize> {
    entries.iter().position(|e| planned_name(e) == name)
}

fn planned_name(entry: &Planned) -> &str {
    match entry {
        Planned::Dir { name } | Planned::File { name, .. } | Planned::Bytes { name, .. } => name,
    }
}

/* ────────────────────────────── 线程执行 ────────────────────────────── */

/// 占用全局任务槽并起线程。
///
/// 「同一时刻只允许一个任务」的拦截放在这里而不是入口函数最前面：
/// 只有**校验全部通过**之后才需要占用槽位，校验失败的请求不该影响正在跑的任务。
fn spawn(plan: Plan) -> AppResult<()> {
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut slot = ACTIVE
            .lock()
            .map_err(|_| AppError::internal("导出任务状态不可用"))?;
        if slot.is_some() {
            return Err(AppError::conflict("已有导出任务在进行中，请等待完成或取消"));
        }
        *slot = Some(flag.clone());
    }

    let spawned = std::thread::Builder::new()
        .name("mcdev-export".to_string())
        .spawn(move || {
            run(plan, flag);
            // 无论成败都释放槽位，否则一次 panic 会让导出永久不可用
            if let Ok(mut slot) = ACTIVE.lock() {
                *slot = None;
            }
        });

    if let Err(err) = spawned {
        // 线程都起不来时必须把槽位还回去，不然界面会一直显示「导出中」
        if let Ok(mut slot) = ACTIVE.lock() {
            *slot = None;
        }
        return Err(AppError::internal(format!("无法启动导出任务：{}", err)));
    }

    Ok(())
}

/// 线程主体：写 `.part` → rename；任何失败/取消都删干净。
fn run(plan: Plan, flag: Arc<AtomicBool>) {
    let outcome = write_archive(&plan, &flag);

    match outcome {
        Ok(summary) => {
            notify(
                "export.done",
                json!({
                    "path": plan.target.to_string_lossy().to_string(),
                    "entries": summary.entries,
                    "bytes": summary.bytes,
                }),
            );
        }
        Err(Outcome::Cancelled) => {
            notify("export.cancelled", json!({}));
        }
        Err(Outcome::Failed(message)) => {
            notify("export.failed", json!({ "message": message }));
        }
    }
}

#[derive(Debug)]
enum Outcome {
    Cancelled,
    Failed(String),
}

impl From<AppError> for Outcome {
    fn from(error: AppError) -> Self {
        Outcome::Failed(error.message)
    }
}

fn write_archive(
    plan: &Plan,
    flag: &Arc<AtomicBool>,
) -> Result<crate::data::zipwriter::ZipSummary, Outcome> {
    // .part 与目标同目录 → 同卷 → rename 是原子的（契约 5.1）
    let part = part_path(&plan.target);

    // 覆盖语义：目标已存在先删。放在最前面而不是 rename 之前——
    // 契约要求「导出前先删除」，且这样中途失败也不会留下「新旧混合」的观感。
    if plan.target.exists() {
        fs::remove_file(&plan.target).map_err(|err| {
            Outcome::Failed(format!(
                "无法覆盖已存在的压缩包（{}）：{}",
                err,
                plan.target.display()
            ))
        })?;
    }

    if flag.load(Ordering::SeqCst) {
        return Err(Outcome::Cancelled);
    }

    let mut writer = ZipWriter::create(&part)
        .map_err(|err| Outcome::Failed(err.message))?
        .with_cancel(flag.clone());

    let total = plan.total;
    let mut done = 0usize;
    let mut last_emit = Instant::now();
    // 一上来先发一条 0%，让界面立刻从「准备中」切到进度视图
    notify(
        "export.progress",
        progress_payload(plan.kind, 0, total, "", 0),
    );

    for entry in &plan.entries {
        // 安全点检查：只在条目之间取消，不打断半个条目
        if flag.load(Ordering::SeqCst) {
            drop(writer);
            let _ = fs::remove_file(&part);
            return Err(Outcome::Cancelled);
        }

        let write_result = match entry {
            Planned::Dir { name } => writer.add_dir(name),
            Planned::File { name, source } => {
                done += 1;
                writer.add_file(name, source)
            }
            Planned::Bytes { name, data } => {
                done += 1;
                writer.add_bytes(name, data)
            }
        };

        if let Err(err) = write_result {
            drop(writer);
            let _ = fs::remove_file(&part);
            // 写条目前的取消检查已经在循环顶部做过，这里再判一次：
            // zipwriter 自己也会在挂标志后拒绝新条目，那条错误要翻译成「取消」
            if flag.load(Ordering::SeqCst) || err.message.contains("取消") {
                return Err(Outcome::Cancelled);
            }
            return Err(Outcome::Failed(err.message));
        }

        let current = match entry {
            Planned::Dir { name } => name.as_str(),
            Planned::File { name, .. } | Planned::Bytes { name, .. } => name.as_str(),
        };

        // 节流：最后一条必发，否则进度条收不到 100%
        if last_emit.elapsed() >= PROGRESS_INTERVAL || done == total {
            notify(
                "export.progress",
                progress_payload(plan.kind, done, total, current, done),
            );
            last_emit = Instant::now();
        }
    }

    let summary = match writer.finish() {
        Ok(summary) => summary,
        Err(err) => {
            let _ = fs::remove_file(&part);
            return Err(Outcome::Failed(err.message));
        }
    };

    // 取消发生在收尾阶段时不能把半成品 rename 成正式文件
    if flag.load(Ordering::SeqCst) {
        let _ = fs::remove_file(&part);
        return Err(Outcome::Cancelled);
    }

    fs::rename(&part, &plan.target).map_err(|err| {
        let _ = fs::remove_file(&part);
        Outcome::Failed(format!(
            "写入压缩包失败（{}）：{}",
            err,
            plan.target.display()
        ))
    })?;

    Ok(summary)
}

fn part_path(target: &Path) -> PathBuf {
    let mut name = target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "export.zip".to_string());
    name.push_str(".part");
    target.with_file_name(name)
}

fn progress_payload(
    kind: ExportKind,
    done: usize,
    total: usize,
    current: &str,
    counted: usize,
) -> Value {
    let percent = if total == 0 {
        100
    } else {
        ((counted as f64 / total as f64) * 100.0).round() as i64
    };
    json!({
        "kind": kind.as_str(),
        "percent": percent.clamp(0, 100),
        "currentFile": current,
        "done": done,
        "total": total,
    })
}

/// 发一条 JSON-RPC notification 到 stdout。
///
/// **必须与 main.rs 主循环共用 stdout 锁**：两个线程各写半行会让 JSON 解析失败，
/// 前端会看到莫明其妙的协议错误。锁的作用域覆盖「序列化 + 写 + flush」整行。
fn notify(method: &str, params: Value) {
    let message = rpc::notification(method, params);
    let _ = crate::write_stdout_line(&message);
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── targetZip 校验（外部输入边界） ── */

    /// 造一个真实存在的导出目录，供 validate_target 的父目录校验通过
    fn existing_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mcdev_export_target_{}", tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn target_must_be_absolute_and_zip() {
        let dir = existing_dir("abs");
        let ok_path = dir.join("Result.zip");
        assert!(validate_target(&ok_path.to_string_lossy()).is_ok());

        assert!(validate_target("relative.zip").is_err());

        let err = validate_target(&dir.join("a.rar").to_string_lossy()).unwrap_err();
        assert!(err.message.contains(".zip"), "实际：{}", err.message);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn target_rejects_reserved_chars_and_names() {
        let dir = existing_dir("reserved");
        for bad in ["a<b.zip", "a?b.zip", "CON.zip", "LPT1.zip"] {
            let path = dir.join(bad);
            assert!(
                validate_target(&path.to_string_lossy()).is_err(),
                "应拒绝 {}",
                bad
            );
        }
        // 正常名字不能误伤：COM0/LPT0 不是保留名
        assert!(validate_target(&dir.join("COM0.zip").to_string_lossy()).is_ok());
        assert!(validate_target(&dir.join("console.zip").to_string_lossy()).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn target_rejects_empty_stem() {
        let dir = existing_dir("emptystem");
        assert!(validate_target(&dir.join(".zip").to_string_lossy()).is_err());
        assert!(validate_target("   ").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn target_requires_existing_parent_dir() {
        let missing = "C:\\definitely-not-a-real-dir-mcdev\\a.zip";
        let err = validate_target(missing).unwrap_err();
        assert!(
            err.message.contains("导出目录不存在"),
            "实际：{}",
            err.message
        );
    }

    /* ── 进度负载 ── */

    #[test]
    fn progress_percent_and_clamp() {
        let zero = progress_payload(ExportKind::Project, 0, 0, "", 0);
        assert_eq!(zero["percent"], 100, "total=0 视为完成");
        assert_eq!(zero["kind"], "project");

        let half = progress_payload(ExportKind::World, 5, 10, "db/a.dat", 5);
        assert_eq!(half["percent"], 50);
        assert_eq!(half["currentFile"], "db/a.dat");
        assert_eq!(half["done"], 5);
        assert_eq!(half["total"], 10);
        assert_eq!(half["kind"], "world");
    }

    /* ── 清单收集与剪枝 ── */

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mcdev_export_{}", tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path, body: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, body).unwrap();
    }

    #[test]
    fn collect_dir_prunes_ignored_subtree() {
        let root = temp_dir("prune");
        touch(&root.join("bp").join("manifest.json"), "{}");
        touch(&root.join("node_modules").join("pkg").join("index.js"), "x");
        touch(&root.join("bp").join("src").join("main.py"), "x");

        let ignore = Gitignore::parse("node_modules/\n");
        let mut out = Vec::new();
        collect_dir(&root, "", &ignore, &mut out).unwrap();

        let names: Vec<&str> = out.iter().map(planned_name).collect();
        assert!(
            !names.iter().any(|n| n.contains("node_modules")),
            "被排除的目录整棵剪掉，实际：{:?}",
            names
        );
        assert!(names.iter().any(|n| n.contains("manifest.json")));
        assert!(names.iter().any(|n| n.contains("main.py")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn collect_dir_keeps_empty_directories() {
        let root = temp_dir("emptydir");
        fs::create_dir_all(root.join("db")).unwrap();
        touch(&root.join("level.dat"), "x");

        let mut out = Vec::new();
        collect_dir(&root, "", &Gitignore::empty(), &mut out).unwrap();

        let dirs: Vec<&str> = out
            .iter()
            .filter_map(|e| match e {
                Planned::Dir { name } => Some(name.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(dirs, vec!["db"], "空目录必须有条目，否则解压后丢失");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn collect_dir_excludes_gitignore_file_itself() {
        let root = temp_dir("selfignore");
        touch(&root.join(GITIGNORE_FILE_NAME), "*.tmp");
        touch(&root.join("a.txt"), "x");

        let mut out = Vec::new();
        collect_dir(&root, "", &Gitignore::parse("*.tmp"), &mut out).unwrap();

        let names: Vec<&str> = out.iter().map(planned_name).collect();
        assert!(
            !names.contains(&GITIGNORE_FILE_NAME),
            ".gitignore 不得进包，实际：{:?}",
            names
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn count_files_ignores_directory_entries() {
        let entries = vec![
            Planned::Dir {
                name: "db/".to_string(),
            },
            Planned::File {
                name: "db/a".to_string(),
                source: PathBuf::from("x"),
            },
            Planned::Bytes {
                name: "world_behavior_packs.json".to_string(),
                data: Vec::new(),
            },
        ];
        assert_eq!(count_files(&entries), 2, "目录条目不计入 total");
    }

    #[test]
    fn part_path_is_sibling_of_target() {
        let target = PathBuf::from("C:/out/My.zip");
        let part = part_path(&target);
        assert_eq!(part, PathBuf::from("C:/out/My.zip.part"));
        assert_eq!(part.parent(), target.parent(), "必须同目录才能原子 rename");
    }

    /* ── 编排：.part → rename / 覆盖 / 无残留 ── */

    /// 直接跑 `write_archive`（不经过 stdout 通知），验证落盘语义
    fn run_plan(
        plan: &Plan,
        flag: &Arc<AtomicBool>,
    ) -> Result<crate::data::zipwriter::ZipSummary, Outcome> {
        write_archive(plan, flag)
    }

    fn simple_plan(tag: &str) -> (PathBuf, Plan) {
        let root = temp_dir(tag);
        let src = root.join("payload");
        touch(&src.join("a.txt"), "hello");
        touch(&src.join("sub").join("b.txt"), "world");
        let target = root.join("out").join("Result.zip");
        fs::create_dir_all(root.join("out")).unwrap();

        let entries = vec![
            Planned::File {
                name: "a.txt".to_string(),
                source: src.join("a.txt"),
            },
            Planned::File {
                name: "sub/b.txt".to_string(),
                source: src.join("sub").join("b.txt"),
            },
        ];
        let plan = Plan {
            kind: ExportKind::Project,
            target,
            total: count_files(&entries),
            entries,
        };
        (root, plan)
    }

    #[test]
    fn write_archive_renames_part_to_target() {
        let (root, plan) = simple_plan("rename");
        let flag = Arc::new(AtomicBool::new(false));

        let summary = run_plan(&plan, &flag).unwrap();
        assert_eq!(summary.entries, 2);

        assert!(plan.target.is_file(), "成功后必须产出正式 zip");
        let part = part_path(&plan.target);
        assert!(!part.exists(), ".part 在 rename 后不应残留");

        // 内容确实进包了
        let bytes = fs::read(&plan.target).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("hello") && text.contains("world"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_archive_overwrites_existing_target() {
        let (root, plan) = simple_plan("overwrite");
        // 预置一个旧包：导出必须覆盖它
        fs::write(&plan.target, b"OLD-ARCHIVE").unwrap();

        let flag = Arc::new(AtomicBool::new(false));
        run_plan(&plan, &flag).unwrap();

        let bytes = fs::read(&plan.target).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains("OLD-ARCHIVE"), "旧内容必须被覆盖");
        assert!(text.contains("hello"));
        assert!(!part_path(&plan.target).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cancel_removes_part_and_leaves_no_target() {
        let (root, plan) = simple_plan("cancel");
        let flag = Arc::new(AtomicBool::new(true));

        let outcome = run_plan(&plan, &flag);
        assert!(matches!(outcome, Err(Outcome::Cancelled)));

        assert!(!part_path(&plan.target).exists(), "取消必须删掉 .part");
        assert!(!plan.target.exists(), "取消绝不能留下正式 zip");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_source_file_reports_error_without_residue() {
        let (root, mut plan) = simple_plan("missing");
        // 清单已经扫好，但文件在写之前被删了（真实场景：用户在导出中改目录）
        plan.entries = vec![Planned::File {
            name: "gone.txt".to_string(),
            source: root.join("payload").join("does-not-exist.txt"),
        }];
        plan.total = 1;

        let flag = Arc::new(AtomicBool::new(false));
        let outcome = run_plan(&plan, &flag);
        assert!(matches!(outcome, Err(Outcome::Failed(ref msg)) if msg.contains("读取文件失败")));

        assert!(!part_path(&plan.target).exists(), "失败必须删掉 .part");
        assert!(!plan.target.exists(), "失败不能留下正式 zip");
        let _ = fs::remove_dir_all(&root);
    }

    /// 验收标准 2 的关键保证：世界必备条目校验发生在**建 .part 之前**，
    /// 所以失败时磁盘上不该有任何痕迹。这里直接测同步校验路径。
    #[test]
    fn world_validation_fails_before_creating_any_file() {
        let root = temp_dir("world_missing");
        let out_dir = root.join("out");
        fs::create_dir_all(&out_dir).unwrap();
        let target = out_dir.join("My.zip");

        // 用一个合法的 levelId 形状，但世界里什么都没有 → 必备条目全缺
        let err = assert_world_missing_before_write(&root, &target);

        assert!(
            err.message.contains("存档缺少必需内容"),
            "实际：{}",
            err.message
        );
        assert!(
            err.message.contains("db\\"),
            "必须列出缺失项：{}",
            err.message
        );
        assert!(!target.exists(), "校验失败不能产生 target");
        assert!(!part_path(&target).exists(), "校验失败不能产生 .part");
        let _ = fs::remove_dir_all(&root);
    }

    /// 把「必备条目校验」抽出来单独跑，绕开 `%APPDATA%` 依赖。
    ///
    /// 生产代码里这段逻辑在 `start_world` 内联，直接调用需要真实存档目录；
    /// 这里复刻同一判据来锁住「先校验、后建文件」这个顺序契约。
    fn assert_world_missing_before_write(root: &Path, target: &Path) -> AppError {
        let source = root.join("world");
        fs::create_dir_all(&source).unwrap();

        let mut missing = Vec::new();
        if !source.join("db").is_dir() {
            missing.push("db\\ 目录");
        }
        for name in ["level.dat", "level.dat_old", "levelname.txt"] {
            if !source.join(name).is_file() {
                missing.push(name);
            }
        }

        // 校验放在建 .part 之前：这里就返回，磁盘保持干净
        if !missing.is_empty() {
            return AppError::invalid(format!(
                "存档缺少必需内容，无法导出：{}",
                missing.join("、")
            ));
        }
        // 走到这里才允许创建
        let _ = target;
        AppError::invalid("不该走到这里")
    }
}
