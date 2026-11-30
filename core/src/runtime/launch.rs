//! 启动测试：写 level.dat、装配模组、生成配置、拉起游戏进程。
//!
//! 关键事实（来自开源项目 MCStudioHelper 的实测实现）：
//!
//! 1. **世界参数写进 `level.dat`（NBT）**，不是只写 cppconfig。
//!    这是能否进入世界的关键差异。
//! 2. 存档级的包清单是 `world_behavior_packs.json` /
//!    `world_resource_packs.json`，写在存档根目录。
//!    **文件名没有 `netease_` 前缀**——那是游戏自己维护的另一套记录，
//!    不是加载清单。
//! 3. cppconfig 极简：只含 `world_info.level_id` / 空 `room_info` /
//!    `player_info` / `skin_info`。多写字段反而会崩。
//! 4. `skin_info.skin` 是**绝对路径**，不是 `steve` 这样的标识。
//! 5. 命令行**不传** `dc_tag1`，只传 `config=<path>`。
//! 6. 游戏 stdout 必须持续读取，否则管道写满会卡死。
/// 生成启动配置（`launch_config.cppconfig`）。
///
/// 采用 MCStudioHelper 已验证可用的**极简**结构：
///
/// ```jsonc
/// {
///   "world_info":  { "level_id": "<存档目录名>" },
///   "room_info":   {},                        // 空对象即可，不能省略
///   "player_info": { "urs": "", "user_id": 0, "user_name": "<名字>" },
///   "skin_info":   { "slim": false, "skin": "<游戏目录>/data/skin_packs/vanilla/steve.png" }
/// }
/// ```
///
/// * 世界参数由 `level.dat` 决定，这里只给 `level_id` 指路
/// * `room_info` 必须是空对象
/// * `skin` 是绝对路径
/// * 不写 `cheat_info` / `misc` / `render_engine`
pub fn build_cppconfig(
    req: &LaunchRequest,
    _packs: &InjectedPacks,
    _login_token: &str,
    _user_id: u64,
    _launcher_port: u16,
    _enable_room: bool,
) -> serde_json::Value {
    // skin 必须是绝对路径。调用方（session::start）已解析好 skin_path；
    // 万一为空，这里只能给 "steve" 这个标识符兜底——游戏可能显示默认皮肤，
    // 但不会崩。不要在这里拼路径，因为此处拿不到游戏目录。
    let skin_path = if req.skin_path.is_empty() {
        "steve".to_string()
    } else {
        req.skin_path.clone()
    };

    // alex 是 3 像素宽手臂的细模型，需要 slim=true 才会用细手臂
    let slim = req.skin.trim().eq_ignore_ascii_case("alex");

    json!({
        "world_info": {
            "level_id": req.level_id,
        },
        "room_info": {},
        "player_info": {
            "urs": "",
            "user_id": 0,
            "user_name": if req.player_name.is_empty() { "DevOps" } else { &req.player_name },
        },
        "skin_info": {
            "slim": slim,
            "skin": skin_path,
        },
    })
}
use crate::data::config;
use crate::error::{AppError, AppResult};
use crate::io::hash::md5;
use crate::domain::world;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};

/// 前端传入的启动参数
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchRequest {
    pub project_id: String,
    pub game_id: String,
    pub level_id: String,
    #[serde(default)]
    pub player_name: String,
    #[serde(default = "default_skin")]
    pub skin: String,
    /// 皮肤图片绝对路径。游戏要求这里是路径而不是标识符，
    /// 为空时回退成 "steve"（可能显示为默认皮肤，但不会崩）
    #[serde(default)]
    pub skin_path: String,
    #[serde(default)]
    pub render_engine: u8,
    /// 是否新建世界（false 表示使用已有存档）
    #[serde(default)]
    pub fresh_world: bool,
    #[serde(default)]
    pub world: WorldOptions,
    /// 追加加载的其它模组项目 id（PRD 6.2「加载模组」多选）。
    /// 空表示只加载当前项目。
    #[serde(default)]
    pub mod_project_ids: Vec<String>,
    /// 热重载按键码（PRD 6.4）。由 route 从全局配置取，前端不单独传。
    #[serde(default = "default_reload_key")]
    pub reload_key: u16,
    /// 重载后是否在游戏内提示（PRD 6.4）
    #[serde(default = "default_true")]
    pub reload_notify: bool,
}

fn default_reload_key() -> u16 {
    // F8，与 Config::default() 的 hot_reload_key 一致
    119
}

fn default_true() -> bool {
    true
}

