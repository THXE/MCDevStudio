//! 纯 Rust 的 store 模式 zip 写入（导出功能专用，独立模块）。
//!
//! **为什么自己写而不引依赖**：仓库是零 C 依赖设计、构建环境完全断网，
//! 不能加 `zip`/`flate2` 之类的 crate。导出只需要「把文件原样装进容器」，
//! 用 store（method 0，不压缩）就够——要压缩就得实现 DEFLATE，那是纯 Rust
//! 手写几十倍于本模块的代码量，收益（体积）远小于风险。
//!
//! 只实现写：中央目录 + EOCD 一次落盘；不实现读、不实现 ZIP64
//! （导出物不会超 4GB / 65535 条目，超出时明确报错而不是写出坏包）。
//!
//! 取消：文件循环里在**安全点**检查 `Arc<AtomicBool>`——一个条目一旦开始写头部
//! 就必须写完，否则中央目录与本地头会不一致；所以取消只在「条目之间」生效。

use crate::error::{AppError, AppResult};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

/// store 模式（不压缩）
const METHOD_STORE: u16 = 0;

/// 「通用用途标志位」第 11 位：文件名为 UTF-8。
///
/// 位 3（data descriptor）不用：我们先把大小算好再写本地头（见 `add_file`）。
const FLAG_UTF8: u16 = 0x0800;

/// 本地文件头签名
const SIG_LOCAL: u32 = 0x0403_4b50;
/// 中央目录条目签名
const SIG_CENTRAL: u32 = 0x0201_4b50;
/// EOCD（中央目录结束）签名
const SIG_EOCD: u32 = 0x0605_4b50;

/// Windows/DOS 属性：目录位
const DOS_DIR: u32 = 0x10;

/// EOCD 里的条目数上限；超过就得 ZIP64，我们明确拒绝而不是写坏包
const MAX_ENTRIES: usize = u16::MAX as usize;
/// 单个条目与整个包的 4GB 上限（同上，不实现 ZIP64）
const MAX_SIZE: u64 = u32::MAX as u64;

/// 一个已写入条目的中央目录记录（先攒着，最后一次性写）
struct Entry {
    name: String,
    crc: u32,
    size: u32,
    offset: u32,
    is_dir: bool,
}

/// 写 zip 的句柄。
///
/// 用法：`new` → 若干次 `add_dir` / `add_file` → `finish`。
/// 中途取消或出错时调用方直接丢掉它并删除输出文件（本模块不负责清理）。
pub struct ZipWriter {
    writer: BufWriter<File>,
    entries: Vec<Entry>,
    offset: u64,
    cancelled: Option<Arc<AtomicBool>>,
    /// 已写入字节总量（供 export.done 的 bytes 字段）
    bytes: AtomicU64,
}

impl ZipWriter {
    /// 创建并截断输出文件。
    pub fn create(path: &Path) -> AppResult<Self> {
        let file = File::create(path).map_err(|err| {
            AppError::io(format!("无法创建压缩包（{}）：{}", err, path.display()))
        })?;
        Ok(Self {
            writer: BufWriter::new(file),
            entries: Vec::new(),
            offset: 0,
            cancelled: None,
            bytes: AtomicU64::new(0),
        })
    }

    /// 挂上取消标志：`add_file` / `add_dir` 的入口处检查。
    pub fn with_cancel(mut self, flag: Arc<AtomicBool>) -> Self {
        self.cancelled = Some(flag);
        self
    }

    /// 是否已被要求取消
    pub fn is_cancelled(&self) -> bool {
        self.cancelled
            .as_ref()
            .map(|flag| flag.load(Ordering::Relaxed))
            .unwrap_or(false)
    }

    /// 已写入条目数
    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    /// 已写入字节数（文件数据部分）
    pub fn data_bytes(&self) -> u64 {
        self.bytes.load(Ordering::Relaxed)
    }

    /// 写一个目录条目。名字以 `/` 结尾（zip 惯例，解压器据此识别目录）。
    pub fn add_dir(&mut self, name: &str) -> AppResult<()> {
        let normalized = normalize_entry_name(name, true);
        if normalized.is_empty() {
            return Ok(());
        }
        self.write_entry(&normalized, &[], true)
    }

