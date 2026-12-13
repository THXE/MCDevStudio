//! 路径与配置。软件状态只写 `%LOCALAPPDATA%\MCDevStudio\`。

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const APP_DIR_NAME: &str = "MCDevStudio";
pub const GAME_DATA_DIR: &str = "MinecraftPE_Netease";

/// 全局配置
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub version: u32,
    pub game_install_root: String,
    pub default_game_id: Option<String>,
    pub auto_check_games: bool,
    pub hot_reload_key: u16,
    pub theme: String,
    pub project_root: String,
    /// 保持登录（PRD 13.2）
    pub keep_login: bool,
    /// 热重载后在聊天框提示（PRD 6.4）
    pub reload_notify: bool,
    /// 日志噪音过滤（PRD 6.3）
    pub log_filter: bool,
    /// 减弱动效
    pub reduce_motion: bool,

    // ── 外观：字体 ──
    /// 软件界面字体：逗号分隔的候选列表，按顺序回退。
    /// 空表示使用内置默认（`--font-ui` 的原始值）。
    pub ui_font: String,
    /// 控制台（日志）字体：同上。
    /// 空表示使用内置默认（`--font-mono` 的原始值）。
    pub mono_font: String,

    // ── 外观：配色方案 ──
    /// 当前使用的配色方案 id。
    /// 内置值 `light` / `dark`；其余取 `themes/` 目录下的文件名（不含 .json）。
    pub color_scheme: String,

    /// 启动测试未显式指定渲染引擎时的默认值：0 = OpenGL，1 = RenderDragon。
    /// Desktop 的开测弹窗每次都会显式传引擎，因此不受影响；
    /// 命令行才是真正需要「记住上次选择」的场景。
    pub default_renderer: u8,
    /// 启动测试未显式指定皮肤时的默认值：`steve` / `alex`。
    pub default_skin: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: 1,
            game_install_root: String::new(),
            default_game_id: None,
            auto_check_games: true,
            hot_reload_key: 119, // F8
            theme: "light".to_string(),
            project_root: String::new(),
            keep_login: true,
            reload_notify: true,
            log_filter: true,
            reduce_motion: false,
            ui_font: String::new(),
            mono_font: String::new(),
            color_scheme: "light".to_string(),
            default_renderer: 0,
            default_skin: "steve".to_string(),
        }
    }
}

/// 数据根目录的进程级覆盖（CLI 的 `--data-dir`）。
///
/// 用全局静态而不是参数透传：`data_root()` 被几十处业务代码调用，
/// 让每个调用点都带一个「根目录」参数会把接口改得面目全非；
/// 而「一个进程只处理一个数据根目录」本来就是 CLI 与 Desktop 的既有前提。
static DATA_ROOT_OVERRIDE: Mutex<Option<PathBuf>> = Mutex::new(None);

/// 安装数据根目录覆盖。`None` 表示回到系统默认（`%LOCALAPPDATA%\MCDevStudio`）。
///
/// 必须在任何业务调用之前完成——它影响所有注册表与缓存路径。
pub fn set_data_root_override(path: Option<PathBuf>) {
    let mut guard = match DATA_ROOT_OVERRIDE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    *guard = path;
}

/// 所有软件自有数据的根目录
pub fn data_root() -> AppResult<PathBuf> {
    {
        let guard = match DATA_ROOT_OVERRIDE.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(dir) = guard.as_ref() {
            return Ok(dir.clone());
        }
    }

    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| AppError::io("无法定位 LOCALAPPDATA 目录"))?;
    Ok(base.join(APP_DIR_NAME))
}

/// 游戏运行数据目录（存档、options.txt 等）
pub fn game_data_root() -> AppResult<PathBuf> {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| AppError::io("无法定位 APPDATA 目录"))?;
    Ok(base.join(GAME_DATA_DIR))
}

/// 开发者测试的包目录：`MinecraftPE_Netease\games\com.netease\`
///
/// **不要用 `MinecraftPE_Netease\behavior_packs\`**——那是普通玩家的
/// 导入目录，开发者测试加载的是这里。MCStudio 也是往这里建 junction。
pub fn developer_game_dir() -> Option<PathBuf> {
    let base = game_data_root().ok()?;
    let dir = base.join("games").join("com.netease");
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

pub fn minecraft_worlds_dir() -> AppResult<PathBuf> {
    Ok(game_data_root()?.join("minecraftWorlds"))
}

pub fn config_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("config.json"))
}

