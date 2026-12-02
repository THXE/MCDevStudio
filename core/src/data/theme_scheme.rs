//! 配色方案：扫描用户目录下的纯 JSON 配色文件。
//!
//! 设计边界（用户明确要求「只对配色进行修改」）：
//!   - 只接受**颜色类**令牌（`--paper`、`--accent`、`--text` 等）
//!   - 字号阶梯、圆角、阴影、尺寸、字体一律不接受——那些属于设计规范，
//!     用户改它们会直接破坏前端门禁（12/13/15/20 字号、0.5px 描边等）
//!
//! 文件位置：`%LOCALAPPDATA%\MCDevStudio\themes\<id>.json`
//! 文件格式：
//! ```json
//! {
//!   "name": "护眼",
//!   "base": "light",
//!   "colors": {
//!     "--paper": "#f4efe4",
//!     "--accent": "#4a7c59"
//!   }
//! }
//! ```
//!   - `name`：显示名（缺省用文件名）
//!   - `base`：以哪套内置主题为底（`light` / `dark`，缺省 `light`）。
//!     未覆盖的令牌沿用底色的值，因此配色文件可以只写想改的几项。
//!   - `colors`：令牌名 → 颜色值

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::data::config;
use crate::error::{AppError, AppResult};

/// 允许被配色方案覆盖的令牌白名单。
///
/// 只收颜色类。刻意**不**收 `--fs-*`（字号阶梯）、`--r-*`（圆角）、
/// `--shadow-*`、`--w-*`（字重）、`--sidebar-w` 等——那些是设计规范的一部分，
/// 放进来等于把门禁交给用户随手改坏。
const COLOR_TOKENS: &[&str] = &[
    // —— 表面层级 ——
    "--paper",
    "--panel",
    "--raised",
    // —— 描边 ——
    "--line",
    "--line-strong",
    "--line-faint",
    // —— 文字阶 ——
    "--text",
    "--text-2",
    "--text-3",
    // —— 强调色 ——
    "--accent",
    "--accent-hover",
    "--accent-ink",
    "--accent-soft",
    "--accent-ring",
    // —— 语义状态 ——
    "--ok",
    "--warn",
    "--danger",
    "--danger-soft",
    "--danger-hover",
    "--danger-active",
    "--danger-ink",
    "--danger-soft-ink",
    "--danger-soft-line",
    // —— 数据趋势 ——
    "--trend-up",
    "--trend-up-soft",
    "--trend-down",
    "--trend-down-soft",
    // —— 交互底 ——
    "--hover",
    "--active",
    "--selected",
    // —— 内凹底与轨道 ——
    "--sunken",
    "--badge-bg",
    "--track",
    "--track-strong",
    // —— 滚动条 ——
    "--scroll-thumb",
    "--scroll-thumb-hover",
    // —— 骨架屏 ——
    "--skel-bg",
    "--skel-shine",
    // —— 遮罩与阴影着墨 ——
    "--scrim",
    "--scrim-2",
    "--shadow-tint",
    // —— 浮层 ——
    "--overlay-bg",
    "--overlay-ink",
    // —— 控件 ——
    "--knob",
    // —— 窗口关闭按钮 ——
    "--close-hover-bg",
    "--close-hover-ink",
    // —— toast 语义文字 ——
    "--toast-ok",
    "--toast-err",
    // —— 日志控制台底 ——
    "--log-paper",
];

/// 一个配色方案。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorScheme {
    /// 方案 id（文件名去扩展名；内置为 `light` / `dark`）
    pub id: String,
    /// 显示名
    pub name: String,
    /// 以哪套内置主题为底
    pub base: String,
    /// 覆盖的令牌（已过滤到白名单内）
    pub colors: BTreeMap<String, String>,
    /// 被忽略的非法令牌（给用户看的诊断信息）
    pub ignored: Vec<String>,
}

/// 配色文件的反序列化形态。
#[derive(Debug, Deserialize)]
struct ColorSchemeFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    base: Option<String>,
    #[serde(default)]
    colors: BTreeMap<String, String>,
}