    /// 写一个文件条目：内容从 `source` 一次性读入。
    ///
    /// 先把整个文件读进内存是有意的：store 模式要先知道 CRC 与大小才能写本地头，
    /// 而「读两遍」（先算 CRC 再写）在文件可能变化时会写出一致性问题。
    /// 游戏包里的文件都是 MB 级以内，内存峰值可接受。
    pub fn add_file(&mut self, name: &str, source: &Path) -> AppResult<()> {
        if self.is_cancelled() {
            return Err(AppError::new(
                crate::error::ErrorKind::Internal,
                "导出已取消",
            ));
        }

        let data = std::fs::read(source).map_err(|err| {
            AppError::io(format!("读取文件失败（{}）：{}", err, source.display()))
        })?;

        let normalized = normalize_entry_name(name, false);
        if normalized.is_empty() {
            return Err(AppError::invalid("压缩包内的文件路径为空"));
        }
        self.write_entry(&normalized, &data, false)
    }

    /// 直接写一段内存内容（生成 `world_*_packs.json` 用）
    pub fn add_bytes(&mut self, name: &str, data: &[u8]) -> AppResult<()> {
        if self.is_cancelled() {
            return Err(AppError::new(
                crate::error::ErrorKind::Internal,
                "导出已取消",
            ));
        }
        let normalized = normalize_entry_name(name, false);
        if normalized.is_empty() {
            return Err(AppError::invalid("压缩包内的文件路径为空"));
        }
        self.write_entry(&normalized, data, false)
    }

    /// 写中央目录 + EOCD 并落盘。**调用后本句柄不可再用。**
    pub fn finish(mut self) -> AppResult<ZipSummary> {
        let central_offset = self.offset;

        // 先把要拼的字节攒进 Vec 再一次性写：`write_raw` 要可变借用 self，
        // 而遍历 `self.entries` 是不可变借用，直接在循环里调会冲突。
        let mut central = Vec::new();
        for entry in &self.entries {
            let name_bytes = entry.name.as_bytes();
            central.extend_from_slice(&SIG_CENTRAL.to_le_bytes());
            central.extend_from_slice(&0x0314u16.to_le_bytes()); // 版本 made by（3 = Unix，0x14 = 2.0）
            central.extend_from_slice(&20u16.to_le_bytes()); // 版本 needed
            central.extend_from_slice(&FLAG_UTF8.to_le_bytes());
            central.extend_from_slice(&METHOD_STORE.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes()); // 修改时间
            central.extend_from_slice(&0u16.to_le_bytes()); // 修改日期
            central.extend_from_slice(&entry.crc.to_le_bytes());
            central.extend_from_slice(&entry.size.to_le_bytes());
            central.extend_from_slice(&entry.size.to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes()); // extra 长度
            central.extend_from_slice(&0u16.to_le_bytes()); // comment 长度
            central.extend_from_slice(&0u16.to_le_bytes()); // 磁盘号
            central.extend_from_slice(&0u16.to_le_bytes()); // 内部属性
            let external = if entry.is_dir { DOS_DIR } else { 0 };
            central.extend_from_slice(&external.to_le_bytes());
            central.extend_from_slice(&entry.offset.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }

        let count = self.entries.len() as u16;
        let central_size = central.len() as u32;

        self.write_raw(&central)?;

        let mut tail = Vec::new();
        tail.extend_from_slice(&SIG_EOCD.to_le_bytes());
        tail.extend_from_slice(&0u16.to_le_bytes()); // 本磁盘号
        tail.extend_from_slice(&0u16.to_le_bytes()); // 中央目录起始磁盘
        tail.extend_from_slice(&count.to_le_bytes()); // 本磁盘条目数
        tail.extend_from_slice(&count.to_le_bytes()); // 总条目数
        tail.extend_from_slice(&central_size.to_le_bytes());
        tail.extend_from_slice(&(central_offset as u32).to_le_bytes());
        tail.extend_from_slice(&0u16.to_le_bytes()); // 注释长度
        self.write_raw(&tail)?;

        self.writer
            .flush()
            .map_err(|err| AppError::io(format!("写入压缩包失败（{}）", err)))?;

        Ok(ZipSummary {
            entries: self.entries.len(),
            bytes: self.bytes.load(Ordering::Relaxed),
        })
    }

    /// 写一条条目（本地头 + 数据 + 攒中央目录记录）
    fn write_entry(&mut self, name: &str, data: &[u8], is_dir: bool) -> AppResult<()> {
        if self.entries.len() >= MAX_ENTRIES {
            return Err(AppError::invalid(format!(
                "导出条目超过 {} 个，无法打包",
                MAX_ENTRIES
            )));
        }

        let size = data.len() as u64;
        if size > MAX_SIZE || self.offset > MAX_SIZE {
            return Err(AppError::invalid("导出内容超过 4GB，无法打包"));
        }

        let name_bytes = name.as_bytes();
        if name_bytes.len() > u16::MAX as usize {
            return Err(AppError::invalid(format!("压缩包内路径过长：{}", name)));
        }

        // 目录条目不写数据，CRC 为 0（与主流实现一致）
        let crc = if is_dir { 0 } else { crc32(data) };
        let offset = self.offset as u32;

        self.write_raw(&SIG_LOCAL.to_le_bytes())?;
        self.write_raw(&20u16.to_le_bytes())?; // 解压所需版本 2.0
        self.write_raw(&FLAG_UTF8.to_le_bytes())?;
        self.write_raw(&METHOD_STORE.to_le_bytes())?;
        self.write_raw(&0u16.to_le_bytes())?; // 修改时间
        self.write_raw(&0u16.to_le_bytes())?; // 修改日期
        self.write_raw(&crc.to_le_bytes())?;
        self.write_raw(&(size as u32).to_le_bytes())?;
        self.write_raw(&(size as u32).to_le_bytes())?;
        self.write_raw(&(name_bytes.len() as u16).to_le_bytes())?;
        self.write_raw(&0u16.to_le_bytes())?; // extra 长度
        self.write_raw(name_bytes)?;
        if !data.is_empty() {
            self.write_raw(data)?;
            self.bytes.fetch_add(size, Ordering::Relaxed);
        }

        self.entries.push(Entry {
            name: name.to_string(),
            crc,
            size: size as u32,
            offset,
            is_dir,
        });

        Ok(())
    }

    fn write_raw(&mut self, bytes: &[u8]) -> AppResult<()> {
        self.writer
            .write_all(bytes)
            .map_err(|err| AppError::io(format!("写入压缩包失败（{}）", err)))?;
        self.offset += bytes.len() as u64;
        Ok(())
    }
}

/// 打包结果摘要（供 `export.done` 通知）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZipSummary {
    pub entries: usize,
    pub bytes: u64,
}