pub fn projects_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("projects.json"))
}

pub fn worlds_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("worlds.json"))
}

pub fn games_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("games.json"))
}

/// 模板注册表：`%LOCALAPPDATA%\MCDevStudio\templates.json`
///
/// 只记录用户导入与从项目生成的模板。内置模板随软件分发、只读，
/// **不进这张表**——它们由 id 前缀 `builtin:` 判定。物化到注册表只会让
/// 「软件升级换了内置模板」变成需要迁移的数据问题。
pub fn templates_path() -> AppResult<PathBuf> {
    Ok(data_root()?.join("templates.json"))
}

/// 模板实体目录：`%LOCALAPPDATA%\MCDevStudio\templates\<id>\`
///
/// 每个模板一个目录，里面是**唯一一个项目根目录**（见 docs/模板系统.md 2.1）。
/// 存解压后的目录而不是每次从 zip 解：新建项目只需复制、不必反复解压，
/// 且模板包的错误在导入那一刻就暴露，不必等到建项目才失败。
pub fn templates_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("templates"))
}

/// 登录凭据目录：`%LOCALAPPDATA%\MCDevStudio\auth\`
///
/// 契约第五节点明「凭据位置只允许这一个目录」。
pub fn auth_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("auth"))
}

/// 会话文件。内容是主进程解密后的会话 JSON（DPAPI 加解密在 Node 侧）。
pub fn auth_session_path() -> AppResult<PathBuf> {
    Ok(auth_dir()?.join("session.json"))
}

/// 游戏安装目录：`%LOCALAPPDATA%\MCDevStudio\games\`
///
/// 与 `MinecraftPE_Netease`（游戏自身的运行数据）严格分开：
/// 这里放的是本项目下载并校验过的游戏本体。
pub fn games_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("games"))
}

/// 下载缓存目录：`%LOCALAPPDATA%\MCDevStudio\downloads\`
///
/// 放 `<version>-patch.json`、`minecraft-<version>.zip` 与续传用的 `.part`。
pub fn downloads_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("downloads"))
}

/// 配色方案目录：`%LOCALAPPDATA%\MCDevStudio\themes\`
///
/// 用户把纯 JSON 配色文件放进这里，文件名（不含 `.json`）即方案 id。
/// 与内置的 light / dark 并存，互不覆盖。
pub fn themes_dir() -> AppResult<PathBuf> {
    Ok(data_root()?.join("themes"))
}

/// 热重载按键的合法码段（官方 `KeyBoardType` 枚举，`mod.common.minecraftEnum`）。
///
/// 只收录能作为**独立单键**使用的键盘码。排除：
/// - 鼠标键（-99 / -98 / -97）：不是键盘输入，`u16` 也存不下；
/// - **修饰键 16 / 17 / 18**（Shift / Control / Alt）：组合键成分，
///   游戏侧只给单键码，单独绑定没有意义。因此 13~20 段被拆成两段绕开它们；
/// - 未在枚举内定义的码：游戏侧不会派发，绑了也永远不会触发。
const HOT_RELOAD_KEY_RANGES: [(u16, u16); 13] = [
    (8, 9),     // Backspace / Tab
    (13, 13),   // Enter
    (19, 20),   // Pause / Caps Lock（跳过 16~18 的修饰键）
    (27, 27),   // Esc
    (32, 40),   // Space、Page Up/Down、End/Home、方向键
    (45, 46),   // Insert / Delete
    (48, 57),   // 主键盘数字
    (65, 90),   // 字母
    (96, 111),  // 小键盘与四则符号
    (112, 124), // F1~F13
    (144, 145), // Num Lock / Scroll Lock
    (186, 192), // 符号键 ; = , - . / `
    (219, 222), // [ \ ] '
];