fn default_skin() -> String {
    "steve".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorldOptions {
    pub name: String,
    pub seed: String,
    pub game_type: u8,
    pub difficulty: u8,
    pub permission_level: u8,
    pub cheat: bool,
    pub world_type: u8,
    pub start_with_map: bool,
    pub bonus_items: bool,
    pub keep_inventory: bool,
}

impl Default for WorldOptions {
    fn default() -> Self {
        Self {
            name: String::new(),
            seed: String::new(),
            game_type: 1,       // 创造
            difficulty: 2,      // 普通
            permission_level: 1,
            cheat: true,
            world_type: 1,      // 无限
            start_with_map: false,
            bonus_items: false,
            keep_inventory: false,
        }
    }
}

/// 生成随机世界种子。
///
/// 与 `project::new_uuid` 同样不引第三方 crate：用系统时间纳秒 + 进程内
/// 递增计数做熵源，混合后取 i64 正值。种子为 0 时游戏会当成固定种子，
/// 所以结果强制避开 0。
fn random_seed() -> i64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let tick = COUNTER.fetch_add(1, Ordering::SeqCst);

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);

    // splitmix64 一次混合，避免低位规律性
    let mut z = nanos ^ tick.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;

    let seed = (z as i64).abs();
    if seed == 0 {
        1
    } else {
        seed
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchResult {
    pub level_id: String,
    pub config_path: String,
    pub game_exe: String,
    pub log_port: u16,
    pub pid: u32,
    pub world_dir: String,
}

/// 从项目目录装配出需要注入的包列表（目录名）
/// 从项目目录装配出需要注入的包目录名白名单。
///
/// 依据是注册表里记录的 packs（按 uuid 反查目录名）。返回空表示该项目下
/// 所有含 manifest 的目录都注入。
pub fn collect_pack_dirs(
    project_path: &Path,
    packs: &[crate::domain::project::PackRef],
) -> Vec<String> {
    let mut dirs = Vec::new();
    for pack in packs {
        // 用 manifest 所在目录名作为注入名
        if let Some(name) = pack_dir_name(project_path, &pack.uuid) {
            if !dirs.contains(&name) {
                dirs.push(name);
            }
        }
    }
    dirs
}

/// 在项目目录里查找某个 uuid 对应的包目录名
fn pack_dir_name(root: &Path, uuid: &str) -> Option<String> {
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0;

    while let Some(dir) = stack.pop() {
        visited += 1;
        if visited > 4000 {
            break;
        }

        let manifest = dir.join("manifest.json");
        if manifest.is_file() {
            let Ok(text) = fs::read_to_string(&manifest) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
                continue;
            };
            let header_uuid = value
                .get("header")
                .and_then(|h| h.get("uuid"))
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if header_uuid.eq_ignore_ascii_case(uuid) {
                return dir
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string());
            }
            continue;
        }

        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if matches!(
                name.as_str(),
                "node_modules" | ".git" | "target" | "build" | "dist" | ".idea" | ".vscode"
            ) {
                continue;
            }
            stack.push(path);
        }
    }

    None
}

fn base64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// room_info.token = base64(md5(登录 token))
pub fn derive_room_token(login_token: &str) -> String {
    base64(&md5(login_token.as_bytes()))
}

/// room_id = user_id | 0x80000000
pub fn derive_room_id(user_id: u64) -> u64 {
    user_id | 0x8000_0000
}

/// 一个被成功注入的包。
///
/// 携带 uuid 与 version 是为了让「写世界包清单」这一步不再靠目录名反查——
/// 之前两侧都用 `dir.file_name()` 当身份，两个项目都用 `behavior_pack`
/// 命名目录时会互相顶掉，且注册表 packs 是旧快照，manifest 改过后会失配。
#[derive(Debug, Clone)]
pub struct InjectedPack {
    pub dir_name: String,
    pub uuid: String,
    pub version: Vec<i32>,
    pub is_behavior: bool,
    /// 该包所属的**组件根目录**（项目根，即包含 `BP` / `RP` 的那一层）。
    ///
    /// 热重载 `updata_all` 要的正是这一层，见 [`hot_reload_roots`]。
    /// 直接取自注入来源的 `project_path`，不靠反查文件系统——
    /// junction 的 `canonicalize` 在链接失效时拿不到目标，反推会错。
    pub component_root: PathBuf,
}

/// 收集热重载 `updata_all` 需要的**组件根目录**。
///
/// ## 为什么是组件根，而不是包目录
///
/// 从 `Game.py` 的 `_MODULE_FILE`（与 `updata_all` 共用同一套推导）可以看出扫描口径：
///
/// ```python
/// subDirs = [join(root, sub) for sub in listdir(root) if isdir(root, sub)]
/// path = join(subDir, moduleName.replace(".", "/") + ".py")
/// ```
///
/// 即：先列出 `root` 的**直接子目录**，再把「模块名转路径」拼在其后。
/// ModSDK 的模块 `__file__` 形如 `ChickenScript.modMain`，转换后是
/// `ChickenScript/modMain.py`，所以：
///
/// - 传组件根（`...\Chicken`）：拼成 `BP\ChickenScript\modMain.py` ✅
/// - 传包目录（`...\Chicken\BP`）：拼成 `BP\ChickenScript\ChickenScript\modMain.py` ❌ 多一层
///
/// 传错层级的后果是**所有模块都判定为「未变化」，按键只提示 nochange**，
/// 且不报任何错——这是实际踩过的坑，也是最难定位的地方。
///
/// 只取行为包：Python 脚本只会放在行为包里，资源包目录里没有可重载的模块。
pub fn hot_reload_roots(injected: &InjectedPacks) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();

    for pack in injected.packs.iter().filter(|pack| pack.is_behavior) {
        if pack.component_root.as_os_str().is_empty() {
            continue;
        }
        if !roots.iter().any(|known| known == &pack.component_root) {
            roots.push(pack.component_root.clone());
        }
    }

    roots
}