/// 条目名归一：`\` → `/`，去掉前导 `/` 与 `./`，目录补尾 `/`。
///
/// zip 规范里路径分隔符恒为 `/`；Windows 上遍历拿到的是 `\`，
/// 直接写进去会让部分解压器把整个路径当成一个文件名。
fn normalize_entry_name(name: &str, is_dir: bool) -> String {
    let unified = name.replace('\\', "/");
    let trimmed = unified.trim_matches('/');
    let trimmed = trimmed.strip_prefix("./").unwrap_or(trimmed);
    let trimmed = trimmed.trim_end_matches('/');

    if trimmed.is_empty() {
        return String::new();
    }
    if is_dir {
        format!("{}/", trimmed)
    } else {
        trimmed.to_string()
    }
}

/// CRC32（IEEE 802.3，反射式，poly 0xEDB88320）。
///
/// 校验向量：`crc32(b"123456789") == 0xCBF43926`。
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for byte in data {
        crc ^= *byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mcdev_zip_{}", tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /* ── CRC32 已知向量 ── */

    #[test]
    fn crc32_known_vectors() {
        // 契约指定的向量
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        // 其它标准向量，防止「只对特定输入碰巧正确」
        assert_eq!(crc32(b""), 0x0000_0000);
        assert_eq!(crc32(b"a"), 0xE8B7_BE43);
        assert_eq!(
            crc32(b"The quick brown fox jumps over the lazy dog"),
            0x414F_A339
        );
    }

    /* ── 结构：本地头/中央目录/EOCD ── */

    #[test]
    fn empty_zip_has_only_eocd() {
        let dir = temp_dir("empty");
        let path = dir.join("empty.zip");
        let summary = ZipWriter::create(&path).unwrap().finish().unwrap();
        assert_eq!(summary.entries, 0);

        let bytes = fs::read(&path).unwrap();
        assert_eq!(bytes.len(), 22, "空包只有一个 EOCD 记录");
        assert_eq!(&bytes[..4], &SIG_EOCD.to_le_bytes());
        // 条目数两处都为 0
        assert_eq!(u16::from_le_bytes([bytes[10], bytes[11]]), 0);
        assert_eq!(u16::from_le_bytes([bytes[8], bytes[9]]), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_file_entry_with_store_method() {
        let dir = temp_dir("onefile");
        let source = dir.join("a.txt");
        fs::write(&source, b"hello zip").unwrap();
        let path = dir.join("one.zip");

        let summary = ZipWriter::create(&path)
            .unwrap()
            .tap_add_file("a.txt", &source)
            .finish()
            .unwrap();
        assert_eq!(summary.entries, 1);
        assert_eq!(summary.bytes, 9);

        let bytes = fs::read(&path).unwrap();
        // 本地文件头
        assert_eq!(&bytes[..4], &SIG_LOCAL.to_le_bytes());
        // 压缩方法 = 0（store）
        assert_eq!(u16::from_le_bytes([bytes[8], bytes[9]]), 0);
        // UTF-8 标志位
        assert_eq!(
            u16::from_le_bytes([bytes[6], bytes[7]]) & FLAG_UTF8,
            FLAG_UTF8
        );
        // CRC 与大小
        assert_eq!(
            u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]),
            crc32(b"hello zip")
        );
        assert_eq!(
            u32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]),
            9
        );
        // 内容原样在包里
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("hello zip"));
        // 末尾要有 EOCD
        assert_eq!(
            &bytes[bytes.len() - 22..bytes.len() - 18],
            &SIG_EOCD.to_le_bytes()
        );
        // 中央目录条目存在
        assert!(bytes.windows(4).any(|w| w == SIG_CENTRAL.to_le_bytes()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn directory_entries_end_with_slash() {
        let dir = temp_dir("dirs");
        let path = dir.join("dirs.zip");
        let summary = ZipWriter::create(&path)
            .unwrap()
            .tap_add_dir("db")
            .tap_add_dir("behavior_packs/my_pack")
            .finish()
            .unwrap();
        assert_eq!(summary.entries, 2);
        assert_eq!(summary.bytes, 0, "目录条目不占数据");

        let bytes = fs::read(&path).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("db/"), "目录名必须带尾斜杠");
        assert!(text.contains("behavior_packs/my_pack/"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn utf8_file_names_roundtrip() {
        let dir = temp_dir("utf8");
        let source = dir.join("a.txt");
        fs::write(&source, b"x").unwrap();
        let path = dir.join("utf8.zip");

        ZipWriter::create(&path)
            .unwrap()
            .tap_add_file("行为包/清单.json", &source)
            .finish()
            .unwrap();

        let bytes = fs::read(&path).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            text.contains("行为包/清单.json"),
            "UTF-8 文件名必须原样写入"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backslash_names_are_normalized_to_posix() {
        let dir = temp_dir("slash");
        let source = dir.join("a.txt");
        fs::write(&source, b"x").unwrap();
        let path = dir.join("slash.zip");

        ZipWriter::create(&path)
            .unwrap()
            .tap_add_file("bp\\data\\a.txt", &source)
            .finish()
            .unwrap();

        let bytes = fs::read(&path).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("bp/data/a.txt"));
        assert!(
            !text.contains("bp\\data\\a.txt"),
            "zip 内不得出现反斜杠路径"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /* ── 取消 ── */

    #[test]
    fn cancelled_flag_stops_further_entries() {
        let dir = temp_dir("cancel");
        let source = dir.join("a.txt");
        fs::write(&source, b"x").unwrap();
        let path = dir.join("cancel.zip");

        let flag = Arc::new(AtomicBool::new(false));
        let mut writer = ZipWriter::create(&path).unwrap().with_cancel(flag.clone());
        writer.add_file("a.txt", &source).unwrap();
        assert_eq!(writer.entry_count(), 1);

        flag.store(true, Ordering::Relaxed);
        let err = writer.add_file("b.txt", &source).unwrap_err();
        assert!(err.message.contains("取消"), "实际：{}", err.message);
        assert_eq!(writer.entry_count(), 1, "取消后不得再写条目");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn uncancelled_writer_signals_false() {
        let dir = temp_dir("nocancel");
        let path = dir.join("ok.zip");
        let writer = ZipWriter::create(&path).unwrap();
        assert!(!writer.is_cancelled(), "没挂标志时永不取消");
        let _ = fs::remove_dir_all(&dir);
    }

    /* ── 大小统计 ── */

    #[test]
    fn summary_accumulates_bytes_across_entries() {
        let dir = temp_dir("bytes");
        let a = dir.join("a.txt");
        let b = dir.join("b.txt");
        fs::write(&a, b"12345").unwrap();
        fs::write(&b, b"678").unwrap();
        let path = dir.join("two.zip");

        let summary = ZipWriter::create(&path)
            .unwrap()
            .tap_add_file("a.txt", &a)
            .tap_add_file("b.txt", &b)
            .finish()
            .unwrap();
        assert_eq!(summary.entries, 2);
        assert_eq!(summary.bytes, 8);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 测试链式调用的小助手：`add_file` 需要可变借用，直接链不起来
    trait TapAdd {
        fn tap_add_file(self, name: &str, source: &Path) -> Self;
        fn tap_add_dir(self, name: &str) -> Self;
    }

    impl TapAdd for ZipWriter {
        fn tap_add_file(mut self, name: &str, source: &Path) -> Self {
            self.add_file(name, source).unwrap();
            self
        }
        fn tap_add_dir(mut self, name: &str) -> Self {
            self.add_dir(name).unwrap();
            self
        }
    }
}