/// 校验并规范化热重载按键码。
///
/// 接受 `u64`（来自 JSON），返回 `u16`。不合法直接报错——**不要静默回退成默认值**：
/// 用户按了某个键却存成 F8，比明确报错更难排查。
pub fn validate_hot_reload_key(code: u64) -> AppResult<u16> {
    let code = u16::try_from(code)
        .map_err(|_| AppError::invalid(format!("热重载按键码超出范围：{}", code)))?;

    let ok = HOT_RELOAD_KEY_RANGES
        .iter()
        .any(|(low, high)| code >= *low && code <= *high);
    if !ok {
        return Err(AppError::invalid(format!(
            "热重载按键码 {} 不是可绑定的键盘按键",
            code
        )));
    }
    Ok(code)
}

pub fn ensure_dir(path: &Path) -> AppResult<()> {
    if path.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(path)?;
    Ok(())
}

/// 原子写 JSON：委托给 [`atomic_io`]，保持既有调用点不变。
pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> AppResult<()> {
    crate::io::atomic_io::write_json_atomic(path, value)
}

pub fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> AppResult<Option<T>> {
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(path)?;
    // 去掉 UTF-8 BOM：Windows 记事本与 PowerShell 的 `Set-Content -Encoding UTF8`
    // 都会写 BOM，而 serde_json 不接受带 BOM 的文本。配置文件是用户可以手改的，
    // 不剥掉 BOM 会让「用记事本改了配置 → 软件所有数据都读不出来」。
    let text = raw.trim_start_matches('\u{feff}');
    if text.trim().is_empty() {
        return Ok(None);
    }
    let value = serde_json::from_str(text)?;
    Ok(Some(value))
}

pub fn load_config() -> AppResult<Config> {
    let path = config_path()?;
    Ok(read_json::<Config>(&path)?.unwrap_or_default())
}

pub fn save_config(config: &Config) -> AppResult<()> {
    write_json_atomic(&config_path()?, config)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 官方枚举里的常用键必须都能通过校验——否则用户改不了按键。
    #[test]
    fn hot_reload_key_accepts_documented_keys() {
        // 覆盖每个码段各取一个代表，外加最常用的 F8
        let valid = [8u64, 13, 27, 32, 34, 46, 48, 57, 65, 82, 90, 96, 111, 112, 119, 124, 144, 186, 222];
        for code in valid {
            assert!(
                validate_hot_reload_key(code).is_ok(),
                "键码 {} 应被接受",
                code
            );
        }
    }

    /// 修饰键与鼠标键必须被拒：游戏侧只派发单键码，绑了也永远不触发。
    #[test]
    fn hot_reload_key_rejects_modifiers_and_mouse() {
        // 16/17/18 是 Shift / Control / Alt
        for code in [16u64, 17, 18] {
            assert!(
                validate_hot_reload_key(code).is_err(),
                "修饰键 {} 不应被接受",
                code
            );
        }
        // 0 与超范围值
        assert!(validate_hot_reload_key(0).is_err());
        assert!(validate_hot_reload_key(70000).is_err());
        // 枚举内的空隙（例如 41~44）不应被接受
        assert!(validate_hot_reload_key(41).is_err());
        assert!(validate_hot_reload_key(125).is_err());
    }

    /// 默认值本身必须合法，否则「恢复默认」会写进一个不能用的键。
    #[test]
    fn default_hot_reload_key_is_valid() {
        let default = Config::default().hot_reload_key;
        assert!(
            validate_hot_reload_key(default as u64).is_ok(),
            "默认键码 {} 必须合法",
            default
        );
        assert_eq!(default, 119, "默认应为 F8");
    }

    /// 带 UTF-8 BOM 的配置文件必须能读。
    ///
    /// 配置文件是用户可以手改的，记事本与 PowerShell 的
    /// `Set-Content -Encoding UTF8` 都会写 BOM。不剥掉它，
    /// 用户改一次配置就会让软件所有数据（项目/游戏/世界）都读不出来。
    #[test]
    fn reads_config_with_utf8_bom() {
        let dir = std::env::temp_dir().join(format!("mcdev_cfg_bom_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        fs::write(&path, "\u{feff}{\"theme\":\"dark\",\"uiFont\":\"Consolas\"}").unwrap();

        let cfg: Option<Config> = read_json(&path).unwrap();
        let cfg = cfg.expect("应读到配置");
        assert_eq!(cfg.theme, "dark");
        assert_eq!(cfg.ui_font, "Consolas");

        let _ = fs::remove_dir_all(&dir);
    }
}