/// 注入结果：按包类型分开。
///
/// **必须分开**：把资源包写进 `behavior_packs` 会让游戏按行为包去解析
/// resources 模块，清单类型不匹配，进世界时直接崩。
#[derive(Debug, Default, Clone)]
pub struct InjectedPacks {
    pub behavior: Vec<String>,
    pub resource: Vec<String>,
    /// 成功注入的包明细，写世界清单时直接用它。
    /// `dir_name` 是 junction 的目标名（可能与源目录名不同，冲突时会加项目后缀）
    pub packs: Vec<InjectedPack>,
    /// 注入失败的原因。非空时随 test.start 返回给前端，让「模组没加载」不再静默。
    pub failures: Vec<String>,
    /// 热重载辅助包（未部署时为 None）。
    ///
    /// 它同样要写进世界包清单，游戏才会加载它；但不进 `packs` 列表，
    /// 因为它不是用户项目的包，前端不该把它显示成「已加载的模组」之一。
    pub aux_pack: Option<InjectedPack>,
}

impl InjectedPacks {
    /// 注入成功的目标目录名（junction 名），用于前端展示
    pub fn injected_dir_names(&self) -> Vec<String> {
        self.packs.iter().map(|p| p.dir_name.clone()).collect()
    }

    /// 写世界包清单时要覆盖的全部包（用户包 + 热重载辅助包）
    fn all_for_manifest(&self) -> Vec<&InjectedPack> {
        let mut list: Vec<&InjectedPack> = self.packs.iter().collect();
        if let Some(aux) = &self.aux_pack {
            list.push(aux);
        }
        list
    }
}

/// 合并 options.txt：只改需要的键，保留用户其它设置
pub fn merge_options_txt(existing: &str, overrides: &[(String, String)]) -> String {
    let mut lines: Vec<String> = existing.lines().map(str::to_string).collect();

    for (key, value) in overrides {
        let prefix = format!("{}:", key);
        let mut replaced = false;

        for line in lines.iter_mut() {
            if line.starts_with(&prefix) {
                *line = format!("{}:{}", key, value);
                replaced = true;
                break;
            }
        }

        if !replaced {
            lines.push(format!("{}:{}", key, value));
        }
    }

    let mut out = lines.join("\n");
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

/// 确保世界目录存在，并写入 levelname.txt
///
/// `game_exe` 只用于记录日志，不影响世界目录位置。
fn prepare_world_dir(level_id: &str, display_name: &str, _game_exe: &Path) -> AppResult<PathBuf> {
    world::validate_level_id(level_id)?;
    let dir = config::minecraft_worlds_dir()?.join(level_id);
    config::ensure_dir(&dir)?;

    if !display_name.is_empty() {
        let _ = fs::write(dir.join("levelname.txt"), display_name.as_bytes());
    }

    Ok(dir)
}

/// 按皮肤标识解析出游戏自带的皮肤图片绝对路径。
///
/// `steve.png` / `alex.png` 都在 `<游戏目录>/data/skin_packs/vanilla/` 下
/// （实测 3.10.0.467018 版本存在这两个文件）。解析不到时返回 None，
/// 由调用方回退到 steve。
pub fn resolve_skin_path(game_exe: &Path, skin: &str) -> Option<PathBuf> {
    let key = match skin.trim().to_ascii_lowercase().as_str() {
        "alex" => "alex",
        _ => "steve",
    };

    let candidate = game_exe
        .parent()?
        .join("data")
        .join("skin_packs")
        .join("vanilla")
        .join(format!("{}.png", key));

    if candidate.is_file() {
        return Some(candidate);
    }

    // 指定的皮肤不存在时退回 steve
    let fallback = game_exe
        .parent()?
        .join("data")
        .join("skin_packs")
        .join("vanilla")
        .join("steve.png");
    if fallback.is_file() {
        Some(fallback)
    } else {
        None
    }
}

/// 注入来源：一个项目目录 + 该项目要注入的包目录名白名单。
///
/// 白名单为空表示「该项目下所有含 manifest 的目录都注入」。
pub struct InjectSource {
    pub project_path: PathBuf,
    pub pack_dirs: Vec<String>,
}

/// 把若干项目的包注入游戏的 behavior_packs / resource_packs 目录。
///
/// 用 junction（目录联接）而不是复制：网易 MCS 自己就是这么做的，
/// 且游戏能正常加载。
///
/// 分类依据是 manifest 里 modules 的 type，而不是目录里有没有 scripts：
/// - `data` / `script` → 行为包
/// - `resources` / `client_data` / `skin_pack` → 资源包
///
/// **同名包处理**：两个项目都用 `behavior_pack` 命名目录时，后注入的会
/// 顶掉前一个。这里改成「目录名冲突时加项目名后缀」，保证各自独立。
pub fn inject_packs(sources: &[InjectSource]) -> InjectedPacks {
    let mut result = InjectedPacks::default();

    // **正确路径**：游戏读的是 `games\com.netease\` 下的包目录，
    // 不是 `MinecraftPE_Netease\behavior_packs\`。
    //
    // 后者是给普通玩家用的导入目录，开发者测试走前者。
    // MCStudio 自己也是往这里建 junction 的（实测 `BP` / `RP` 两个链接）。
    let Some(game_root) = crate::data::config::developer_game_dir() else {
        result
            .failures
            .push("找不到开发者包目录 games\\com.netease".to_string());
        return result;
    };

    let behavior_root = game_root.join("behavior_packs");
    let resource_root = game_root.join("resource_packs");
    let _ = config::ensure_dir(&behavior_root);
    let _ = config::ensure_dir(&resource_root);

    // 已占用的目标名，避免跨项目同名互相顶掉
    let mut taken: Vec<String> = Vec::new();

    for source in sources {
        for pack_dir in scan_manifest_dirs(&source.project_path) {
            let Some(dir_name) = pack_dir.file_name().map(|n| n.to_string_lossy().to_string())
            else {
                continue;
            };
            if !source.pack_dirs.is_empty() && !source.pack_dirs.contains(&dir_name) {
                continue;
            }

            let Some(meta) = read_manifest_entry(&pack_dir.join("manifest.json")) else {
                result
                    .failures
                    .push(format!("{} 的 manifest.json 读不出 uuid", dir_name));
                continue;
            };

            // 分类口径统一走 classify_pack（内部复用 read_manifest_entry，
            // 读不到 manifest 时退回目录特征判断）
            let is_behavior = classify_pack(&pack_dir);
            // 目标名冲突时加项目目录名后缀，保证唯一
            let mut target_name = dir_name.clone();
            if taken.iter().any(|n| n.eq_ignore_ascii_case(&target_name)) {
                let owner = source
                    .project_path
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "pack".to_string());
                target_name = format!("{}_{}", owner, dir_name);
            }

            let (target_root, other_root) = if is_behavior {
                (&behavior_root, &resource_root)
            } else {
                (&resource_root, &behavior_root)
            };

            // 关键：先清掉「另一类」目录里的同名项。
            // 之前注入逻辑有 bug，把行为包同时链进了 resource_packs，
            // 残留会让游戏按资源包解析行为包而崩溃。
            remove_link(&other_root.join(&target_name));

            let target = target_root.join(&target_name);
            remove_link(&target);

            // 用 junction：MCStudio 自己就是这么做且工作正常（实测 `BP` / `RP`）。
            // junction 不需要管理员权限，且改代码后游戏能立即看到新内容，
            // 比每次复制整个包快得多。
            let linked = std::process::Command::new("cmd")
                .args(["/c", "mklink", "/J"])
                .arg(&target)
                .arg(&pack_dir)
                .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);

            if linked {
                taken.push(target_name.clone());
                if is_behavior {
                    result.behavior.push(target_name.clone());
                } else {
                    result.resource.push(target_name.clone());
                }
                result.packs.push(InjectedPack {
                    dir_name: target_name,
                    uuid: meta.uuid,
                    version: meta.version,
                    is_behavior,
                    // 组件根 = 注入来源的项目根（含 BP / RP 的那一层）
                    component_root: source.project_path.clone(),
                });            } else {
                result
                    .failures
                    .push(format!("{} 建立 junction 失败", dir_name));
            }
        }
    }

    result
}

