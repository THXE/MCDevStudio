//! MD5 摘要（零依赖实现）。
//!
//! 从 `launch.rs` 迁移到公共位置：房间令牌（`base64(md5(token))`）要用，
//! 安装校验（逐文件与 patch 清单比对）也要用，放两份迟早会漂移。
//!
//! 相比原来的整块 `md5(&[u8])`，这里额外提供增量接口 `Md5::update`：
//! 游戏目录里上百 MB 的文件不能一次读进内存，只能分块喂。

/// MD5 轮常量（左移位数）
const S: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
    14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15,
    21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/// MD5 正弦表（`floor(abs(sin(i+1)) * 2^32)`）
const K: [u32; 64] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

/// 初始链接变量（RFC 1321）
const INIT: [u32; 4] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];

/// MD5 上下文：可分多次 `update`，最后 `finish`。
#[derive(Clone)]
pub struct Md5 {
    state: [u32; 4],
    /// 未满 64 字节的尾巴
    block: [u8; 64],
    buffered: usize,
    /// 已喂入的字节数（用于末尾写长度）
    length: u64,
}

impl Default for Md5 {
    fn default() -> Self {
        Self::new()
    }
}

impl Md5 {
    pub fn new() -> Self {
        Self {
            state: INIT,
            block: [0u8; 64],
            buffered: 0,
            length: 0,
        }
    }

    /// 喂一段数据。可任意次调用，顺序拼接。
    pub fn update(&mut self, mut data: &[u8]) {
        self.length = self.length.wrapping_add(data.len() as u64);

        // 先把上次剩下的尾巴补齐
        if self.buffered > 0 {
            let need = 64 - self.buffered;
            let take = need.min(data.len());
            self.block[self.buffered..self.buffered + take].copy_from_slice(&data[..take]);
            self.buffered += take;
            data = &data[take..];
            if self.buffered == 64 {
                let block = self.block;
                Self::process(&mut self.state, &block);
                self.buffered = 0;
            }
        }

        // 数据已用尽：尾巴还在 block 里等下次，不能往下走——
        // 下面的 `self.buffered = rest.len()` 会把它清零。
        if data.is_empty() {
            return;
        }

        // 整块直接算，不留拷贝
        let mut chunks = data.chunks_exact(64);
        for chunk in &mut chunks {
            let block: &[u8; 64] = chunk.try_into().expect("chunks_exact(64) 必然整 64 字节");
            Self::process(&mut self.state, block);
        }

        // 余数留到下次
        let rest = chunks.remainder();
        self.block[..rest.len()].copy_from_slice(rest);
        self.buffered = rest.len();
    }

    /// 收尾并返回 16 字节摘要。
    ///
    /// 用 `update` 喂补位与长度会让 `self.length` 继续累加，但这里消费 `self`
    /// 且在取完 `bit_len` 之后才补位，副作用不影响结果；`Md5` 有 `Clone`，
    /// 将来若要「clone 后继续喂数据」需注意这条累加语义。
    pub fn finish(mut self) -> [u8; 16] {
        // 长度必须在补位前取，补位本身会改变 length
        let bit_len = self.length.wrapping_mul(8);

        // 0x80 + 若干 0，直到凑成 56 mod 64
        let mut pad = [0u8; 64];
        pad[0] = 0x80;
        let pad_len = if self.buffered < 56 {
            56 - self.buffered
        } else {
            120 - self.buffered
        };
        self.update(&pad[..pad_len]);
        self.update(&bit_len.to_le_bytes());

        let mut out = [0u8; 16];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_le_bytes());
        }
        out
    }

    /// 单个 512 位分组的压缩函数
    fn process(state: &mut [u32; 4], block: &[u8; 64]) {
        let mut m = [0u32; 16];
        for (i, slot) in m.iter_mut().enumerate() {
            *slot = u32::from_le_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }

        let (mut a, mut b, mut c, mut d) = (state[0], state[1], state[2], state[3]);

        for i in 0..64 {
            let (f, g) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let tmp = d;
            d = c;
            c = b;
            let sum = a.wrapping_add(f).wrapping_add(K[i]).wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(S[i]));
            a = tmp;
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
    }
}

/// 一次性算一段内存的摘要。
///
/// 生产路径用增量接口 [`Md5`] 边读边算；本函数仅单测与便捷场景使用。
#[cfg(test)]
pub fn md5(data: &[u8]) -> [u8; 16] {
    let mut hasher = Md5::new();
    hasher.update(data);
    hasher.finish()
}

/// 摘要转小写 hex（patch 清单里用的就是这种形式）。
pub fn to_hex(digest: &[u8; 16]) -> String {
    let mut out = String::with_capacity(32);
    for byte in digest {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(data: &[u8]) -> String {
        to_hex(&md5(data))
    }

    #[test]
    fn matches_known_vectors() {
        let cases = [
            ("", "d41d8cd98f00b204e9800998ecf8427e"),
            ("a", "0cc175b9c0f1b6a831c399e269772661"),
            ("abc", "900150983cd24fb0d6963f7d28e17f72"),
            ("message digest", "f96b697d7cb7938d525a2f31aaf161d0"),
        ];
        for (input, expected) in cases {
            assert_eq!(hex(input.as_bytes()), expected, "输入 {:?}", input);
        }
    }

    /// 分段喂入与一次性喂入必须等价（增量实现的核心性质）
    #[test]
    fn incremental_matches_one_shot() {
        let data: Vec<u8> = (0u8..=255).cycle().take(1000).collect();
        let expected = hex(&data);

        for chunk_size in [1usize, 3, 63, 64, 65, 127, 500] {
            let mut hasher = Md5::new();
            for chunk in data.chunks(chunk_size) {
                hasher.update(chunk);
            }
            assert_eq!(to_hex(&hasher.finish()), expected, "分块 {}", chunk_size);
        }
    }

    #[test]
    fn hex_is_lowercase_32_chars() {
        let text = hex(b"mcdev");
        assert_eq!(text.len(), 32);
        assert!(text.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    }
}