/// 判断一个值是否像合法的 CSS 颜色。
///
/// 接受：`#rgb`、`#rrggbb`、`#rrggbbaa`、`rgb(...)`、`rgba(...)`、
/// `hsl(...)`、`hsla(...)`、以及 CSS 具名颜色（如 `red`）。
///
/// 目的是**挡住注入**：配色值会被写进 `style.setProperty`，虽然不会执行脚本，
/// 但允许任意字符串会让用户无意中把界面写成不可读（比如塞进 `display:none`），
/// 而这类问题排查成本远高于此处一行校验。
fn looks_like_color(value: &str) -> bool {
    let v = value.trim();
    if v.is_empty() || v.len() > 64 {
        return false;
    }
    if v.starts_with('#') {
        let hex = &v[1..];
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit());
    }
    let lower = v.to_ascii_lowercase();
    for prefix in ["rgb(", "rgba(", "hsl(", "hsla("] {
        if lower.starts_with(prefix) && lower.ends_with(')') {
            return true;
        }
    }
    // CSS 具名颜色：只收纯字母（red / transparent / currentColor 等）
    v.chars().all(|c| c.is_ascii_alphabetic())
}

/// 读取单个配色文件。
fn read_scheme_file(id: &str, path: &std::path::Path) -> AppResult<ColorScheme> {
    let raw = std::fs::read_to_string(path)?;
    // 去掉 UTF-8 BOM：Windows 记事本与 PowerShell 的 `Set-Content -Encoding UTF8`
    // 都会写入 BOM，而 serde_json 不接受开头有 BOM 的文本。
    // 配色文件是用户手写的，必须容忍这一点。
    let text = raw.trim_start_matches('\u{feff}');
    if text.trim().is_empty() {
        return Err(AppError::invalid(format!("配色文件为空：{}.json", id)));
    }

    let parsed: ColorSchemeFile = serde_json::from_str(text)
        .map_err(|err| AppError::invalid(format!("配色文件 {}.json 格式错误：{}", id, err)))?;

    let mut colors = BTreeMap::new();
    let mut ignored = Vec::new();

    for (key, value) in parsed.colors {
        // 令牌名必须带 -- 前缀且在白名单内
        if !COLOR_TOKENS.contains(&key.as_str()) {
            ignored.push(key);
            continue;
        }
        if !looks_like_color(&value) {
            ignored.push(format!("{}={}", key, value));
            continue;
        }
        colors.insert(key, value.trim().to_string());
    }

    let base = match parsed.base.as_deref() {
        Some("dark") => "dark".to_string(),
        _ => "light".to_string(),
    };

    Ok(ColorScheme {
        id: id.to_string(),
        name: parsed.name.unwrap_or_else(|| id.to_string()),
        base,
        colors,
        ignored,
    })
}

/// 扫描 `themes/` 目录，返回全部可用的用户配色方案。
///
/// 目录不存在时返回空列表（首次使用是正常情况，不是错误）。
/// 单个文件坏掉只跳过它并记录，不让整批加载失败——一个手写错的 JSON
/// 不该让用户所有的配色都用不了。
pub fn list_user_schemes() -> AppResult<Vec<ColorScheme>> {
    let dir = config::themes_dir()?;
    if !dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut schemes = Vec::new();
    let entries = std::fs::read_dir(&dir)?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        // 只认 .json
        if path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| !e.eq_ignore_ascii_case("json"))
            .unwrap_or(true)
        {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        // 内置 id 不允许被用户文件覆盖
        if id == "light" || id == "dark" {
            continue;
        }
        match read_scheme_file(id, &path) {
            Ok(scheme) => schemes.push(scheme),
            Err(_) => continue,
        }
    }

    schemes.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(schemes)
}

