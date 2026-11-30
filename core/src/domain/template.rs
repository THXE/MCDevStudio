//! 模板系统：识别、导入、从项目生成、实例化项目。
//!
//! 契约见 `docs/模板系统.md`。三条容易踩的实现约束都在这里落实：
//!
//! 1. **占位符替换是单遍的**：先把「占位符 → 值」整理成表、按键长降序，
//!    再一次性扫描原文本，命中即追加替换值并跳过键长。禁止「对每个占位符各跑
//!    一遍 `String::replace`」——那会在第一个替换结果里再次命中后续占位符，
//!    把用户填的作品名又改掉。
//! 2. **替换覆盖目录名、文件名、文本内容三处**。文件名这处最容易漏：
//!    `RegisterSystem` 的 clsPath 第二段是模块名，文件名不换，clsPath 就指向
//!    一个不存在的文件，项目一加载就 import 失败，且**没有任何报错**。
//! 3. **失败必须回滚**：实例化任何一步失败都要删掉已建目录，不能留下半成品
//!    让用户重试时撞「目标目录已存在」。

use crate::data::config;
use crate::error::{AppError, AppResult};
use crate::domain::game::now_iso8601;
use crate::domain::project::{self, PackRef};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/* ============================================================
   占位符
   ============================================================ */

pub const PH_NAMESPACE: &str = "MCDEVS_NAMESPACE";
pub const PH_PROJECTNAME: &str = "MCDEVS_PROJECTNAME";
pub const PH_DISPLAYNAME: &str = "MCDEVS_DISPLAYNAME";

/// 32 位十六进制（无连字符）的随机值。
///
/// `_32` 指**字符数**，不是位宽：32 个十六进制字符恰好是一个 128 位 UUID。
pub const PH_UUID_32: &str = "MCDEVS_UUID_32";

/// 与 `MCDEVS_UUID_32` **同一个 128 位值**的无符号十进制表示。
///
/// 之所以是「同一个值」而不是另生成一个：模板里常见「同一标识在一处用 16 进制、
/// 另一处用十进制」的写法，若两者独立随机，引用关系当场就断了。
pub const PH_UUID_32_UNS: &str = "MCDEVS_UUID_32_UNS";

/// 8-4-4-4-12 带连字符的标准 UUID 形式，供 `manifest.json` 的 uuid 用。
///
/// 官方文档只写「uuid」，未规定必须带连字符；但官方示例一律带连字符，
/// 而 manifest 写错会让包直接加载不了。这里不在未查证的形态上赌。
pub const PH_UUID_HYPHEN: &str = "MCDEVS_UUID_36";

/// 内置模板 id 前缀。带此前缀的 id 一律走 `builtin_root`，不进注册表。
pub const BUILTIN_PREFIX: &str = "builtin:";

/// 文本文件后缀白名单：只有这些后缀的文件才尝试占位符替换。
///
/// 白名单之外一律**逐字节原样复制**。不做编码嗅探——既没有可靠依据，
/// 也会把一个恰好能按 UTF-8 解出来的二进制文件改坏。
const TEXT_EXTENSIONS: [&str; 24] = [
    "json", "js", "ts", "py", "txt", "md", "xml", "lang", "mcfunction", "yml", "yaml",
    "properties", "cfg", "ini", "html", "css", "material", "vertex", "fragment", "hlsl",
    "frag", "vert", "fs", "vs",
];

/// 压缩包里的系统产物，不参与「恰好一个项目根目录」的计数。
const IGNORED_ROOT_NAMES: [&str; 1] = ["__MACOSX"];

/* ============================================================
   数据结构
   ============================================================ */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    /// builtin | import | project
    pub source: String,
    /// **外层目录**（含唯一的项目根目录）
    pub path: String,
    pub project_root_name: String,
    pub created_at: String,
    /// 识别到的包。注册表项损坏时为空数组——这是正常返回形态，不是错误。
    pub packs: Vec<PackRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRegistry {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub templates: Vec<TemplateRecord>,
}

/// 注册表里的一条记录。与 `TemplateInfo` 分开：注册表只存元数据，
/// `packs` 与 `projectRootName` 每次从磁盘现算，避免模板目录被外部改动后失配。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRecord {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// import | project
    pub source: String,
    pub path: String,
    pub project_root_name: String,
    pub created_at: String,
}

/// 预检结果：给导入弹窗填默认值用，不落盘。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateProbe {
    pub project_root_name: String,
    pub packs: Vec<PackRef>,
}

/* ============================================================
   注册表
   ============================================================ */

pub fn load_registry() -> AppResult<TemplateRegistry> {
    let path = config::templates_path()?;
    Ok(
        config::read_json::<TemplateRegistry>(&path)?.unwrap_or(TemplateRegistry {
            version: 1,
            templates: Vec::new(),
        }),
    )
}

pub fn save_registry(registry: &TemplateRegistry) -> AppResult<()> {
    let path = config::templates_path()?;
    let mut value = registry.clone();
    value.version = 1;
    config::write_json_atomic(&path, &value)
}

/* ============================================================
   项目根目录识别
   ============================================================ */

/// 该条目是否在识别时可忽略（系统产物）。
fn is_ignorable(name: &str) -> bool {
    IGNORED_ROOT_NAMES.contains(&name) || name.starts_with('.') || name.starts_with('_')
}

/// 识别外层目录下**唯一**的项目根目录名。
///
/// 口径（契约 2.1）：
/// - 根下直接出现文件 → 失败。模板文件必须整体装在一个项目根目录里，
///   否则解压到项目目录后会和用户已有内容混在一起，谁也分不清归属。
/// - 忽略 `__MACOSX/` 与 `.` / `_` 开头的项（macOS 压缩的系统产物）。
///   这是**唯一**允许的忽略，不是对任意垃圾的容忍。
/// - 剩下恰好一个目录 → 它就是项目根目录。
pub fn detect_project_root(dir: &Path) -> AppResult<String> {
    if !dir.is_dir() {
        return Err(AppError::not_found(format!(
            "模板目录不存在：{}",
            dir.display()
        )));
    }

    let mut dirs: Vec<String> = Vec::new();
    let mut stray_files: Vec<String> = Vec::new();

    for entry in fs::read_dir(dir)?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignorable(&name) {
            continue;
        }
        if entry.path().is_dir() {
            dirs.push(name);
        } else {
            stray_files.push(name);
        }
    }

    // 根下直接有文件优先报：它比「目录数量不对」更贴近用户实际做错的事
    if !stray_files.is_empty() {
        return Err(AppError::invalid(format!(
            "模板包根目录不能直接放文件，必须包含一个项目根目录。多余文件：{}",
            stray_files.join("、")
        )));
    }

    match dirs.len() {
        0 => Err(AppError::invalid(
            "模板包是空的，需要包含一个带行为包与资源包的项目根目录",
        )),
        1 => Ok(dirs.remove(0)),
        _ => Err(AppError::invalid(format!(
            "模板包根目录下只能有一个项目根目录，实际找到 {} 个：{}",
            dirs.len(),
            dirs.join("、")
        ))),
    }
}

