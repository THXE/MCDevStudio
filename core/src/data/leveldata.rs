//! Bedrock `level.dat` 的读写（NBT + 8 字节头）。
//!
//! 参考实现（MCStudioHelper）的做法：**世界参数写进 level.dat，而不是只写 cppconfig**。
//! 这是它能正常进世界而我们的方案崩溃的根本差异。
//!
//! 文件结构：
//! ```text
//! [4字节 小端 int  version]
//! [4字节 小端 int  nbt 长度]
//! [NBT 数据，小端]
//! ```

use crate::error::{AppError, AppResult};
use std::fs;
use std::path::Path;

/// 便携 NBT 值。只覆盖需要读写的类型，够用即可。
#[derive(Debug, Clone, PartialEq)]
pub enum Nbt {
    Byte(i8),
    Short(i16),
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    String(String),
    ByteArray(Vec<u8>),
    List(Vec<Nbt>),
    Compound(Vec<(String, Nbt)>),
    IntArray(Vec<i32>),
}

impl Nbt {
    pub fn get(&self, key: &str) -> Option<&Nbt> {
        match self {
            Nbt::Compound(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_long(&self) -> Option<i64> {
        match self {
            Nbt::Long(v) => Some(*v),
            Nbt::Int(v) => Some(*v as i64),
            Nbt::Short(v) => Some(*v as i64),
            Nbt::Byte(v) => Some(*v as i64),
            _ => None,
        }
    }

    pub fn as_i32(&self) -> Option<i32> {
        self.as_long().map(|v| v as i32)
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Nbt::String(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Nbt::Byte(v) => Some(*v != 0),
            _ => None,
        }
    }

    /// 设置 / 覆盖 compound 里的一个键
    pub fn set(&mut self, key: &str, value: Nbt) {
        if let Nbt::Compound(entries) = self {
            if let Some(slot) = entries.iter_mut().find(|(k, _)| k == key) {
                slot.1 = value;
            } else {
                entries.push((key.to_string(), value));
            }
        }
    }
}

const TAG_END: u8 = 0;
const TAG_BYTE: u8 = 1;
const TAG_SHORT: u8 = 2;
const TAG_INT: u8 = 3;
const TAG_LONG: u8 = 4;
const TAG_FLOAT: u8 = 5;
const TAG_DOUBLE: u8 = 6;
const TAG_BYTE_ARRAY: u8 = 7;
const TAG_STRING: u8 = 8;
const TAG_LIST: u8 = 9;
const TAG_COMPOUND: u8 = 10;
const TAG_INT_ARRAY: u8 = 11;

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn u8(&mut self) -> AppResult<u8> {
        let b = *self
            .data
            .get(self.pos)
            .ok_or_else(|| AppError::internal("NBT 数据越界"))?;
        self.pos += 1;
        Ok(b)
    }

    fn i16(&mut self) -> AppResult<i16> {
        let bytes = self.take(2)?;
        Ok(i16::from_le_bytes([bytes[0], bytes[1]]))
    }

    fn i32(&mut self) -> AppResult<i32> {
        let b = self.take(4)?;
        Ok(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn i64(&mut self) -> AppResult<i64> {
        let b = self.take(8)?;
        Ok(i64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
    }

    fn f32(&mut self) -> AppResult<f32> {
        Ok(f32::from_bits(self.i32()? as u32))
    }

    fn f64(&mut self) -> AppResult<f64> {
        Ok(f64::from_bits(self.i64()? as u64))
    }

    fn take(&mut self, n: usize) -> AppResult<&'a [u8]> {
        if self.pos + n > self.data.len() {
            return Err(AppError::internal("NBT 数据越界"));
        }
        let slice = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(slice)
    }

    fn string(&mut self) -> AppResult<String> {
        let len = self.i16()? as usize;
        let bytes = self.take(len)?;
        Ok(String::from_utf8_lossy(bytes).to_string())
    }

    /// 读 named tag：类型 + 名称 + 值
    fn named(&mut self) -> AppResult<(String, Nbt)> {
        let tag_type = self.u8()?;
        if tag_type == TAG_END {
            return Ok((String::new(), Nbt::Byte(0)));
        }
        let name = self.string()?;
        let value = self.payload(tag_type)?;
        Ok((name, value))
    }

    fn payload(&mut self, tag_type: u8) -> AppResult<Nbt> {
        match tag_type {
            TAG_BYTE => Ok(Nbt::Byte(self.u8()? as i8)),
            TAG_SHORT => Ok(Nbt::Short(self.i16()?)),
            TAG_INT => Ok(Nbt::Int(self.i32()?)),
            TAG_LONG => Ok(Nbt::Long(self.i64()?)),
            TAG_FLOAT => Ok(Nbt::Float(self.f32()?)),
            TAG_DOUBLE => Ok(Nbt::Double(self.f64()?)),
            TAG_BYTE_ARRAY => {
                let len = self.i32()? as usize;
                Ok(Nbt::ByteArray(self.take(len)?.to_vec()))
            }
            TAG_STRING => Ok(Nbt::String(self.string()?)),
            TAG_LIST => {
                let elem_type = self.u8()?;
                let len = self.i32()? as usize;
                let mut items = Vec::with_capacity(len.min(4096));
                for _ in 0..len {
                    items.push(self.payload(elem_type)?);
                }
                Ok(Nbt::List(items))
            }
            TAG_COMPOUND => {
                let mut entries = Vec::new();
                loop {
                    let tag_type = self.u8()?;
                    if tag_type == TAG_END {
                        break;
                    }
                    let name = self.string()?;
                    let value = self.payload(tag_type)?;
                    entries.push((name, value));
                }
                Ok(Nbt::Compound(entries))
            }
            TAG_INT_ARRAY => {
                let len = self.i32()? as usize;
                let mut items = Vec::with_capacity(len.min(4096));
                for _ in 0..len {
                    items.push(self.i32()?);
                }
                Ok(Nbt::IntArray(items))
            }
            other => Err(AppError::internal(format!(
                "不支持的 NBT 类型：{}",
                other
            ))),
        }
    }
}

fn write_string(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    let len = bytes.len().min(u16::MAX as usize) as u16;
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(&bytes[..len as usize]);
}

fn type_of(value: &Nbt) -> u8 {
    match value {
        Nbt::Byte(_) => TAG_BYTE,
        Nbt::Short(_) => TAG_SHORT,
        Nbt::Int(_) => TAG_INT,
        Nbt::Long(_) => TAG_LONG,
        Nbt::Float(_) => TAG_FLOAT,
        Nbt::Double(_) => TAG_DOUBLE,
        Nbt::ByteArray(_) => TAG_BYTE_ARRAY,
        Nbt::String(_) => TAG_STRING,
        Nbt::List(_) => TAG_LIST,
        Nbt::Compound(_) => TAG_COMPOUND,
        Nbt::IntArray(_) => TAG_INT_ARRAY,
    }
}

fn write_payload(out: &mut Vec<u8>, value: &Nbt) {
    match value {
        Nbt::Byte(v) => out.push(*v as u8),
        Nbt::Short(v) => out.extend_from_slice(&v.to_le_bytes()),
        Nbt::Int(v) => out.extend_from_slice(&v.to_le_bytes()),
        Nbt::Long(v) => out.extend_from_slice(&v.to_le_bytes()),
        Nbt::Float(v) => out.extend_from_slice(&v.to_bits().to_le_bytes()),
        Nbt::Double(v) => out.extend_from_slice(&v.to_bits().to_le_bytes()),
        Nbt::ByteArray(v) => {
            out.extend_from_slice(&(v.len() as i32).to_le_bytes());
            out.extend_from_slice(v);
        }
        Nbt::String(s) => write_string(out, s),
        Nbt::List(items) => {
            let elem = items.first().map(type_of).unwrap_or(TAG_END);
            out.push(elem);
            out.extend_from_slice(&(items.len() as i32).to_le_bytes());
            for item in items {
                write_payload(out, item);
            }
        }
        Nbt::Compound(entries) => {
            for (name, child) in entries {
                out.push(type_of(child));
                write_string(out, name);
                write_payload(out, child);
            }
            out.push(TAG_END);
        }
        Nbt::IntArray(items) => {
            out.extend_from_slice(&(items.len() as i32).to_le_bytes());
            for item in items {
                out.extend_from_slice(&item.to_le_bytes());
            }
        }
    }
}

/// 读出的 level.dat：版本号 + 根 compound
pub struct LevelData {
    pub version: i32,
    pub root: Nbt,
}

/// 读取 level.dat（跳过 8 字节头）
pub fn read(path: &Path) -> AppResult<LevelData> {
    let bytes = fs::read(path)?;
    if bytes.len() < 9 {
        return Err(AppError::internal("level.dat 过短，不是有效存档"));
    }

    let version = i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    // bytes[4..8] 是 NBT 长度，解析时按实际数据走，避免长度字段不准时误判

    let mut reader = Reader::new(&bytes[8..]);
    let _tag_type = reader.u8()?; // 根标签通常是 TAG_Compound
    let _name = reader.string()?;
    let root = reader.payload(TAG_COMPOUND)?;

    Ok(LevelData { version, root })
}

/// 写回 level.dat（8 字节头 + NBT）
pub fn write(path: &Path, level: &LevelData) -> AppResult<()> {
    let mut payload = Vec::new();
    payload.push(TAG_COMPOUND);
    write_string(&mut payload, "");
    write_payload(&mut payload, &level.root);

    let mut out = Vec::with_capacity(payload.len() + 8);
    out.extend_from_slice(&level.version.to_le_bytes());
    out.extend_from_slice(&(payload.len() as i32).to_le_bytes());
    out.extend_from_slice(&payload);

    if let Some(parent) = path.parent() {
        crate::data::config::ensure_dir(parent)?;
    }
    // 原子写：临时文件 + rename，避免写中断损坏用户存档
    crate::io::atomic_io::write_bytes_atomic(path, &out)?;
    Ok(())
}

/// 世界参数：写进 level.dat 的那几项
pub struct WorldSettings {
    pub name: String,
    pub seed: i64,
    pub game_type: i32,
    pub generator: i32,
    pub cheats: bool,
    pub keep_inventory: bool,
    pub daylight_cycle: bool,
    pub weather_cycle: bool,
    /// 难度：0 和平 / 1 简单 / 2 普通 / 3 困难
    pub difficulty: i32,
    /// 默认权限等级：1 成员 / 2 访客 / 3 操作员 / 4 自定义
    pub permission_level: i32,
    /// 初始是否携带地图
    pub start_with_map: bool,
    /// 是否开启初始奖励箱
    pub bonus_chest: bool,
}

/// 把设置写进 level.dat。
///
/// 键名以**游戏自己生成的 level.dat 实测为准**（不是猜的）：
///
/// | 键 | 类型 | 说明 |
/// | --- | --- | --- |
/// | `LevelName` | String | 存档显示名 |
/// | `RandomSeed` | Long | 世界种子 |
/// | `GameType` | Int | 1 创造 / 0 生存 |
/// | `Generator` | Int | 1 无限 / 2 超平坦 |
/// | `Difficulty` | Int | 0 和平 / 1 简单 / 2 普通 / 3 困难 |
/// | `playerPermissionsLevel` | Int | 1 成员 / 2 访客 / 3 操作员 / 4 自定义 |
/// | `startWithMapEnabled` | Byte | 初始携带地图 |
/// | `bonusChestEnabled` | Byte | 初始奖励箱 |
/// | `cheatsEnabled` | Byte | 作弊总开关 |
/// | `keepInventory` / `dodaylightcycle` / `doweathercycle` | Byte | 全小写键与游戏内部命名一致 |
pub fn apply_settings(path: &Path, settings: &WorldSettings) -> AppResult<()> {
    let mut level = read(path)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    level.root.set("LastPlayed", Nbt::Long(now));
    level.root.set("LevelName", Nbt::String(settings.name.clone()));
    level.root.set("RandomSeed", Nbt::Long(settings.seed));
    level.root.set("GameType", Nbt::Int(settings.game_type));
    level.root.set("Generator", Nbt::Int(settings.generator));
    level.root.set("Difficulty", Nbt::Int(settings.difficulty));
    level.root.set(
        "playerPermissionsLevel",
        Nbt::Int(settings.permission_level),
    );
    level.root.set(
        "startWithMapEnabled",
        Nbt::Byte(settings.start_with_map as i8),
    );
    level.root.set("bonusChestEnabled", Nbt::Byte(settings.bonus_chest as i8));
    level.root.set("cheatsEnabled", Nbt::Byte(settings.cheats as i8));
    level.root.set("keepInventory", Nbt::Byte(settings.keep_inventory as i8));
    level.root.set("dodaylightcycle", Nbt::Byte(settings.daylight_cycle as i8));
    level.root.set("doweathercycle", Nbt::Byte(settings.weather_cycle as i8));

    write(path, &level)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_root() -> Nbt {
        Nbt::Compound(vec![
            ("LevelName".to_string(), Nbt::String("旧名字".into())),
            ("GameType".to_string(), Nbt::Int(0)),
            ("ListTest".to_string(), Nbt::List(vec![Nbt::Int(1), Nbt::Int(2)])),
        ])
    }

    #[test]
    fn roundtrip_preserves_values() {
        let dir = std::env::temp_dir().join("mcdev_nbt_test");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("level.dat");

        let level = LevelData {
            version: 10,
            root: sample_root(),
        };
        write(&path, &level).expect("写入失败");

        let back = read(&path).expect("读取失败");
        assert_eq!(back.version, 10);
        assert_eq!(back.root.get("LevelName").and_then(Nbt::as_str), Some("旧名字"));
        assert_eq!(back.root.get("GameType").and_then(Nbt::as_i32), Some(0));
        assert_eq!(
            back.root.get("ListTest"),
            Some(&Nbt::List(vec![Nbt::Int(1), Nbt::Int(2)]))
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_settings_overwrites_and_keeps_others() {
        let dir = std::env::temp_dir().join("mcdev_nbt_test2");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("level.dat");

        write(
            &path,
            &LevelData {
                version: 10,
                root: sample_root(),
            },
        )
        .expect("写入失败");

        apply_settings(
            &path,
            &WorldSettings {
                name: "新世界".into(),
                seed: 12345,
                game_type: 1,
                generator: 2,
                cheats: true,
                keep_inventory: false,
                daylight_cycle: true,
                weather_cycle: false,
                difficulty: 3,
                permission_level: 2,
                start_with_map: true,
                bonus_chest: true,
            },
        )
        .expect("应用设置失败");

        let back = read(&path).expect("读取失败");
        assert_eq!(back.root.get("LevelName").and_then(Nbt::as_str), Some("新世界"));
        assert_eq!(back.root.get("RandomSeed").and_then(Nbt::as_long), Some(12345));
        assert_eq!(back.root.get("GameType").and_then(Nbt::as_i32), Some(1));
        assert_eq!(back.root.get("Generator").and_then(Nbt::as_i32), Some(2));
        assert_eq!(back.root.get("cheatsEnabled").and_then(Nbt::as_bool), Some(true));
        assert_eq!(
            back.root.get("keepInventory").and_then(Nbt::as_bool),
            Some(false)
        );

        // PRD 7.2 的四个字段：键名对齐游戏自己生成的 level.dat
        assert_eq!(back.root.get("Difficulty").and_then(Nbt::as_i32), Some(3));
        assert_eq!(
            back.root.get("playerPermissionsLevel").and_then(Nbt::as_i32),
            Some(2)
        );
        assert_eq!(
            back.root.get("startWithMapEnabled").and_then(Nbt::as_bool),
            Some(true)
        );
        assert_eq!(
            back.root.get("bonusChestEnabled").and_then(Nbt::as_bool),
            Some(true)
        );

        // 原有未知字段必须保留
        assert_eq!(
            back.root.get("ListTest"),
            Some(&Nbt::List(vec![Nbt::Int(1), Nbt::Int(2)]))
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