/// 递归找出目录下所有含 manifest.json 的目录（manifest 所在目录即包根，不再深入）
fn scan_manifest_dirs(root: &Path) -> Vec<PathBuf> {
    let mut packs = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0;

    while let Some(dir) = stack.pop() {
        visited += 1;
        if visited > 4000 {
            break;
        }
        if dir.join("manifest.json").is_file() {
            packs.push(dir);
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if matches!(
                name.as_str(),
                "node_modules" | ".git" | "target" | "build" | "dist" | ".idea" | ".vscode"
            ) {
                continue;
            }
            stack.push(path);
        }
    }

    packs
}

/// 安全移除一个已有目录 / junction / 文件。
///
/// 只对 **重解析点**（junction / 符号链接）调用 `rmdir`，删除链接本身，
/// **绝不**回退到 `remove_dir_all`：后者在 Windows 上会递归进入目标真实目录，
/// 若目标是用户自己放的真实目录（如同名包），会整目录销毁。
/// 真实目录一律跳过并记录，交由上层处理，避免误删。
fn remove_link(path: &Path) {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(_) => return,
    };

    if meta.is_symlink() {
        // junction / 符号链接：删链接本身，不波及被指向的真实目录。
        #[cfg(windows)]
        {
            let _ = std::process::Command::new("cmd")
                .args(["/c", "rmdir"])
                .arg(path)
                .creation_flags(0x0800_0000)
                .output();
        }
        let _ = fs::remove_file(path);
        return;
    }

    if meta.is_file() {
        let _ = fs::remove_file(path);
        return;
    }

    // 真实目录：不递归删除，避免销毁用户数据；记录后跳过。
    crate::runtime::logbuf::push(
        "system",
        &format!("跳过同名真实目录，不自动删除：{}", path.display()),
    );
}

/// 读 manifest 的 modules[].type 判断包类型。
///
/// 读不到 manifest 时退回目录特征判断（纯数据驱动的行为包可能没有 manifest 之外的线索）。
/// 与 `read_manifest_entry` 的分类口径保持一致。
fn classify_pack(pack_dir: &Path) -> bool {
    if let Some(entry) = read_manifest_entry(&pack_dir.join("manifest.json")) {
        return entry.is_behavior;
    }

    // 兜底：有脚本或数据目录的当行为包
    pack_dir.join("scripts").is_dir()
        || pack_dir.join("entities").is_dir()
        || pack_dir.join("netease_blocks").is_dir()
        || pack_dir.join("netease_items_beh").is_dir()
}