/// 预检一个模板目录：识别项目根目录 + 校验行为包与资源包各一个。
///
/// 包类型判定**复用** `project::discover_packs`，不另写一份口径——
/// 导入项目与导入模板两处一旦分叉，就会出现「项目能导入、模板说结构不对」。
pub fn probe_template_dir(dir: &Path) -> AppResult<TemplateProbe> {
    let project_root_name = detect_project_root(dir)?;
    let packs = project::discover_packs(&dir.join(&project_root_name))?;
    Ok(TemplateProbe {
        project_root_name,
        packs,
    })
}

/* ============================================================
   列表
   ============================================================ */

/// 内置模板的展示名与说明。内置模板不进注册表，名称只能从代码里来。
fn builtin_meta(id: &str) -> (&'static str, &'static str) {
    match id {
        "blank" => ("空白模组", "行为包 + 资源包 + 入口与服务端系统，不含示例内容"),
        "item" => ("物品扩展", "空白模组 + 一份示例物品定义"),
        "block" => ("方块包", "空白模组 + 一份示例方块定义"),
        _ => ("", ""),
    }
}

/// 列出内置模板。
///
/// **单个内置模板坏掉不报错，跳过该条**：它是随软件分发的只读资源，
/// 用户既改不了也删不掉，把错误摊在列表里只会制造无法处理的红色条目。
fn list_builtins(builtin_root: &Path) -> Vec<TemplateInfo> {
    let Ok(entries) = fs::read_dir(builtin_root) else {
        return Vec::new();
    };

    let mut list = Vec::new();
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let short = entry.file_name().to_string_lossy().to_string();
        let (name, description) = builtin_meta(&short);
        // 只认代码里登记过的内置模板：仓库 templates/ 下万一有别的目录，
        // 也不该被当成模板露出来（它没有可信的名称与说明）。
        if name.is_empty() {
            continue;
        }
        let probe = match probe_template_dir(&entry.path()) {
            Ok(probe) => probe,
            Err(_) => continue,
        };
        list.push(TemplateInfo {
            id: format!("{}{}", BUILTIN_PREFIX, short),
            name: name.to_string(),
            description: description.to_string(),
            source: "builtin".to_string(),
            path: entry.path().to_string_lossy().to_string(),
            project_root_name: probe.project_root_name,
            created_at: String::new(),
            packs: probe.packs,
        });
    }

    // 固定按 blank / item / block 的直觉顺序，目录枚举顺序在 Windows 上不保证
    list.sort_by_key(|item| match item.id.trim_start_matches(BUILTIN_PREFIX) {
        "blank" => 0,
        "item" => 1,
        "block" => 2,
        _ => 9,
    });
    list
}

/// 列出全部模板：内置在前，注册表项按创建时间倒序在后。
///
/// 注册表项**即使目录已损坏也返回，只把 `packs` 置空**。跳过会让用户既看不到
/// 也删不掉那条坏记录，它会永远留在 `templates.json` 里。内置模板的取舍相反，
/// 理由见 `list_builtins`。
pub fn list_templates(builtin_root: Option<&Path>) -> AppResult<Vec<TemplateInfo>> {
    let mut list = match builtin_root {
        Some(root) => list_builtins(root),
        None => Vec::new(),
    };

    let registry = load_registry()?;
    let mut records = registry.templates;
    records.sort_by(|a, b| b.created_at.cmp(&a.created_at));

    for record in records {
        let dir = PathBuf::from(&record.path);
        let (project_root_name, packs) = match probe_template_dir(&dir) {
            Ok(probe) => (probe.project_root_name, probe.packs),
            // 目录被外部删掉或结构被改坏：仍返回，packs 置空
            Err(_) => (record.project_root_name.clone(), Vec::new()),
        };
        list.push(TemplateInfo {
            id: record.id,
            name: record.name,
            description: record.description,
            source: record.source,
            path: record.path,
            project_root_name,
            created_at: record.created_at,
            packs,
        });
    }

    Ok(list)
}

/* ============================================================
   导入与删除
   ============================================================ */

fn validate_template_name(name: &str) -> AppResult<()> {
    if name.trim().is_empty() {
        return Err(AppError::invalid("模板名称不能为空"));
    }
    if name.chars().count() > 64 {
        return Err(AppError::invalid("模板名称过长"));
    }
    Ok(())
}

/// 把解压好的暂存目录转正为模板。
///
/// 顺序是「先校验、再 rename、最后写登记」：校验不过时暂存目录原样留着，
/// 由主进程在 finally 里清掉，内核不碰别人的临时目录。
pub fn import_template(
    staging: &Path,
    id: &str,
    name: &str,
    description: &str,
) -> AppResult<TemplateInfo> {
    validate_template_name(name)?;
    if id.trim().is_empty() {
        return Err(AppError::invalid("模板 id 不能为空"));
    }
    if id.starts_with(BUILTIN_PREFIX) {
        return Err(AppError::invalid(
            "模板 id 不能使用内置前缀，该前缀保留给随软件分发的模板",
        ));
    }

    // 校验放在 rename 之前：坏包永远进不了 templates/ 目录
    let probe = probe_template_dir(staging)?;

    let target = config::templates_dir()?.join(id);
    if target.exists() {
        return Err(AppError::conflict(format!(
            "模板目录已存在：{}",
            target.display()
        )));
    }
    if let Some(parent) = target.parent() {
        config::ensure_dir(parent)?;
    }

    fs::rename(staging, &target).map_err(|error| {
        AppError::io(format!(
            "模板转正失败（{}）：{}",
            target.display(),
            error
        ))
    })?;

    let record = TemplateRecord {
        id: id.to_string(),
        name: name.trim().to_string(),
        description: description.trim().to_string(),
        source: "import".to_string(),
        path: target.to_string_lossy().to_string(),
        project_root_name: probe.project_root_name.clone(),
        created_at: now_iso8601(),
    };

    let mut registry = load_registry()?;
    registry.templates.push(record.clone());
    save_registry(&registry)?;

    Ok(TemplateInfo {
        id: record.id,
        name: record.name,
        description: record.description,
        source: record.source,
        path: record.path,
        project_root_name: record.project_root_name,
        created_at: record.created_at,
        packs: probe.packs,
    })
}

