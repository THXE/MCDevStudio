//! 命令行取值解码：把用户写的「creative / 创造 / 1」翻译成游戏认的数字。
//!
//! 一律**接受两种写法**（中文/英文别名与原始数字），因为两拨用户都存在：
//! 看过文档的人写 `creative`，从游戏 config 抄过来的人写 `1`。
//! 认不出来就报错并列出可选值——绝不能静默回退成默认值。

use crate::error::{CliError, CliResult};

fn lower(text: &str) -> String {
    text.trim().to_ascii_lowercase()
}

/// 布尔值：true/false、1/0、yes/no、on/off、是/否
pub fn boolean(text: &str) -> CliResult<bool> {
    match lower(text).as_str() {
        "true" | "1" | "yes" | "y" | "on" | "enable" | "enabled" | "是" | "开" => Ok(true),
        "false" | "0" | "no" | "n" | "off" | "disable" | "disabled" | "否" | "关" => Ok(false),
        other => Err(CliError::usage(format!(
            "「{}」不是合法的布尔值（可用 true / false）",
            other
        ))),
    }
}

/// 数字兜底：认不出来时把**别名**一并列出来，而不是只给一个数字区间。
///
/// 只写「可用 0-1」等于让人去猜 0 和 1 分别是什么；命令行用户绝大多数
/// 会写 `creative` 这种别名，报错时就应该回显他能写的那几个词。
fn number(text: &str, what: &str, min: u8, max: u8, aliases: &str) -> CliResult<u8> {
    match text.trim().parse::<u8>() {
        Ok(value) if value >= min && value <= max => Ok(value),
        _ => Err(CliError::usage(format!(
            "{}「{}」不合法（可用 {}，或 {}-{}）",
            what, text, aliases, min, max
        ))),
    }
}

/// 游戏模式：creative=1 / survival=0
pub fn game_mode(text: &str) -> CliResult<u8> {
    match lower(text).as_str() {
        "creative" | "创造" | "c" => Ok(1),
        "survival" | "生存" | "s" => Ok(0),
        other => number(other, "游戏模式", 0, 1, "creative / survival"),
    }
}

pub fn game_mode_label(value: u8) -> &'static str {
    match value {
        1 => "创造",
        _ => "生存",
    }
}

/// 难度：peaceful=0 / easy=1 / normal=2 / hard=3
pub fn difficulty(text: &str) -> CliResult<u8> {
    match lower(text).as_str() {
        "peaceful" | "和平" | "p" => Ok(0),
        "easy" | "简单" | "e" => Ok(1),
        "normal" | "普通" | "n" => Ok(2),
        "hard" | "困难" | "h" => Ok(3),
        other => number(other, "难度", 0, 3, "peaceful / easy / normal / hard"),
    }
}

pub fn difficulty_label(value: u8) -> &'static str {
    match value {
        0 => "和平",
        1 => "简单",
        2 => "普通",
        _ => "困难",
    }
}

/// 默认权限等级：member=1 / visitor=2 / operator=3 / custom=4
pub fn permission(text: &str) -> CliResult<u8> {
    match lower(text).as_str() {
        "member" | "成员" => Ok(1),
        "visitor" | "访客" => Ok(2),
        "operator" | "op" | "操作员" => Ok(3),
        "custom" | "自定义" => Ok(4),
        other => number(other, "权限等级", 1, 4, "member / visitor / operator / custom"),
    }
}

pub fn permission_label(value: u8) -> &'static str {
    match value {
        1 => "成员",
        2 => "访客",
        3 => "操作员",
        _ => "自定义",
    }
}

/// 世界类型：infinite=1 / flat=2
pub fn world_type(text: &str) -> CliResult<u8> {
    match lower(text).as_str() {
        "infinite" | "无限" | "normal" => Ok(1),
        "flat" | "超平坦" | "superflat" => Ok(2),
        other => number(other, "世界类型", 1, 2, "infinite / flat"),
    }
}

pub fn world_type_label(value: u8) -> &'static str {
    match value {
        2 => "超平坦",
        _ => "无限",
    }
}

/// 渲染引擎：opengl=0 / renderdragon=1
pub fn renderer(text: &str) -> CliResult<u8> {
    match lower(text).as_str() {
        "opengl" | "gl" => Ok(0),
        "renderdragon" | "dragon" => Ok(1),
        other => number(other, "渲染引擎", 0, 1, "opengl / renderdragon"),
    }
}

pub fn renderer_label(value: u8) -> &'static str {
    match value {
        1 => "RenderDragon",
        _ => "OpenGL",
    }
}

/// 渲染引擎代号 → 内核认的 `engines` 键
pub fn renderer_key(value: u8) -> &'static str {
    match value {
        1 => "renderdragon",
        _ => "opengl",
    }
}

/// 皮肤：只允许游戏自带的两种（`data/skin_packs/vanilla/*.png`）
pub fn skin(text: &str) -> CliResult<String> {
    match lower(text).as_str() {
        "steve" | "史蒂夫" => Ok("steve".to_string()),
        "alex" | "爱丽克丝" | "艾利克斯" => Ok("alex".to_string()),
        other => Err(CliError::usage(format!(
            "皮肤「{}」不合法（可用 steve / alex）",
            other
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 中英文别名与原始数字必须解到同一个值——两拨用户都得能用
    #[test]
    fn aliases_and_numbers_agree() {
        assert_eq!(game_mode("creative").unwrap(), 1);
        assert_eq!(game_mode("创造").unwrap(), 1);
        assert_eq!(game_mode("1").unwrap(), 1);
        assert_eq!(game_mode("survival").unwrap(), 0);
        assert_eq!(game_mode("生存").unwrap(), 0);

        assert_eq!(difficulty("peaceful").unwrap(), 0);
        assert_eq!(difficulty("困难").unwrap(), 3);
        assert_eq!(difficulty("2").unwrap(), 2);

        assert_eq!(permission("member").unwrap(), 1);
        assert_eq!(permission("操作员").unwrap(), 3);
        assert_eq!(world_type("flat").unwrap(), 2);
        assert_eq!(world_type("超平坦").unwrap(), 2);
        assert_eq!(renderer("opengl").unwrap(), 0);
        assert_eq!(renderer("RenderDragon").unwrap(), 1);
        assert_eq!(skin("Alex").unwrap(), "alex");
    }

    /// 认不出来的值必须报错，不能静默回退成默认值
    #[test]
    fn unknown_values_are_rejected() {
        assert!(game_mode("hardcore").is_err());
        assert!(difficulty("4").is_err());
        assert!(difficulty("999").is_err());
        assert!(permission("0").is_err());
        assert!(world_type("3").is_err());
        assert!(renderer("2").is_err());
        assert!(skin("creeper").is_err());
        assert!(boolean("maybe").is_err());
    }

    #[test]
    fn booleans_accept_common_spellings() {
        for text in ["true", "1", "yes", "on", "是", "开"] {
            assert!(boolean(text).unwrap(), "{} 应解为 true", text);
        }
        for text in ["false", "0", "no", "off", "否", "关"] {
            assert!(!boolean(text).unwrap(), "{} 应解为 false", text);
        }
    }
}