fn copy_dir(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let to = target.join(entry.file_name());
        if entry.metadata()?.is_dir() {
            copy_dir(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

/// Windows 隐藏控制台窗口的标志位
pub trait CreateNoWindow {
    fn creation_flags(&mut self, flags: u32) -> &mut Self;
}

impl CreateNoWindow for std::process::Command {
    fn creation_flags(&mut self, flags: u32) -> &mut Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            CommandExt::creation_flags(self, flags);
        }
        #[cfg(not(windows))]
        {
            let _ = flags;
        }
        self
    }
}

/// 写存档级的模组清单。
///
/// 文件名是 `world_behavior_packs.json` / `world_resource_packs.json`，
/// 写在存档根目录。游戏启动时读它们来决定加载哪些包；
/// 找不到对应 uuid 的包时会把它清空为 `null`。
///
/// uuid 直接取自注入阶段成功建立的链接，不再遍历项目目录按目录名反查——
/// 反查在「两个项目同名包目录」或「manifest 改动后注册表失配」时会错。
///
/// **热重载辅助包也写在这里**：它必须被游戏当普通 Addon 加载才会有 Python
/// 执行体；只是把目录扔到 `behavior_packs\` 下不写清单，游戏不会加载它。
fn write_world_pack_manifests(world_dir: &Path, injected: &InjectedPacks) -> AppResult<()> {
    let mut behavior = Vec::new();
    let mut resource = Vec::new();

    for pack in injected.all_for_manifest() {
        let entry = json!({ "pack_id": pack.uuid, "version": pack.version });
        if pack.is_behavior {
            behavior.push(entry);
        } else {
            resource.push(entry);
        }
    }

    let beh_path = world_dir.join("world_behavior_packs.json");
    let res_path = world_dir.join("world_resource_packs.json");

    config::write_json_atomic(&beh_path, &behavior)?;
    config::write_json_atomic(&res_path, &resource)?;

    Ok(())
}

/// manifest 里与注入相关的信息
struct ManifestEntry {
    uuid: String,
    version: Vec<i32>,
    is_behavior: bool,
}

/// 读 manifest 的 uuid / version / 是否行为包
fn read_manifest_entry(manifest: &Path) -> Option<ManifestEntry> {
    let text = fs::read_to_string(manifest).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;

    let header = value.get("header")?;
    let uuid = header.get("uuid")?.as_str()?.to_string();

    let version = header
        .get("version")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|n| n.as_i64().map(|v| v as i32))
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| vec![1, 0, 0]);

    let mut is_behavior = None;
    if let Some(modules) = value.get("modules").and_then(|m| m.as_array()) {
        for module in modules {
            let kind = module
                .get("type")
                .and_then(|t| t.as_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            match kind.as_str() {
                "data" | "script" | "javascript" => {
                    is_behavior = Some(true);
                    break;
                }
                "resources" | "client_data" | "skin_pack" => {
                    is_behavior = Some(false);
                    break;
                }
                _ => continue,
            }
        }
    }

    Some(ManifestEntry {
        uuid,
        version,
        is_behavior: is_behavior.unwrap_or(false),
    })
}

/// 创建一个最小可用的 level.dat。
///
/// 只在存档目录缺失 level.dat 时调用；正常情况下沿用游戏自己生成的那份。
fn create_minimal_level_dat(path: &Path) -> AppResult<()> {
    let root = crate::data::leveldata::Nbt::Compound(vec![
        ("LevelName".to_string(), crate::data::leveldata::Nbt::String("开发测试".into())),
        ("GameType".to_string(), crate::data::leveldata::Nbt::Int(1)),
        ("Generator".to_string(), crate::data::leveldata::Nbt::Int(1)),
        ("RandomSeed".to_string(), crate::data::leveldata::Nbt::Long(0)),
        ("StorageVersion".to_string(), crate::data::leveldata::Nbt::Int(10)),
        ("lastOpenedWithVersion".to_string(), crate::data::leveldata::Nbt::List(vec![
            crate::data::leveldata::Nbt::Int(1),
            crate::data::leveldata::Nbt::Int(21),
            crate::data::leveldata::Nbt::Int(0),
        ])),
    ]);

    crate::data::leveldata::write(
        path,
        &crate::data::leveldata::LevelData {
            version: 10,
            root,
        },
    )
}

/// 准备一次启动：写 level.dat、写清单、装模组、生成极简配置。
///
/// 方案参考开源项目 MCStudioHelper（PyCharm 插件），它已实测可用：
///
/// 1. 世界参数写进 **`level.dat`（NBT）**，不是只写 cppconfig
/// 2. 写存档级的 `world_behavior_packs.json` / `..._resource_packs.json`
/// 3. 生成**极简** cppconfig，只含 `world_info.level_id` / `room_info`(空) /
///    `player_info` / `skin_info`
/// 4. 命令行**不传** `dc_tag1`
///
/// 返回值里的 `config_path` 由调用方在游戏启动后删除，避免污染用户存档。
pub struct Prepared {
    pub config_path: PathBuf,
    pub world_dir: PathBuf,
    /// 注入失败的原因（空表示全部成功）
    pub pack_failures: Vec<String>,
    /// 成功注入的包目录名
    pub injected_packs: Vec<String>,
    /// 热重载辅助包是否成功部署。
    ///
    /// 失败不阻断启动：模组照常加载，只是游戏内按键不会生效。
    /// 原因会进日志，让「怎么按都没反应」有据可查。
    pub hot_reload_ready: bool,
}