/// 删除一个模板。
///
/// 与删除项目同一取舍：**先删目录、后删登记**。删目录失败时登记还在，
/// 用户能看到它并重试，不会出现「列表里没了但目录还占着空间」。
pub fn remove_template(id: &str) -> AppResult<()> {
    if id.starts_with(BUILTIN_PREFIX) {
        return Err(AppError::invalid("内置模板随软件分发，不能删除"));
    }

    let mut registry = load_registry()?;
    let record = registry
        .templates
        .iter()
        .find(|item| item.id == id)
        .cloned()
        .ok_or_else(|| AppError::not_found("模板不存在"))?;

    let dir = PathBuf::from(&record.path);
    // 目录已不存在时仍允许删登记：用户就是在收拾「记录还在、目录没了」的残局
    if dir.exists() {
        fs::remove_dir_all(&dir)?;
    }

    registry.templates.retain(|item| item.id != id);
    save_registry(&registry)?;
    Ok(())
}

/* ============================================================
   定位
   ============================================================ */

/// 定位模板实体，返回 `(外层目录, 项目根目录名)`。
pub fn resolve_template(
    id: &str,
    builtin_root: Option<&Path>,
) -> AppResult<(PathBuf, String)> {
    if id.trim().is_empty() {
        return Err(AppError::invalid("请先选择模板"));
    }

    if let Some(short) = id.strip_prefix(BUILTIN_PREFIX) {
        let root = builtin_root.ok_or_else(|| {
            AppError::invalid("内置模板路径缺失，请检查软件安装是否完整")
        })?;
        let dir = root.join(short);
        let (_, name) = builtin_meta(short);
        if name.is_empty() {
            return Err(AppError::not_found(format!("内置模板不存在：{}", id)));
        }
        if !dir.is_dir() {
            return Err(AppError::not_found(format!(
                "内置模板目录缺失：{}",
                dir.display()
            )));
        }
        let project_root_name = detect_project_root(&dir)?;
        return Ok((dir, project_root_name));
    }

    let registry = load_registry()?;
    let record = registry
        .templates
        .iter()
        .find(|item| item.id == id)
        .ok_or_else(|| AppError::not_found("模板不存在，可能已被删除"))?;

    let dir = PathBuf::from(&record.path);
    if !dir.is_dir() {
        return Err(AppError::not_found(format!(
            "模板目录不存在，可能已被移动或删除：{}",
            dir.display()
        )));
    }
    // 现算而不是用记录里的值：模板目录可能被外部改过结构
    let project_root_name = detect_project_root(&dir)?;
    Ok((dir, project_root_name))
}

/* ============================================================
   占位符替换
   ============================================================ */

/// 一次替换任务：一组「旧文本 → 新文本」。
///
/// 建表时按键长降序，单遍扫描时先试长键。这样 `MCDEVS_NAMESPACESCRIPT`
/// 这类「一个占位符是另一个的前缀」的情况也不会被短键截胡。
///
/// 占位符分两种：
/// - **静态**：值在建表时确定（命名空间、项目名、作品名）。
/// - **动态**：每次命中都现算一个新值（UUID 类）。生成器必须是**纯函数且无状态依赖**，
///   因为同一份模板要在目录名、文件名、文本内容三轮里各扫一遍，如果每次都换一个值，
///   「文件名里的 UUID」和「文件内容里引用它的 UUID」就会对不上。
///   实现上用独立的 `Rng`，每轮从头播种，保证同一位置每轮得到同一个值。
enum Slot {
    Static(String),
    /// 每次命中生成一个新值；`kind` 决定生成什么形态
    Dynamic(UuidKind),
}

/// UUID 占位符的产出形态。
///
/// 三种形态对应不同用途，**不能混用**：
/// - `Hex32` 与 `Unsigned` 是同一个 128 位值的两种表示（16 进制串 / 无符号十进制），
///   供模板自定义字段使用；
/// - `Hyphenated` 是 8-4-4-4-12 标准形式，给 `manifest.json` 的 uuid 用。
///   官方文档只写「uuid」，未规定必须带连字符，但官方示例一律是带连字符的形式，
///   而 manifest 写错会让包直接加载不了——这里不拿未查证的形态去赌。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UuidKind {
    /// 32 位十六进制，无连字符
    Hex32,
    /// 同一 128 位值的无符号十进制
    Unsigned,
    /// 8-4-4-4-12 带连字符
    Hyphenated,
}

impl UuidKind {
    /// 该占位符在文本里长什么样
    fn placeholder(self) -> &'static str {
        match self {
            UuidKind::Hex32 => PH_UUID_32,
            UuidKind::Unsigned => PH_UUID_32_UNS,
            UuidKind::Hyphenated => PH_UUID_HYPHEN,
        }
    }
}

/// 由 128 位值按形态渲染成字符串。
fn render_uuid(kind: UuidKind, value: u128) -> String {
    match kind {
        UuidKind::Hex32 => format!("{:032x}", value),
        UuidKind::Unsigned => format!("{}", value),
        UuidKind::Hyphenated => {
            let digits = format!("{:032x}", value);
            format!(
                "{}-{}-{}-{}-{}",
                &digits[0..8],
                &digits[8..12],
                &digits[12..16],
                &digits[16..20],
                &digits[20..32]
            )
        }
    }
}

/// 生成本次实例化用的随机种子。
///
/// 不引第三方 crate：用系统时间纳秒 + 进程内一个自增计数。
/// 自增计数是必要的——同一纳秒内连续实例化两个项目，只靠时间会拿到同一个种子，
/// 于是两个项目的 uuid 相同，正是「同一模板建两个项目互相顶掉」那个问题。
fn uuid_seed() -> u128 {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed) as u128;

    // 高 64 位放时间、低 64 位放计数，两者都参与，避免任一维度退化
    (nanos << 64) ^ counter.wrapping_mul(0x9e3779b97f4a7c15).wrapping_add(nanos)
}

struct Replacer {
    pairs: Vec<(String, Slot)>,
    /// 动态占位符的确定性随机源
    rng: Rng,
    /// 16 进制 / 无符号十进制共用的值池（按出现序号索引）
    hex_pool: Vec<u128>,
    /// 8-4-4-4-12 形式单独一个池（manifest 的 header 与 modules 各要独立 UUID）
    hyphen_pool: Vec<u128>,
    /// 各占位符已消耗到的序号
    uuid_cursor: std::collections::HashMap<&'static str, usize>,
}

/// 确定性伪随机（xorshift128+ 的简化版）。
///
/// 不引第三方 crate（本项目零外部依赖）。序列**全程不重置**：
/// 每次命中共用一个连续序列，于是每个占位符出现处都拿到不同的 UUID。
/// 这正是「每出现一次生成一个新 UUID」的语义，也让 manifest 里
/// `header.uuid` 与 `modules[].uuid` 写同一个占位符时自动互不相同。
struct Rng {
    state: u128,
}

impl Rng {
    fn new(seed: u128) -> Self {
        // 种子为 0 会让 xorshift 永远停在 0，兜一个非零值
        Self {
            state: if seed == 0 { 0x9e3779b97f4a7c15 } else { seed },
        }
    }