/// 按 id 读一个用户配色方案；内置 id 或不存在时返回 `None`。
pub fn find_user_scheme(id: &str) -> AppResult<Option<ColorScheme>> {
    if id == "light" || id == "dark" || id.is_empty() {
        return Ok(None);
    }
    // 只接受简单 id，挡住路径穿越（`../` 之类）
    if id.contains('/') || id.contains('\\') || id.contains("..") {
        return Err(AppError::invalid(format!("配色方案 id 非法：{}", id)));
    }
    let path = config::themes_dir()?.join(format!("{}.json", id));
    if !path.is_file() {
        return Ok(None);
    }
    Ok(Some(read_scheme_file(id, &path)?))
}

/// 把 `themes/` 目录准备好（首次使用时引导用户往这里放文件）。
pub fn ensure_themes_dir() -> AppResult<String> {
    let dir = config::themes_dir()?;
    config::ensure_dir(&dir)?;
    Ok(dir.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn color_validation_accepts_common_forms() {
        for v in [
            "#fff",
            "#ffffff",
            "#ffffffff",
            "#f0ece4",
            "rgb(1,2,3)",
            "rgba(1,2,3,0.5)",
            "hsl(120,50%,50%)",
            "red",
            "transparent",
        ] {
            assert!(looks_like_color(v), "应接受：{}", v);
        }
    }

    #[test]
    fn color_validation_rejects_junk() {
        for v in [
            "",
            "#gg0000",
            "#12345",
            "display:none",
            "url(http://evil)",
            "javascript:void(0)",
            &"#".repeat(3),
        ] {
            assert!(!looks_like_color(v), "应拒绝：{}", v);
        }
    }

    #[test]
    fn only_color_tokens_are_whitelisted() {
        // 颜色令牌在白名单内
        assert!(COLOR_TOKENS.contains(&"--paper"));
        assert!(COLOR_TOKENS.contains(&"--accent"));
        // 设计与排版类令牌不在白名单内
        assert!(!COLOR_TOKENS.contains(&"--fs-xs"));
        assert!(!COLOR_TOKENS.contains(&"--r-2"));
        assert!(!COLOR_TOKENS.contains(&"--shadow-pop"));
        assert!(!COLOR_TOKENS.contains(&"--font-ui"));
        assert!(!COLOR_TOKENS.contains(&"--sidebar-w"));
    }

    /// 带 UTF-8 BOM 的配色文件必须能读。
    ///
    /// Windows 记事本与 PowerShell 的 `Set-Content -Encoding UTF8` 都会写 BOM，
    /// 而用户就是拿这些工具手写配色文件的。
    #[test]
    fn reads_file_with_utf8_bom() {
        let dir = std::env::temp_dir().join(format!("mcdev_theme_bom_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sepia.json");
        let body = "{\"name\":\"护眼\",\"base\":\"light\",\"colors\":{\"--paper\":\"#eef3e8\"}}";
        std::fs::write(&path, format!("\u{feff}{}", body)).unwrap();

        let scheme = read_scheme_file("sepia", &path).unwrap();
        assert_eq!(scheme.name, "护眼");
        assert_eq!(scheme.base, "light");
        assert_eq!(scheme.colors.get("--paper").map(String::as_str), Some("#eef3e8"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 非颜色令牌必须被过滤掉（只保留白名单内的项）。
    #[test]
    fn filters_non_color_tokens() {
        let dir = std::env::temp_dir().join(format!("mcdev_theme_filter_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("mixed.json");
        let body = r##"{
            "name": "混合",
            "colors": {
                "--paper": "#ffffff",
                "--fs-xs": "20px",
                "--r-2": "99px",
                "--accent": "not a color; drop me"
            }
        }"##;
        std::fs::write(&path, body).unwrap();

        let scheme = read_scheme_file("mixed", &path).unwrap();
        // 只有合法的颜色令牌留下
        assert_eq!(scheme.colors.len(), 1);
        assert!(scheme.colors.contains_key("--paper"));
        // 非颜色令牌与非法值都被记入 ignored
        assert!(scheme.ignored.iter().any(|k| k == "--fs-xs"));
        assert!(scheme.ignored.iter().any(|k| k == "--r-2"));
        assert!(scheme.ignored.iter().any(|k| k.starts_with("--accent=")));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