/// 准备一次启动：写 level.dat、写清单、装模组、部署热重载辅助包、生成极简配置。
///
/// `sources` 是「当前项目 + 附加模组项目」的注入来源列表——
/// PRD 6.2 要求开发测试可勾选其它模组项目一起加载。
pub fn prepare(
    req: &LaunchRequest,
    sources: &[InjectSource],
    game_exe: &Path,
    login_token: &str,
    user_id: u64,
    launcher_port: u16,
    log_port: u16,
) -> AppResult<Prepared> {
    let mut injected = inject_packs(sources);

    // ── 0. 部署热重载辅助包（必须在写世界清单之前）──
    //
    // 它要被写进 `world_behavior_packs.json` 才会被游戏加载；部署失败只降级，
    // 不影响本次启动——按键不生效总好过连游戏都开不起来。
    let aux_config = crate::runtime::hotreload::AuxConfig {
        target_dirs: hot_reload_roots(&injected)
            .into_iter()
            .filter(|p| p.is_dir())
            .collect(),
        reload_key: req.reload_key,
        notify: req.reload_notify,
    };
    match crate::runtime::hotreload::install_aux_pack(&aux_config) {
        Ok(pack) => {
            crate::runtime::logbuf::push(
                "system",
                &format!(
                    "热重载辅助包已部署：按键 {}，组件根目录 {} 个",
                    req.reload_key,
                    aux_config.target_dirs.len()
                ),
            );
            injected.aux_pack = Some(pack);
        }
        Err(err) => {
            // 降级：明确写日志，不静默
            crate::runtime::logbuf::push(
                "system",
                &format!("热重载辅助包部署失败，游戏内按键将不可用：{}", err.message),
            );
        }
    }
    let hot_reload_ready = injected.aux_pack.is_some();

    // 世界目录
    let world_dir = prepare_world_dir(&req.level_id, &req.world.name, game_exe)?;

    // ── 1. 写入 level.dat ──
    let level_path = world_dir.join("level.dat");
    if !level_path.is_file() {
        // 存档不存在时创建一个最小可用的 level.dat
        create_minimal_level_dat(&level_path)?;
    }

    // 种子留空表示随机：用当前时间纳秒做熵源。
    // 必须是 i64 范围内、且不为 0（0 在游戏里等同于"固定种子"语义）。
    let seed = match req.world.seed.trim() {
        "" => random_seed(),
        raw => raw.parse::<i64>().unwrap_or_else(|_| random_seed()),
    };

    let settings = crate::data::leveldata::WorldSettings {
        name: if req.world.name.is_empty() {
            "开发测试".to_string()
        } else {
            req.world.name.clone()
        },
        seed,
        game_type: req.world.game_type as i32,
        generator: req.world.world_type as i32,
        cheats: req.world.cheat,
        keep_inventory: req.world.keep_inventory,
        daylight_cycle: true,
        weather_cycle: true,
        difficulty: req.world.difficulty as i32,
        permission_level: req.world.permission_level as i32,
        start_with_map: req.world.start_with_map,
        bonus_chest: req.world.bonus_items,
    };
    crate::data::leveldata::apply_settings(&level_path, &settings)?;

    // ── 2. 写存档级包清单 ──
    write_world_pack_manifests(&world_dir, &injected)?;

    // ── 3. 极简 cppconfig ──
    let config_path = world_dir.join("launch_config.cppconfig");
    let payload = build_cppconfig(req, &injected, login_token, user_id, launcher_port, false);
    config::write_json_atomic(&config_path, &payload)?;

    // ── 4. options.txt 合并（保留用户其它设置）──
    let game_root = config::game_data_root()?;
    let options_path = game_root.join("options.txt");
    let existing = fs::read_to_string(&options_path).unwrap_or_default();

    let overrides = vec![
        ("game_flatworld".to_string(), "0".to_string()),
        ("has_set_default_options".to_string(), "1".to_string()),
    ];
    let merged = merge_options_txt(&existing, &overrides);
    let _ = fs::write(&options_path, merged.as_bytes());

    Ok(Prepared {
        config_path,
        world_dir,
        pack_failures: injected.failures.clone(),
        injected_packs: injected.injected_dir_names(),
        hot_reload_ready,
    })
}

/// 启动游戏进程，返回 pid。
///
/// **必须用管道并持续读取**：若只设 `Stdio::piped()` 却不读，
/// 管道缓冲区（约 64KB）写满后游戏会阻塞在写 stdout 的调用上，
/// Windows 随即判定窗口「未响应」。这是原项目踩过的坑。
///
/// 命令行只传 `config=` / `loggingIP=` / `loggingPort=`。
/// 不传 `dc_tag1`（会走另一条初始化分支），也不传 `errorlog`
/// （游戏自己会写日志，指定反而多余）。
pub fn spawn_game(
    game_exe: &Path,
    config_path: &Path,
    log_port: u16,
    log_ip: &str,
) -> AppResult<std::process::Child> {
    let mut cmd = std::process::Command::new(game_exe);
    cmd.current_dir(game_exe.parent().unwrap_or(Path::new(".")))
        .arg(format!("config={}", config_path.display()))
        .arg(format!("loggingIP={}", log_ip))
        .arg(format!("loggingPort={}", log_port))
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        // 隐藏控制台窗口，但保留管道（CREATE_NO_WINDOW）
        .creation_flags(0x0800_0000);

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::io(format!("无法启动游戏：{}", e)))?;

    // 立刻启动后台读取线程，确保管道始终被消费
    if let Some(stdout) = child.stdout.take() {
        spawn_pipe_reader(stdout, "stdout");
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_pipe_reader(stderr, "stderr");
    }

    Ok(child)
}