    fn next_u128(&mut self) -> u128 {
        let mut x = self.state;
        x ^= x << 23;
        x ^= x >> 17;
        x ^= x << 26;
        self.state = x;
        x
    }
}

impl Replacer {
    fn new(pairs: Vec<(String, String)>, seed: u128) -> Self {
        Self::with_uuid_placeholders(pairs, seed, true)
    }

    /// `include_uuid` 为 false 时不含 UUID 占位符。
    ///
    /// 反向生成模板（从项目推到模板）必须关掉：它做的是「项目值 → 占位符」，
    /// 若同时挂了「占位符 → 随机值」的规则，会把项目里恰好等于占位符字面量的
    /// 文本替换成一个随机 UUID，属于凭空捏造数据。
    fn with_uuid_placeholders(pairs: Vec<(String, String)>, seed: u128, include_uuid: bool) -> Self {
        let mut pairs: Vec<(String, Slot)> = pairs
            .into_iter()
            .filter(|(from, to)| !from.is_empty() && from != to)
            .map(|(from, to)| (from, Slot::Static(to)))
            .collect();
        // UUID 类占位符不在静态表里出现，统一在末尾补上
        if include_uuid {
            for kind in [UuidKind::Hyphenated, UuidKind::Hex32, UuidKind::Unsigned] {
                let key = kind.placeholder().to_string();
                if !pairs.iter().any(|(existing, _)| existing == &key) {
                    pairs.push((key, Slot::Dynamic(kind)));
                }
            }
        }
        pairs.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
        Self {
            pairs,
            rng: Rng::new(seed),
            hex_pool: Vec::new(),
            hyphen_pool: Vec::new(),
            uuid_cursor: std::collections::HashMap::new(),
        }
    }

    /// 取某个动态占位符本次出现该用的值。
    ///
    /// `Hex32` 与 `Unsigned` **共享同一个值池**，各自独立计数但索引同一池：
    /// 模板里第 N 个 `_32` 与第 N 个 `_UNS` 都取 `pool[N-1]`，于是自然同值
    /// （用户定义：`_UNS` 是「同值的无符号十进制」）。两者计数互不干扰，
    /// 所以模板里只出现其中一种时也不会串位。
    ///
    /// `Hyphenated` 用**另一个池**：manifest 的 header 与 modules 各自都要一个独立
    /// UUID，不该和模板自定义字段用的值共用序号——共用会让「header 的 uuid」
    /// 与「自定义字段的第 1 个 uuid」撞成同一个值。
    fn next_uuid(&mut self, kind: UuidKind) -> u128 {
        let cursor_key: &'static str = match kind {
            UuidKind::Hyphenated => "hyphen",
            UuidKind::Hex32 => "hex",
            UuidKind::Unsigned => "uns",
        };
        let index = *self.uuid_cursor.get(cursor_key).unwrap_or(&0);
        self.uuid_cursor.insert(cursor_key, index + 1);

        // 16 进制与无符号十进制索引同一个池 → 第 N 个必然同值；
        // 连字符形式用另一个池 → 与自定义字段的值不撞车。
        let use_hyphen_pool = matches!(kind, UuidKind::Hyphenated);
        let value = {
            let pool = if use_hyphen_pool {
                &mut self.hyphen_pool
            } else {
                &mut self.hex_pool
            };
            while pool.len() <= index {
                pool.push(self.rng.next_u128());
            }
            pool[index]
        };
        value
    }

    /// 单遍替换。替换结果**不会**被再次扫描；动态占位符每次命中都取新值。
    fn apply(&mut self, text: &str) -> String {
        if self.pairs.is_empty() {
            return text.to_string();
        }

        let mut out = String::with_capacity(text.len());
        let mut rest = text;

        'outer: while !rest.is_empty() {
            for index in 0..self.pairs.len() {
                let (from, slot) = &self.pairs[index];
                if let Some(tail) = rest.strip_prefix(from.as_str()) {
                    match slot {
                        Slot::Static(value) => out.push_str(value),
                        Slot::Dynamic(kind) => {
                            // 借用冲突：先取出 kind 的拷贝，再可变借 self
                            let kind = *kind;
                            let value = self.next_uuid(kind);
                            out.push_str(&render_uuid(kind, value));
                        }
                    }
                    rest = tail;
                    continue 'outer;
                }
            }
            // 没有命中：搬一个字符（按字符边界，避免切开多字节编码）
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
        }

        out
    }
}

fn text_file_matches(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .map(|ext| TEXT_EXTENSIONS.contains(&ext.as_str()))
        .unwrap_or(false)
}

/* ============================================================
   目录操作
   ============================================================ */

/// 递归复制目录树。符号链接不跟随（模板来自不可信 zip，主进程侧已拒绝
/// 符号链接条目，这里再兜一次：链接目标可能在模板之外）。
fn copy_tree(src: &Path, dst: &Path) -> AppResult<()> {
    config::ensure_dir(dst)?;
    for entry in fs::read_dir(src)?.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let meta = entry.metadata()?;
        if meta.is_dir() {
            copy_tree(&from, &to)?;
        } else if meta.is_file() {
            fs::copy(&from, &to)?;
        }
        // 其它类型（符号链接等）直接跳过：不是合法的 Addon 内容
    }
    Ok(())
}

/// 收集目录下全部相对路径（文件和目录），按**深度降序**排列。
///
/// 目录改名必须自底向上：先改深层，父目录改名后子目录的旧路径才仍然有效。
/// 反过来做会让后续每一步都在拼一个已经失效的路径。
fn collect_paths_deepest_first(root: &Path) -> AppResult<Vec<PathBuf>> {
    fn walk(dir: &Path, root: &Path, out: &mut Vec<PathBuf>) -> AppResult<()> {
        for entry in fs::read_dir(dir)?.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, root, out)?;
            }
            out.push(path.strip_prefix(root).unwrap_or(&path).to_path_buf());
        }
        Ok(())
    }

    let mut list = Vec::new();
    walk(root, root, &mut list)?;
    // 深度降序；同深度按名字降序，保证顺序确定
    list.sort_by(|a, b| {
        let depth = |p: &PathBuf| p.components().count();
        depth(b).cmp(&depth(a)).then_with(|| b.cmp(a))
    });
    Ok(list)
}