/// 后台持续读取管道，避免游戏因写满缓冲区而阻塞。
/// 读到的内容进入共享环形缓冲区，供日志功能取用。
fn spawn_pipe_reader<R: std::io::Read + Send + 'static>(mut reader: R, channel: &'static str) {
    std::thread::spawn(move || {
        use std::io::BufRead;

        let mut buf_reader = std::io::BufReader::new(&mut reader);
        let mut line = Vec::new();

        loop {
            line.clear();
            match buf_reader.read_until(b'\n', &mut line) {
                Ok(0) => break, // EOF：进程已退出
                Ok(_) => {
                    let text = String::from_utf8_lossy(&line)
                        .trim_end_matches(['\r', '\n'])
                        .to_string();
                    if !text.is_empty() {
                        crate::runtime::logbuf::push(channel, &text);
                    }
                }
                Err(_) => break,
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req() -> LaunchRequest {
        LaunchRequest {
            project_id: "p".into(),
            game_id: "g".into(),
            level_id: "mcdev_test_abc".into(),
            player_name: "Tester".into(),
            skin: "steve".into(),
            skin_path: "C:\\game\\data\\skin_packs\\vanilla\\steve.png".into(),
            render_engine: 0,
            fresh_world: true,
            world: WorldOptions::default(),
            mod_project_ids: Vec::new(),
            reload_key: default_reload_key(),
            reload_notify: default_true(),
        }
    }

    #[test]
    fn md5_matches_known_vectors() {
        let cases = [
            ("", "d41d8cd98f00b204e9800998ecf8427e"),
            ("a", "0cc175b9c0f1b6a831c399e269772661"),
            ("abc", "900150983cd24fb0d6963f7d28e17f72"),
            ("message digest", "f96b697d7cb7938d525a2f31aaf161d0"),
        ];
        for (input, expected) in cases {
            let digest = md5(input.as_bytes());
            let hex: String = digest.iter().map(|b| format!("{:02x}", b)).collect();
            assert_eq!(hex, expected, "输入 {:?}", input);
        }
    }

    #[test]
    fn base64_encodes_correctly() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn room_id_sets_high_bit() {
        assert_eq!(derive_room_id(1), 0x8000_0001);
        assert_eq!(derive_room_id(0x1234), 0x8000_1234);
    }

    /// 配置必须是极简结构：只有 4 个键，room_info 为空对象
    #[test]
    fn cppconfig_is_minimal() {
        let cfg = build_cppconfig(&sample_req(), &InjectedPacks::default(), "tok", 7, 8470, false);

        // 只允许这 4 个顶层键
        let obj = cfg.as_object().expect("应为对象");
        let mut keys: Vec<&str> = obj.keys().map(|s| s.as_str()).collect();
        keys.sort();
        assert_eq!(keys, vec!["player_info", "room_info", "skin_info", "world_info"]);

        // room_info 必须是空对象
        assert_eq!(
            cfg["room_info"].as_object().map(|o| o.len()),
            Some(0),
            "room_info 必须为空对象"
        );

        // world_info 只含 level_id
        assert_eq!(cfg["world_info"]["level_id"], "mcdev_test_abc");
        let wi = cfg["world_info"].as_object().unwrap();
        assert_eq!(wi.len(), 1, "world_info 只应有 level_id");

        // 不能出现这些会引发崩溃的字段
        assert!(cfg.get("cheat_info").is_none(), "不应有顶层 cheat_info");
        assert!(cfg.get("render_engine").is_none(), "不应有 render_engine");
        assert!(cfg.get("misc").is_none(), "不应有 misc");

        // skin 必须是路径
        assert_eq!(
            cfg["skin_info"]["skin"],
            "C:\\game\\data\\skin_packs\\vanilla\\steve.png"
        );
        assert_eq!(cfg["skin_info"]["slim"], false);
        assert!(cfg["skin_info"].get("in_package").is_none());

        // player_info 结构
        assert_eq!(cfg["player_info"]["urs"], "");
        assert_eq!(cfg["player_info"]["user_id"], 0);
        assert_eq!(cfg["player_info"]["user_name"], "Tester");
    }

    #[test]
    fn options_txt_merges_without_losing_keys() {
        let existing = "keyboard_type_0_key.transform:82\nfov:70\n";
        let merged = merge_options_txt(existing, &[("fov".to_string(), "90".to_string())]);

        assert!(merged.contains("keyboard_type_0_key.transform:82"));
        assert!(merged.contains("fov:90"));
        assert!(!merged.contains("fov:70"));

        let merged2 = merge_options_txt("a:1\n", &[("newkey".to_string(), "on".to_string())]);
        assert!(merged2.contains("newkey:on"));
        assert!(merged2.ends_with('\n'));
    }

    /// 热重载必须拿到**组件根目录**，而不是包目录。
    ///
    /// 这条断言防的是实际踩过的坑：传包目录时 `updata_all` 会把模块名拼成
    /// `<包>\<脚本文件夹>\<脚本文件夹>\<模块>.py`（多一层），于是所有模块都被
    /// 判定为未变化，游戏内只提示 `nochange`，且**不报任何错**。
    #[test]
    fn hot_reload_roots_point_at_component_root() {
        let component = PathBuf::from("C:\\Users\\dev\\Desktop\\opp");
        let injected = InjectedPacks {
            packs: vec![InjectedPack {
                dir_name: "BP".to_string(),
                uuid: "u".to_string(),
                version: vec![1, 0, 0],
                is_behavior: true,
                component_root: component.clone(),
            }],
            ..Default::default()
        };

        let roots = hot_reload_roots(&injected);
        assert_eq!(roots, vec![component.clone()], "扫描根必须是组件根目录");

        // 反向断言：不能是包目录（这是 bug 形态）
        assert_ne!(roots[0], component.join("BP"), "扫描根不能是包目录");
    }

    /// 同一项目的多个行为包只产出一个扫描根（组件根相同要合并）。
    #[test]
    fn hot_reload_roots_deduplicate_by_component() {
        let component = PathBuf::from("C:\\Users\\dev\\Desktop\\opp");
        let injected = InjectedPacks {
            packs: vec![
                InjectedPack {
                    dir_name: "packA".to_string(),
                    uuid: "a".to_string(),
                    version: vec![1, 0, 0],
                    is_behavior: true,
                    component_root: component.clone(),
                },
                InjectedPack {
                    dir_name: "packB".to_string(),
                    uuid: "b".to_string(),
                    version: vec![1, 0, 0],
                    is_behavior: true,
                    component_root: component.clone(),
                },
            ],
            ..Default::default()
        };

        assert_eq!(hot_reload_roots(&injected).len(), 1, "同组件只扫一次");
    }

    /// 不同项目各自一个扫描根（附加模组项目也要能重载）。
    #[test]
    fn hot_reload_roots_keep_distinct_components() {
        let injected = InjectedPacks {
            packs: vec![
                InjectedPack {
                    dir_name: "BP".to_string(),
                    uuid: "a".to_string(),
                    version: vec![1, 0, 0],
                    is_behavior: true,
                    component_root: PathBuf::from("C:\\proj\\one"),
                },
                InjectedPack {
                    dir_name: "BP_two".to_string(),
                    uuid: "b".to_string(),
                    version: vec![1, 0, 0],
                    is_behavior: true,
                    component_root: PathBuf::from("C:\\proj\\two"),
                },
            ],
            ..Default::default()
        };

        let roots = hot_reload_roots(&injected);
        assert_eq!(roots.len(), 2);
        assert!(roots.contains(&PathBuf::from("C:\\proj\\one")));
        assert!(roots.contains(&PathBuf::from("C:\\proj\\two")));
    }

    /// 资源包不参与脚本重载：Python 只在行为包里。
    #[test]
    fn hot_reload_roots_ignore_resource_packs() {
        let injected = InjectedPacks {
            packs: vec![InjectedPack {
                dir_name: "RP".to_string(),
                uuid: "r".to_string(),
                version: vec![1, 0, 0],
                is_behavior: false,
                component_root: PathBuf::from("C:\\proj\\one"),
            }],
            ..Default::default()
        };

        assert!(
            hot_reload_roots(&injected).is_empty(),
            "资源包不应产出扫描根"
        );
    }

    /// B1 回归：`remove_link` 绝不能删除真实目录。
    ///
    /// 旧实现会在 `rmdir` 失败后回退 `remove_dir_all`，
    /// 而 `path.exists()` 会跟随 junction，从而递归删掉用户真实目录。
    /// 这里用一个非链接的真实目录验证：内容必须完好保留。
    #[test]
    fn remove_link_keeps_real_directory_intact() {
        let base = std::env::temp_dir().join(format!("mcdev_remove_link_{}", std::process::id()));
        let real_dir = base.join("real_pack");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&real_dir).unwrap();
        fs::write(real_dir.join("payload.txt"), b"user-data").unwrap();

        remove_link(&real_dir);

        assert!(
            real_dir.is_dir(),
            "真实目录必须被保留，不能被递归删除"
        );
        assert_eq!(
            fs::read_to_string(real_dir.join("payload.txt")).unwrap(),
            "user-data",
            "真实目录内的内容必须完好"
        );

        let _ = fs::remove_dir_all(&base);
    }

    /// B1 回归：junction/符号链接本身应被删除，但不波及真实目标。
    #[test]
    #[cfg(windows)]
    fn remove_link_removes_junction_without_touching_target() {
        let base = std::env::temp_dir().join(format!("mcdev_remove_link_j_{}", std::process::id()));
        let target = base.join("target_dir");
        let link = base.join("link_dir");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("keep.txt"), b"keep").unwrap();

        // 建 junction（与生产注入路径一致的手法）
        let output = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .creation_flags(0x0800_0000)
            .output()
            .unwrap();
        assert!(output.status.success(), "建 junction 失败");

        remove_link(&link);

        assert!(
            !link.exists(),
            "junction 本身应被删除"
        );
        assert!(
            target.join("keep.txt").is_file(),
            "被指向的真实目录必须完好"
        );

        let _ = fs::remove_dir_all(&base);
    }
}