/// 按 `Replacer` 重命名目录与文件。
///
/// 两条约束同时满足：
///
/// 1. **自底向上**：先改深层、再改父级。反过来做的话，父目录一改名，
///    后续每一步都在拼一个已经失效的路径。
/// 2. **同层两阶段**：同一父目录下若 A→B 而 B 自己也要改成 C，
///    直接 `rename(A, B)` 会撞上还没搬走的 B。所以同一深度内先把所有条目
///    搬到临时名，再统一落到最终名。
///
/// 为什么要「按深度分组」而不是全局两阶段：全局两阶段时，第二阶段给子项
/// 定的最终路径基于**旧**父目录名，而父目录在第一阶段已被搬成临时名，
/// 那条路径已经不存在了（实测就是 `Io: 文件或目录不存在`）。
/// 分组之后，同一深度内的父目录都还没动过，最终路径始终有效。
fn rename_paths(root: &Path, replacer: &mut Replacer) -> AppResult<()> {

    let entries = collect_paths_deepest_first(root)?;

    // 先按深度分组，保持「深 → 浅」的组间顺序
    let depth_of = |p: &PathBuf| p.components().count();
    let mut groups: Vec<(usize, Vec<PathBuf>)> = Vec::new();
    for relative in entries {
        let depth = depth_of(&relative);
        match groups.last_mut() {
            Some((last, list)) if *last == depth => list.push(relative),
            _ => groups.push((depth, vec![relative])),
        }
    }

    for (_, group) in groups {
        rename_group(root, &group, replacer)?;
    }
    Ok(())
}

/// 同一深度的一批条目：先全部搬到临时名，再统一落到最终名。
fn rename_group(root: &Path, group: &[PathBuf], replacer: &mut Replacer) -> AppResult<()> {
    let mut staged: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::new(); // (旧, 临时, 最终)

    for relative in group {
        let Some(name) = relative.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let renamed = replacer.apply(name);
        if renamed == name {
            continue;
        }
        // 替换后的名字不能含路径分隔符：那已经不是「改名」了
        if renamed.contains('/') || renamed.contains('\\') {
            return Err(AppError::invalid(format!(
                "占位符替换后的名字含有路径分隔符：{}",
                renamed
            )));
        }
        let old_path = root.join(relative);
        if !old_path.exists() {
            // 同层内不应出现：说明父级顺序错了，属于实现缺陷，不静默跳过
            return Err(AppError::internal(format!(
                "改名时路径已失效：{}",
                old_path.display()
            )));
        }
        let parent = old_path.parent().unwrap_or(root).to_path_buf();
        let staged_name = format!(".mcdev-rename-{}-{}", staged.len(), renamed);
        staged.push((
            old_path,
            parent.join(staged_name),
            parent.join(&renamed),
        ));
    }

    if staged.is_empty() {
        return Ok(());
    }

    // 落最终名之前先查冲突：同一父目录下两个条目落到同名就是模板设计错误
    let mut finals: Vec<PathBuf> = staged.iter().map(|(_, _, to)| to.clone()).collect();
    finals.sort();
    for pair in finals.windows(2) {
        if pair[0] == pair[1] {
            return Err(AppError::invalid(format!(
                "占位符替换后出现同名条目，模板结构有歧义：{}",
                pair[0].display()
            )));
        }
    }

    for (from, temp, _) in &staged {
        fs::rename(from, temp)?;
    }
    for (_, temp, to) in &staged {
        fs::rename(temp, to)?;
    }
    Ok(())
}

/// 按 `Replacer` 改写文本文件内容（后缀白名单内的才处理）。
///
/// 在改名之后调用：改名换了路径，这里按**新路径**重新遍历，
/// 否则会拿着一批已失效的旧路径去读文件。
fn rewrite_file_contents(root: &Path, replacer: &mut Replacer) -> AppResult<()> {

    fn walk(dir: &Path, replacer: &mut Replacer) -> AppResult<()> {
        for entry in fs::read_dir(dir)?.flatten() {
            let path = entry.path();
            let meta = entry.metadata()?;
            if meta.is_dir() {
                walk(&path, replacer)?;
                continue;
            }
            if !text_file_matches(&path) {
                continue;
            }
            let Ok(text) = fs::read_to_string(&path) else {
                // 后缀像文本但内容不是合法 UTF-8：保持原样，不猜编码
                continue;
            };
            let replaced = replacer.apply(&text);
            if replaced != text {
                fs::write(&path, replaced)?;
            }
        }
        Ok(())
    }

    walk(root, replacer)
}

/* ============================================================
   实例化
   ============================================================ */

/// 给某一步的错误补上步骤名。
///
/// 实例化有六步，任一步的文件系统错误原本都只是「文件或目录不存在」，
/// 用户与排查者都无从知道是哪一步。补上步骤名之后，报错直接指明断点。
fn step_err(step: &str, error: AppError) -> AppError {
    AppError::new(
        error.kind,
        format!("{}失败：{}", step, error.message),
    )
}

/// 从模板实例化出一个项目目录。
///
/// `target` 必须不存在；任何一步失败都会把已建的 `target` 删掉。
///
/// 步骤与契约 4.6 一致：复制 → 改名 → 改写内容 → 重生成 uuid →
/// `discover_packs` 校验。最后那步校验是这个函数的价值所在：
/// 一个结构有问题的模板必须在**建项目**时就失败，而不是等用户启动测试
/// 才发现缺资源包。
pub fn instantiate_template(
    template_dir: &Path,
    project_root_name: &str,
    target: &Path,
    display_name: &str,
    folder_name: &str,
    namespace: &str,
) -> AppResult<()> {
    let source = template_dir.join(project_root_name);
    if !source.is_dir() {
        return Err(AppError::not_found(format!(
            "模板内缺少项目根目录：{}",
            source.display()
        )));
    }
    if target.exists() {
        return Err(AppError::conflict(format!(
            "目标目录已存在：{}",
            target.display()
        )));
    }

    // 动态占位符（UUID 类）的种子按次独立：同一模板建两个项目要得到不同 uuid，
    // 但同一次实例化的三轮扫描必须一致，所以种子在这里定一次、每轮由 reset 复位。
    // 用时间纳秒 + 地址熵，不引外部 crate。
    let seed = uuid_seed();
    let mut replacer = Replacer::new(
        vec![
            (PH_NAMESPACE.to_string(), namespace.to_string()),
            (PH_PROJECTNAME.to_string(), folder_name.to_string()),
            (PH_DISPLAYNAME.to_string(), display_name.to_string()),
        ],
        seed,
    );

    // 先建父目录：复制成功后才有东西可回滚
    if let Some(parent) = target.parent() {
        config::ensure_dir(parent)?;
    }

    let result = (|| -> AppResult<()> {
        copy_tree(&source, target).map_err(|e| step_err("复制模板内容", e))?;
        rename_paths(target, &mut replacer).map_err(|e| step_err("替换目录与文件名", e))?;
        rewrite_file_contents(target, &mut replacer).map_err(|e| step_err("替换文件内容", e))?;
        project::discover_packs(target).map_err(|e| step_err("校验生成的项目结构", e))?;
        Ok(())
    })();

    if let Err(error) = result {
        // 半成品必须删掉：留着会让用户重试时直接撞「目标目录已存在」，
        // 而那个目录里是上一个失败留下的残骸，看起来像软件坏了
        let _ = fs::remove_dir_all(target);
        return Err(error);
    }

    Ok(())
}

/* ============================================================
   从项目生成模板
   ============================================================ */

/// 从已有项目生成一个模板。
///
/// 做的是实例化的**反向**：
/// - `namespace` → `MCDEVS_NAMESPACE`
/// - `folderName` → `MCDEVS_PROJECTNAME`
/// - `displayName` → `MCDEVS_DISPLAYNAME`
///
/// **已知边界**：这是字面量替换。项目里若恰好有与命名空间/作品名同名的
/// 无关文本（例如注释里写了「crab 是一种动物」），它也会被换成占位符。
/// 这是「从项目生成模板」的固有代价，不做语义判断——语义判断在这里不可靠。
pub fn create_from_project(project_id: &str, template_id: &str, name: &str) -> AppResult<TemplateInfo> {
    validate_template_name(name)?;
    if template_id.trim().is_empty() {
        return Err(AppError::invalid("模板 id 不能为空"));
    }
    if template_id.starts_with(BUILTIN_PREFIX) {
        return Err(AppError::invalid(
            "模板 id 不能使用内置前缀，该前缀保留给随软件分发的模板",
        ));
    }

    let registry = project::load_registry()?;
    let record = registry
        .projects
        .iter()
        .find(|item| item.id == project_id)
        .cloned()
        .ok_or_else(|| AppError::not_found("项目不存在"))?;

    let project_dir = PathBuf::from(&record.path);
    if !project_dir.is_dir() {
        return Err(AppError::not_found(format!(
            "项目目录不存在：{}",
            project_dir.display()
        )));
    }
    // 结构不完整的项目不能当模板：生成出来的模板必然建不出合法项目
    project::discover_packs(&project_dir)?;

    let target = config::templates_dir()?.join(template_id);
    if target.exists() {
        return Err(AppError::conflict(format!(
            "模板目录已存在：{}",
            target.display()
        )));
    }
    if let Some(parent) = target.parent() {
        config::ensure_dir(parent)?;
    }

    // 反向替换：`from` 是**项目里的真实值**，`to` 才是占位符。
    // 方向很容易写反——Replacer 的语义是「命中 from、写出 to」，正向时
    // from 是占位符、to 是用户填的值，反向必须整个对调。
    //
    // 命名空间这条尤其关键：项目里的目录名是 `<ns>Script`，靠
    // `crab` → `MCDEVS_NAMESPACE` 的前缀命中拼回 `MCDEVS_NAMESPACEScript`，
    // 而不是去匹配一个不存在的字面 `crabScript`。
    let mut pairs = vec![(record.folder_name.clone(), PH_PROJECTNAME.to_string())];
    if !record.namespace.is_empty() {
        pairs.push((record.namespace.clone(), PH_NAMESPACE.to_string()));
    }
    if !record.display_name.is_empty() {
        pairs.push((record.display_name.clone(), PH_DISPLAYNAME.to_string()));
    }
    let mut replacer = Replacer::with_uuid_placeholders(pairs, uuid_seed(), false);

    let project_root_dir = target.join(PH_PROJECTNAME);
    let result = (|| -> AppResult<()> {
        copy_tree(&project_dir, &project_root_dir)?;
        rename_paths(&project_root_dir, &mut replacer)?;
        rewrite_file_contents(&project_root_dir, &mut replacer)?;
        // 反向替换里**不做** UUID 占位符化：那需要识别「哪个 32 位 hex 是 uuid」，
        // 而项目里任意 32 位 hex 字符串都可能是别的东西（哈希、颜色、自定义 ID）。
        // 猜错的代价是把用户的无关数据改坏，比「生成出来的模板带着具体 uuid」严重得多。
        // 用户要得到可反复实例化的模板，应在自己的模板里显式写 UUID 占位符。
        Ok(())
    })();

    if let Err(error) = result {
        let _ = fs::remove_dir_all(&target);
        return Err(error);
    }

    // 生成完立即自检：反向替换有可能把结构改坏（例如命名空间是某个目录名的
    // 前缀），这种模板必须当场失败，而不是等用户拿它建项目时才发现
    let probe = match probe_template_dir(&target) {
        Ok(probe) => probe,
        Err(error) => {
            let _ = fs::remove_dir_all(&target);
            return Err(AppError::invalid(format!(
                "生成模板失败，反向替换后结构不再合法：{}",
                error.message
            )));
        }
    };

    let template_record = TemplateRecord {
        id: template_id.to_string(),
        name: name.trim().to_string(),
        description: String::new(),
        source: "project".to_string(),
        path: target.to_string_lossy().to_string(),
        project_root_name: probe.project_root_name.clone(),
        created_at: now_iso8601(),
    };

    let mut registry = load_registry()?;
    registry.templates.push(template_record.clone());
    save_registry(&registry)?;

    Ok(TemplateInfo {
        id: template_record.id,
        name: template_record.name,
        description: template_record.description,
        source: template_record.source,
        path: template_record.path,
        project_root_name: template_record.project_root_name,
        created_at: template_record.created_at,
        packs: probe.packs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mcdev_template_{}", tag));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn write_manifest(dir: &Path, uuid: &str, module_type: &str, name: &str) {
        let _ = fs::create_dir_all(dir);
        let manifest = serde_json::json!({
            "format_version": 1,
            "header": { "name": name, "uuid": uuid, "version": [1, 0, 0] },
            "modules": [ { "type": module_type, "uuid": format!("{}-m", uuid), "version": [1, 0, 0] } ]
        });
        fs::write(
            dir.join("manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
    }

    /// 造一个最小的合法模板实体（外层目录 + 唯一项目根目录）
    fn build_template_fixture(root: &Path, tag: &str) -> PathBuf {
        let outer = root.join(tag);
        let project = outer.join(PH_PROJECTNAME);
        write_pack_pair(&project);
        outer
    }

    fn write_pack_pair(project: &Path) {
        // 夹具的 uuid 用占位符：契约里 uuid 由模板自己声明占位符产生，
        // 实例化不再自动重生成（见 2.4）。写固定值的夹具反映不了真实模板。
        write_manifest(&project.join("bp"), PH_UUID_HYPHEN, "data", PH_DISPLAYNAME);
        write_manifest(
            &project.join("rp"),
            PH_UUID_HYPHEN,
            "resources",
            "MCDEVS_DISPLAYNAME 资源包",
        );
        let script = project.join("bp").join(format!("{}Script", PH_NAMESPACE));
        config::ensure_dir(&script).unwrap();
        fs::write(script.join("__init__.py"), "").unwrap();
        fs::write(
            script.join(format!("{}ServerSystem.py", PH_NAMESPACE)),
            "class MCDEVS_NAMESPACEServerSystem(object):\n    pass\n",
        )
        .unwrap();
        fs::write(
            script.join("modMain.py"),
            "RegisterSystem(\"MCDEVS_NAMESPACE\", \"MCDEVS_NAMESPACEServerSystem\", \
             \"MCDEVS_NAMESPACEScript.MCDEVS_NAMESPACEServerSystem.MCDEVS_NAMESPACEServerSystem\")\n",
        )
        .unwrap();
    }

    /* ---------- 包校验五种失败分支 ---------- */

    #[test]
    fn detect_root_rejects_stray_file() {
        let root = temp_root("stray");
        fs::write(root.join("README.txt"), "x").unwrap();

        let err = detect_project_root(&root).unwrap_err();
        assert!(err.message.contains("不能直接放文件"), "实际：{}", err.message);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn detect_root_rejects_empty() {
        let root = temp_root("empty");
        let err = detect_project_root(&root).unwrap_err();
        assert!(err.message.contains("空"), "实际：{}", err.message);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn detect_root_rejects_two_roots() {
        let root = temp_root("two");
        let _ = fs::create_dir_all(root.join("A"));
        let _ = fs::create_dir_all(root.join("B"));

        let err = detect_project_root(&root).unwrap_err();
        assert!(err.message.contains("只能有一个"), "实际：{}", err.message);

        let _ = fs::remove_dir_all(&root);
    }

    /// __MACOSX 与点/下划线开头的项被忽略，不参与计数
    #[test]
    fn detect_root_ignores_system_noise() {
        let root = temp_root("noise");
        let _ = fs::create_dir_all(root.join("__MACOSX"));
        let _ = fs::create_dir_all(root.join(".git"));
        let _ = fs::create_dir_all(root.join("_rels"));
        fs::write(root.join(".DS_Store"), "x").unwrap();
        let _ = fs::create_dir_all(root.join(PH_PROJECTNAME));

        assert_eq!(detect_project_root(&root).unwrap(), PH_PROJECTNAME);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn probe_requires_both_packs() {
        let root = temp_root("only_bp");
        let outer = root.join("tpl");
        write_manifest(&outer.join(PH_PROJECTNAME).join("bp"), "b", "data", "x");

        let err = probe_template_dir(&outer).unwrap_err();
        assert!(err.message.contains("没有找到资源包"), "实际：{}", err.message);

        let _ = fs::remove_dir_all(&root);
    }

    /* ---------- 占位符 ---------- */

    /// 单遍替换：替换结果不会被二次扫描
    #[test]
    fn replacer_does_not_rescan_output() {
        let mut replacer = Replacer::with_uuid_placeholders(
            vec![
                (PH_NAMESPACE.to_string(), PH_PROJECTNAME.to_string()),
                (PH_PROJECTNAME.to_string(), "done".to_string()),
            ],
            1,
            false,
        );

        // 长键优先：MCDEVS_PROJECTNAME 比 MCDEVS_NAMESPACE 长，先命中它
        assert_eq!(replacer.apply(PH_PROJECTNAME), "done");
        // 短键替换出的结果（MCDEVS_PROJECTNAME）不得再被替换成 done
        assert_eq!(replacer.apply(PH_NAMESPACE), PH_PROJECTNAME);
    }

    /* ---------- UUID 占位符 ---------- */

    /// 三个 UUID 占位符的产出形态必须与契约一致
    #[test]
    fn uuid_placeholders_render_expected_shapes() {
        let mut replacer = Replacer::new(vec![], 0x1234_5678_9abc_def0);

        let hex = replacer.apply(PH_UUID_32);
        assert_eq!(hex.len(), 32, "MCDEVS_UUID_32 应是 32 个字符：{}", hex);
        assert!(
            hex.chars().all(|c| c.is_ascii_hexdigit()),
            "MCDEVS_UUID_32 只能是十六进制字符：{}",
            hex
        );

        let hyphen = replacer.apply(PH_UUID_HYPHEN);
        let parts: Vec<&str> = hyphen.split('-').collect();
        assert_eq!(
            parts.iter().map(|p| p.len()).collect::<Vec<_>>(),
            vec![8, 4, 4, 4, 12],
            "MCDEVS_UUID_36 必须是 8-4-4-4-12：{}",
            hyphen
        );
        assert!(
            hyphen.chars().filter(|c| *c != '-').all(|c| c.is_ascii_hexdigit()),
            "连字符之外必须都是十六进制：{}",
            hyphen
        );

        let unsigned = replacer.apply(PH_UUID_32_UNS);
        assert!(
            !unsigned.is_empty() && unsigned.chars().all(|c| c.is_ascii_digit()),
            "MCDEVS_UUID_32_UNS 必须是无符号十进制：{}",
            unsigned
        );
        assert!(
            !unsigned.starts_with('-'),
            "无符号十进制不得带负号：{}",
            unsigned
        );
    }

    /// 每出现一次生成一个新 UUID：同一文本里两处占位符必须不同
    #[test]
    fn uuid_placeholders_are_distinct_per_occurrence() {
        let mut replacer = Replacer::new(vec![], 42);

        let text = format!("{} {} {}", PH_UUID_HYPHEN, PH_UUID_HYPHEN, PH_UUID_32);
        let out = replacer.apply(&text);
        let values: Vec<&str> = out.split(' ').collect();
        assert_eq!(values.len(), 3);
        assert_ne!(
            values[0], values[1],
            "同一份 manifest 里 header 与 modules 的 uuid 必须不同"
        );
    }

    /// `MCDEVS_UUID_32` 与 `MCDEVS_UUID_32_UNS` 按出现序号配对：同序号必须同值。
    ///
    /// 这是用户明确定义的语义——`_UNS` 是「同值的无符号十进制」。
    /// 若各自独立随机，模板里「同一标识一处写 16 进制、一处写十进制」就断了。
    #[test]
    fn uuid_hex_and_unsigned_share_value_by_index() {
        let mut replacer = Replacer::new(vec![], 2024);

        // 第 1 对、第 2 对：同一序号位必须同值
        let first_hex = replacer.apply(PH_UUID_32);
        let first_uns = replacer.apply(PH_UUID_32_UNS);
        let second_hex = replacer.apply(PH_UUID_32);
        let second_uns = replacer.apply(PH_UUID_32_UNS);

        assert_eq!(
            first_uns,
            u128::from_str_radix(&first_hex, 16).unwrap().to_string(),
            "第 1 个 _UNS 必须等于第 1 个 _32 的无符号十进制"
        );
        assert_eq!(
            second_uns,
            u128::from_str_radix(&second_hex, 16).unwrap().to_string(),
            "第 2 个 _UNS 必须等于第 2 个 _32 的无符号十进制"
        );
        assert_ne!(first_hex, second_hex, "不同序号位必须是不同的值");
    }

    /// 反方向生成模板时**不得**注入 UUID 占位符（否则会凭空捏造数据）
    #[test]
    fn reverse_replacer_has_no_uuid_placeholders() {
        let mut replacer = Replacer::with_uuid_placeholders(vec![], 7, false);
        // 占位符原样保留，未被替换成随机值
        assert_eq!(replacer.apply(PH_UUID_HYPHEN), PH_UUID_HYPHEN);
        assert_eq!(replacer.apply(PH_UUID_32), PH_UUID_32);
        assert_eq!(replacer.apply(PH_UUID_32_UNS), PH_UUID_32_UNS);
    }

    /// 一个占位符是另一个的前缀时，长键必须先命中
    #[test]
    fn replacer_prefers_longer_key() {
        let mut replacer = Replacer::with_uuid_placeholders(
            vec![
                ("AB".to_string(), "short".to_string()),
                ("ABC".to_string(), "long".to_string()),
            ],
            1,
            false,
        );
        assert_eq!(replacer.apply("ABC"), "long");
        assert_eq!(replacer.apply("AB"), "short");
    }

    /* ---------- 实例化 ---------- */

    /// 实例化后：占位符零残留、文件名也替换、uuid 重生成
    #[test]
    fn instantiate_replaces_names_files_and_uuids() {
        let root = temp_root("instantiate");
        let outer = build_template_fixture(&root, "tpl");
        let target = root.join("Crab");

        instantiate_template(&outer, PH_PROJECTNAME, &target, "螃蟹模组", "Crab", "crab").unwrap();

        // 脚本目录与文件名都替换了
        let script = target.join("bp").join("crabScript");
        assert!(script.is_dir(), "脚本目录应为 crabScript");
        assert!(
            script.join("crabServerSystem.py").is_file(),
            "脚本文件名也应替换，否则 clsPath 指向不存在的文件"
        );

        // 内容零残留
        let mod_main = fs::read_to_string(script.join("modMain.py")).unwrap();
        assert!(!mod_main.contains("MCDEVS_"), "内容不得残留占位符：{}", mod_main);
        assert!(mod_main.contains("\"crabScript.crabServerSystem.crabServerSystem\""));

        // uuid 必须已被占位符替换成合法形式，且未残留占位符
        let manifest: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(target.join("bp").join("manifest.json")).unwrap(),
        )
        .unwrap();
        let header_uuid = manifest["header"]["uuid"].as_str().unwrap();
        assert!(
            !header_uuid.contains("MCDEVS_"),
            "uuid 不得残留占位符：{}",
            header_uuid
        );
        assert_eq!(header_uuid.len(), 36, "应为 8-4-4-4-12：{}", header_uuid);
        let module_uuid = manifest["modules"][0]["uuid"].as_str().unwrap();
        assert!(
            !module_uuid.contains("MCDEVS_"),
            "模块 uuid 不得残留占位符：{}",
            module_uuid
        );
        // 同一份 manifest 里两个 uuid 用了同一个占位符，必须各自不同
        assert_ne!(
            header_uuid, module_uuid,
            "header 与 modules 的 uuid 不能相同，否则包自身冲突"
        );

        // 结构校验通过
        assert_eq!(project::discover_packs(&target).unwrap().len(), 2);

        let _ = fs::remove_dir_all(&root);
    }

    /// 同一模板实例化两次，uuid 必须不同
    #[test]
    fn instantiate_twice_yields_distinct_uuids() {
        let root = temp_root("twice");
        let outer = build_template_fixture(&root, "tpl");

        let first = root.join("A");
        let second = root.join("B");
        instantiate_template(&outer, PH_PROJECTNAME, &first, "甲", "A", "na").unwrap();
        instantiate_template(&outer, PH_PROJECTNAME, &second, "乙", "B", "nb").unwrap();

        let uuid_of = |dir: &Path| -> String {
            let text = fs::read_to_string(dir.join("bp").join("manifest.json")).unwrap();
            let value: serde_json::Value = serde_json::from_str(&text).unwrap();
            value["header"]["uuid"].as_str().unwrap().to_string()
        };

        assert_ne!(uuid_of(&first), uuid_of(&second));

        let _ = fs::remove_dir_all(&root);
    }

    /// 实例化失败必须回滚，不留半成品
    #[test]
    fn instantiate_rolls_back_on_broken_template() {
        let root = temp_root("rollback");
        let outer = root.join("tpl");
        let project = outer.join(PH_PROJECTNAME);
        // 只有行为包，缺资源包
        write_manifest(&project.join("bp"), "b", "data", "x");

        let target = root.join("Broken");
        let err = instantiate_template(&outer, PH_PROJECTNAME, &target, "坏", "Broken", "brk")
            .unwrap_err();
        assert!(err.message.contains("没有找到资源包"), "实际：{}", err.message);
        assert!(!target.exists(), "失败后不得留下半成品目录");

        let _ = fs::remove_dir_all(&root);
    }

    /// 目标目录已存在时直接冲突，不覆盖
    #[test]
    fn instantiate_refuses_existing_target() {
        let root = temp_root("existing");
        let outer = build_template_fixture(&root, "tpl");
        let target = root.join("Taken");
        let _ = fs::create_dir_all(&target);

        let err = instantiate_template(&outer, PH_PROJECTNAME, &target, "甲", "Taken", "tk")
            .unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::Conflict);

        let _ = fs::remove_dir_all(&root);
    }

    /// 二进制文件逐字节原样复制，不当文本改写
    #[test]
    fn instantiate_keeps_binary_files_intact() {
        let root = temp_root("binary");
        let outer = root.join("tpl");
        let project = outer.join(PH_PROJECTNAME);
        write_pack_pair(&project);
        let asset = project.join("rp").join("textures").join("logo.png");
        let _ = fs::create_dir_all(asset.parent().unwrap());
        let payload = [0x4d, 0x43, 0x44, 0x45, 0x56, 0x53, 0x5f, 0x00, 0xff, 0xfe];
        fs::write(&asset, payload).unwrap();

        let target = root.join("Bin");
        instantiate_template(&outer, PH_PROJECTNAME, &target, "甲", "Bin", "bin").unwrap();

        let copied = fs::read(target.join("rp").join("textures").join("logo.png")).unwrap();
        assert_eq!(copied, payload.to_vec(), "二进制文件必须逐字节一致");

        let _ = fs::remove_dir_all(&root);
    }

    /* ---------- 内置模板 ---------- */

    /// 仓库里的三个内置模板必须都能识别为合法模板
    #[test]
    fn repository_builtin_templates_are_valid() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("templates");

        for id in ["blank", "item", "block"] {
            let dir = root.join(id);
            if !dir.is_dir() {
                // 分发时不带 templates/ 是允许的形态，跳过
                continue;
            }
            let probe = probe_template_dir(&dir)
                .unwrap_or_else(|e| panic!("内置模板 {} 不合法：{}", id, e.message));
            assert_eq!(probe.project_root_name, PH_PROJECTNAME);
            assert_eq!(probe.packs.len(), 2, "内置模板 {} 应含行为包与资源包", id);
        }
    }
}







