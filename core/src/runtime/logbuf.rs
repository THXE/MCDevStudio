//! 日志缓冲：**按测试会话分桶**存储。
//!
//! 游戏进程的 stdout/stderr 由后台线程持续读取后写入这里，
//! 前端通过 `log.sessions` 列会话、`log.history` 分页拉取、`log.since` 增量追尾。
//!
//! 为什么必须持续读：管道缓冲区约 64KB，写满后游戏会阻塞在 write 上，
//! Windows 会把窗口判定为「未响应」。这是本模块存在的根本原因。
//!
//! **为什么按会话分桶**：早先这里是一个全局环形缓冲，所有会话的日志混在一条流里。
//! 日志窗一打开就全量拉取，几千行同时进 DOM 造成卡顿；而用户真正关心的通常只是
//! 「当前这次」或「上一次」的日志。分桶后每个会话独立成一条 seq 序列，前端可以
//! 只加载一个会话、按需分页，内存与 DOM 都能有界。
//!
//! 三个桶的概念：
//! - **会话桶**：一次 `test.start` 到 `test.stop`/游戏退出为一个会话；
//! - **最近结束会话**：新会话还没起、或有收尾 system 行（「游戏已退出」）时，
//!   这些行仍归到刚结束的那个会话里，而不是散落到别处；
//! - **游离桶**：进程启动后还没有过任何会话时（例如启动期错误、登录态提示）的行。
//!   用 [`LOOSE_SESSION_ID`] 这个 sentinel 表示，它不占会话 id 空间。

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

/// 每个会话桶最多保留的行数，超出丢弃最早的。
///
/// 沿用改造前的 2 万行：单会话极端情况下（一秒钟几十行的刷屏模组）
/// 这个量级已能覆盖一次完整测试，再大就纯粹是吃内存。
const MAX_LINES: usize = 20000;

/// 最多保留的会话桶数量（LRU）。
///
/// 内存约束依据：**数十 MB 量级，不是精确上界**。
///
/// 单行 `LogLine` 的结构体内联是 80 字节（`seq: u64` 8 + 三个 `String` 各 24），
/// 但三个 String 各自有独立堆分配：`time` 约 21 字符、`source` 6~7 字符、
/// `text` 典型 60~200 字符。加上分配器开销，**典型每行 180~330 字节**，
/// 刷屏长行（`text` 500+ 字符）可到 600 字节以上。
/// 8 桶 × 2 万行 → 典型约 30~50MB，长行刷屏最坏可到 ~80MB。
///
/// 之所以敢按这个量级设计：用户实际只会回看最近几次测试，
/// 「不看的会话不该继续占内存」是需求原话；超限就整桶丢弃（连同它的行），
/// 不保留任何摘要——宁可少一次回溯，也不要让软件常驻几十 MB 的死者日志。
const MAX_SESSIONS: usize = 8;

/// 游离桶的 sentinel 会话 id。真实会话 id 从 1 开始，所以 0 不会撞车。
pub const LOOSE_SESSION_ID: u64 = 0;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    /// **会话内**递增序号（不是全局序号）。不同会话的 seq 会重复，这是设计如此：
    /// 前端一次只看一个会话，比较 seq 时必须限定在同一会话内。
    pub seq: u64,
    pub time: String,
    pub source: String,
    pub text: String,
}

/// 会话元信息（对外序列化用，不含日志行本体）
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub id: u64,
    pub started_at: String,
    /// 会话已结束时为结束时刻，进行中为 None
    pub ended_at: Option<String>,
    pub project_id: String,
    pub game_id: String,
    pub line_count: usize,
}

struct SessionBucket {
    id: u64,
    started_at: String,
    ended_at: Option<String>,
    project_id: String,
    game_id: String,
    lines: VecDeque<LogLine>,
    /// 下一个可用 seq。用它而不是 `lines.len()` 算最新 seq：
    /// 环形溢出丢掉旧行后，行数会停在 2 万，但 seq 必须继续涨，
    /// 否则前端 `since(seq)` 会把已经见过的行当成新行重复拉。
    next_seq: u64,
}

struct Buffer {
    /// 会话桶，key 是会话 id
    sessions: HashMap<u64, SessionBucket>,
    /// 会话 id 按创建顺序（决定 LRU 淘汰顺序与列表顺序）
    order: Vec<u64>,
    next_id: u64,
    /// 当前活跃会话
    active: Option<u64>,
    /// 最近结束的会话（收尾 system 行的归属）
    latest_ended: Option<u64>,
    /// 游离桶：从未有过会话时的日志。
    ///
    /// 不记录开始时间：游离桶不进 `log.sessions`，前端空态只显示「无会话」占位，
    /// 没有任何消费方需要「启动期日志从几点开始」这个信息（记了也永远不会被读到）。
    loose_lines: VecDeque<LogLine>,
    loose_next_seq: u64,
}

impl Buffer {
    /// 用普通函数而不是 `const fn`：`HashMap::new()` 在常量上下文里不可用。
    /// 初始化只在静态首次访问时发生一次，没有性能顾虑。
    fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            order: Vec::new(),
            next_id: 1,
            active: None,
            latest_ended: None,
            loose_lines: VecDeque::new(),
            loose_next_seq: 1,
        }
    }

    /// 按会话 id 取桶（游离桶返回 None，由调用方单独处理）
    fn bucket(&self, id: u64) -> Option<&SessionBucket> {
        self.sessions.get(&id)
    }

    fn bucket_mut(&mut self, id: u64) -> Option<&mut SessionBucket> {
        self.sessions.get_mut(&id)
    }

    /// 追加一行到指定桶
    fn push_line(
        bucket_lines: &mut VecDeque<LogLine>,
        next_seq: &mut u64,
        source: &str,
        text: &str,
    ) {
        let seq = *next_seq;
        *next_seq += 1;

        bucket_lines.push_back(LogLine {
            seq,
            time: crate::domain::game::now_iso8601(),
            source: source.to_string(),
            text: text.to_string(),
        });

        while bucket_lines.len() > MAX_LINES {
            bucket_lines.pop_front();
        }
    }

    /// 记录一个新会话，返回其 id
    fn begin(&mut self, project_id: &str, game_id: &str) -> u64 {
        let id = self.next_id;
        self.next_id += 1;

        self.sessions.insert(
            id,
            SessionBucket {
                id,
                started_at: crate::domain::game::now_iso8601(),
                ended_at: None,
                project_id: project_id.to_string(),
                game_id: game_id.to_string(),
                lines: VecDeque::new(),
                next_seq: 1,
            },
        );
        self.order.push(id);
        self.active = Some(id);

        self.evict_old_sessions();
        id
    }

    /// 标记会话结束。**必须幂等**。
    ///
    /// `reap()` 会被 `test.status` / `is_running()` 高频触发，同一会话可能被
    /// 多次调用 `end_session`。重复调用既不能报错，也不能刷新 `ended_at`
    /// （那会让「会话何时结束」随时间漂移），更不能重复改 `latest_ended` 指向。
    fn end(&mut self, id: u64) {
        let Some(bucket) = self.bucket_mut(id) else {
            // 会话已被 LRU 回收：结束一个不存在的会话是无害的，直接返回
            if self.latest_ended == Some(id) {
                self.latest_ended = None;
            }
            return;
        };

        // 幂等守卫：已经结束过就到此为止
        if bucket.ended_at.is_some() {
            return;
        }
        bucket.ended_at = Some(crate::domain::game::now_iso8601());

        if self.active == Some(id) {
            self.active = None;
        }
        self.latest_ended = Some(id);
    }

    /// LRU：超过上限就整桶丢弃最旧的（连同它的 lines）。
    ///
    /// **活跃会话永不被淘汰**（定稿口径的硬约束）：即使它因为某种原因排到了
    /// 队首，也要跳过它去淘汰次旧的。正常路径下活跃会话一定是最新的，
    /// 但这里不依赖那个隐含前提——真被淘汰掉，正在跑的测试会突然「没有日志」。
    fn evict_old_sessions(&mut self) {
        while self.order.len() > MAX_SESSIONS {
            // 从旧到新找第一个不是活跃会话的桶
            let victim = self
                .order
                .iter()
                .copied()
                .find(|id| Some(*id) != self.active);
            let Some(victim) = victim else {
                // 只剩活跃会话（理论上 order.len() == 1），没什么可淘汰的
                break;
            };

            self.order.retain(|id| *id != victim);
            self.sessions.remove(&victim);

            if self.latest_ended == Some(victim) {
                // 收尾行归属不能指向已丢弃的桶：顺延到仍存在的最近结束会话，
                // 一个都没有就回落到游离桶（None 时 push 会走 loose 分支）。
                self.latest_ended = self.order.iter().rev().copied().find(|id| {
                    self.sessions
                        .get(id)
                        .map(|b| b.ended_at.is_some())
                        .unwrap_or(false)
                });
            }
        }
    }

    /// 默认会话：活跃 → 最近结束 → 游离桶
    fn resolve_default(&self) -> u64 {
        if let Some(id) = self.active {
            return id;
        }
        if let Some(id) = self.latest_ended {
            return id;
        }
        LOOSE_SESSION_ID
    }
}

static BUFFER: Mutex<Option<Buffer>> = Mutex::new(None);

/// 取全局缓冲，首次访问时惰性初始化。
///
/// 用 `Mutex<Option<Buffer>>` 而不是 `Mutex::new(Buffer::new())`：后者要求
/// `Buffer::new` 是 `const fn`，而 `HashMap::new()` 在常量上下文里不可用。
fn buffer_mutex() -> std::sync::MutexGuard<'static, Option<Buffer>> {
    let mut guard = BUFFER.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(Buffer::new());
    }
    guard
}

/* ────────────────────────────── 写入 ────────────────────────────── */

/// 追加一行日志。source 取值：stdout / stderr / tcp / file / system
///
/// 归属顺序：活跃会话 → 最近结束会话 → 游离桶。
/// 「最近结束会话」这一档是必需的：「日志通道连接已断开」「游戏已退出」这些收尾行
/// 是在 `end_session` 之后才产生的（日志服务器关停、进程回收都要打日志），
/// 没有它的话这些行会掉到游离桶里，用户切回刚才那个会话就看不到自己的收尾日志了。
pub fn push(source: &str, text: &str) {
    let mut guard = buffer_mutex();
    let Some(buffer) = guard.as_mut() else {
        return;
    };

    let target = buffer
        .active
        .or(buffer.latest_ended)
        .filter(|id| buffer.sessions.contains_key(id));

    match target {
        Some(id) => {
            if let Some(bucket) = buffer.bucket_mut(id) {
                let SessionBucket {
                    lines, next_seq, ..
                } = bucket;
                Buffer::push_line(lines, next_seq, source, text);
            }
        }
        None => {
            let Buffer {
                loose_lines,
                loose_next_seq,
                ..
            } = &mut *buffer;
            Buffer::push_line(loose_lines, loose_next_seq, source, text);
        }
    }
}

/// 开始一个新会话（在日志服务器启动**之前**调用，让「日志通道已监听」等
/// system 行落进新会话）。返回会话 id。
pub fn begin_session(project_id: &str, game_id: &str) -> u64 {
    let mut guard = buffer_mutex();
    let Some(buffer) = guard.as_mut() else {
        return LOOSE_SESSION_ID;
    };
    buffer.begin(project_id, game_id)
}

/// 结束会话：标记 ended_at，并把「收尾行归属」指向它。
pub fn end_session(id: u64) {
    if id == LOOSE_SESSION_ID {
        return;
    }
    let mut guard = buffer_mutex();
    if let Some(buffer) = guard.as_mut() {
        buffer.end(id);
    }
}

/* ────────────────────────────── 读取 ────────────────────────────── */

/// 默认会话 id：活跃 → 最近结束 → 游离桶 sentinel
pub fn resolve_default() -> u64 {
    let guard = buffer_mutex();
    guard
        .as_ref()
        .map(|b| b.resolve_default())
        .unwrap_or(LOOSE_SESSION_ID)
}

/// 会话列表（按创建顺序，最多 `MAX_SESSIONS` 条）。
///
/// 不含游离桶：它不是「一次测试的会话」，混进下拉框只会让用户困惑。
/// 从未跑过测试时返回空数组，此时默认会话是 [`LOOSE_SESSION_ID`]。
pub fn session_list() -> Vec<SessionMeta> {
    let guard = buffer_mutex();
    let Some(buffer) = guard.as_ref() else {
        return Vec::new();
    };

    buffer
        .order
        .iter()
        .filter_map(|id| buffer.bucket(*id))
        .map(|bucket| SessionMeta {
            id: bucket.id,
            started_at: bucket.started_at.clone(),
            ended_at: bucket.ended_at.clone(),
            project_id: bucket.project_id.clone(),
            game_id: bucket.game_id.clone(),
            line_count: bucket.lines.len(),
        })
        .collect()
}

/// 分页读取结果。
///
/// 用结构体而不是元组，是因为「会话还在不在」这个信息必须显式传给上层：
/// LRU 淘汰后 `history` 不能静默返回空列表——那与「这个会话确实一行都没有」
/// 无法区分，前端会以为清屏了，而实际是会话被回收了。
pub struct HistoryPage {
    pub lines: Vec<LogLine>,
    /// 该会话最新 seq（会话不存在时为 0）
    pub latest_seq: u64,
    /// 该会话**当前桶内**行数（环形淘汰后是现有行数，不是历史累计）
    pub total: usize,
    /// 会话桶是否仍存在。false 表示已被 LRU 回收，调用方应报可读错误。
    /// 游离桶永远存在，所以恒为 true。
    pub session_known: bool,
}

/// 分页取历史行（按 seq 升序），`offset` 是**当前桶内**的行索引。
///
/// `total` 是桶内现有行数（受环形上限约束），不是会话累计产生过的行数——
/// 前端用它算「还有没有更早/更新的页」。已经溢出丢弃的行无法再取，这是有意的
/// 内存约束；因此环形淘汰后 `total` 会变小，**一律以返回值为准**。
pub fn history(session_id: u64, offset: usize, limit: usize) -> HistoryPage {
    let guard = buffer_mutex();
    let Some(buffer) = guard.as_ref() else {
        return HistoryPage {
            lines: Vec::new(),
            latest_seq: 0,
            total: 0,
            session_known: false,
        };
    };

    let id = if session_id == LOOSE_SESSION_ID && buffer.loose_lines.is_empty() {
        // 调用方明确要游离桶（或默认解析到它）时，就该看游离桶；
        // 这里的空判断只是让「默认会话已经切到真实会话」时不会读到空游离桶。
        buffer.resolve_default()
    } else {
        session_id
    };

    if id == LOOSE_SESSION_ID {
        // 游离桶不参与 LRU，永远可读
        let latest = buffer.loose_next_seq.saturating_sub(1);
        let total = buffer.loose_lines.len();
        let lines = buffer
            .loose_lines
            .iter()
            .skip(offset)
            .take(limit)
            .cloned()
            .collect();
        return HistoryPage {
            lines,
            latest_seq: latest,
            total,
            session_known: true,
        };
    }

    let Some(bucket) = buffer.bucket(id) else {
        // 被 LRU 回收（或从来不存在）：显式告诉上层，不要伪装成空会话
        return HistoryPage {
            lines: Vec::new(),
            latest_seq: 0,
            total: 0,
            session_known: false,
        };
    };
    let latest = bucket.next_seq.saturating_sub(1);
    let total = bucket.lines.len();
    let lines = bucket
        .lines
        .iter()
        .skip(offset)
        .take(limit)
        .cloned()
        .collect();
    HistoryPage {
        lines,
        latest_seq: latest,
        total,
        session_known: true,
    }
}

/// 会话桶是否仍存在（游离桶恒为 true）。
///
/// 供上层在取增量前判断会话是否已被回收。route 层目前直接复用
/// `history`/`since` 返回值里的 `session_known`，所以暂无生产调用方；
/// 留着是因为它是外部判断会话存活的唯一入口，边际成本近乎为零。
#[allow(dead_code)]
pub fn session_exists(session_id: u64) -> bool {
    if session_id == LOOSE_SESSION_ID {
        return true;
    }
    let guard = buffer_mutex();
    guard
        .as_ref()
        .map(|b| b.sessions.contains_key(&session_id))
        .unwrap_or(false)
}

/// 增量拉取结果
pub struct SincePage {
    pub lines: Vec<LogLine>,
    pub latest_seq: u64,
    /// 会话桶是否仍存在（被 LRU 回收时为 false）
    pub session_known: bool,
}

/// 取会话内 seq 之后的新行（增量拉取）。
pub fn since(session_id: u64, seq: u64) -> SincePage {
    let guard = buffer_mutex();
    let Some(buffer) = guard.as_ref() else {
        return SincePage {
            lines: Vec::new(),
            latest_seq: 0,
            session_known: false,
        };
    };

    let id = if session_id == LOOSE_SESSION_ID && buffer.loose_lines.is_empty() {
        buffer.resolve_default()
    } else {
        session_id
    };

    if id == LOOSE_SESSION_ID {
        let latest = buffer.loose_next_seq.saturating_sub(1);
        let lines = buffer
            .loose_lines
            .iter()
            .filter(|l| l.seq > seq)
            .cloned()
            .collect();
        return SincePage {
            lines,
            latest_seq: latest,
            session_known: true,
        };
    }

    let Some(bucket) = buffer.bucket(id) else {
        return SincePage {
            lines: Vec::new(),
            latest_seq: 0,
            session_known: false,
        };
    };
    let latest = bucket.next_seq.saturating_sub(1);
    let lines = bucket
        .lines
        .iter()
        .filter(|l| l.seq > seq)
        .cloned()
        .collect();
    SincePage {
        lines,
        latest_seq: latest,
        session_known: true,
    }
}

/// 该会话当前最新 seq（无此会话时为 0）
///
/// `history` / `since` 的返回值已带 `latest_seq`，route 层不需要单独问；
/// 留作外部查询入口（诊断、未来的「跳到最新」按钮）。
#[allow(dead_code)]
pub fn latest_seq(session_id: u64) -> u64 {
    let guard = buffer_mutex();
    let Some(buffer) = guard.as_ref() else {
        return 0;
    };
    if session_id == LOOSE_SESSION_ID {
        return buffer.loose_next_seq.saturating_sub(1);
    }
    buffer
        .bucket(session_id)
        .map(|b| b.next_seq.saturating_sub(1))
        .unwrap_or(0)
}

/// 该会话现有行数
pub fn count(session_id: u64) -> usize {
    let guard = buffer_mutex();
    let Some(buffer) = guard.as_ref() else {
        return 0;
    };
    if session_id == LOOSE_SESSION_ID {
        return buffer.loose_lines.len();
    }
    buffer
        .bucket(session_id)
        .map(|b| b.lines.len())
        .unwrap_or(0)
}

/// 清空指定会话的行。
///
/// 只清行、**不删桶**：会话本身（id / 起止时间）仍要出现在下拉框里，
/// 用户清屏后还能继续看到这个会话的后续增量。
pub fn clear(session_id: u64) {
    let mut guard = buffer_mutex();
    let Some(buffer) = guard.as_mut() else {
        return;
    };
    if session_id == LOOSE_SESSION_ID {
        buffer.loose_lines.clear();
        return;
    }
    if let Some(bucket) = buffer.bucket_mut(session_id) {
        bucket.lines.clear();
    }
}

/// 清空全部会话与游离桶的行（会话元信息同样保留）。
///
/// 前端「清屏」按会话清（`log.clear`），这个全清入口留给「退出前清场」
/// 这类运维场景与测试；routes 目前没有接线。
#[allow(dead_code)]
pub fn clear_all() {
    let mut guard = buffer_mutex();
    let Some(buffer) = guard.as_mut() else {
        return;
    };
    for bucket in buffer.sessions.values_mut() {
        bucket.lines.clear();
    }
    buffer.loose_lines.clear();
}

/// 丢弃全部会话（含元信息）并从 1 重新编号。
///
/// 只给测试用：单测之间必须彻底隔离，否则前一个用例留下的会话会影响
/// `resolve_default` / LRU 的断言。
#[cfg(test)]
fn reset_for_test() {
    let mut guard = buffer_mutex();
    if let Some(buffer) = guard.as_mut() {
        *buffer = Buffer::new();
    }
}

/// 测试互斥：本模块是全局单例，`cargo test` 默认多线程并行，不串行化就会
/// 互相清空对方的桶。
///
/// 放在模块级而不是 `mod tests` 里，是因为**别的模块的测试也会间接写日志**：
/// 例如 `runtime::launch::remove_link` 遇到真实目录会 push 一行
/// 「跳过同名真实目录」，与这里按 seq 严格断言的用例并行时，会让
/// `latest_seq` 多 1。那类测试必须同样先拿这把锁。
#[cfg(test)]
pub(crate) static TEST_LOCK: Mutex<()> = Mutex::new(());

/// 测试期拿全局日志锁（供其它模块的测试调用）
#[cfg(test)]
pub(crate) fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> std::sync::MutexGuard<'static, ()> {
        let guard = test_lock();
        reset_for_test();
        guard
    }

    /* ── 会话隔离 ── */

    #[test]
    fn sessions_are_isolated() {
        let _guard = fixture();

        let a = begin_session("proj-a", "game-1");
        push("system", "a-first");
        push("stdout", "a-second");
        end_session(a);

        let b = begin_session("proj-b", "game-2");
        push("system", "b-first");
        end_session(b);

        let page_a = history(a, 0, 100);
        assert_eq!(page_a.total, 2, "会话 A 只有自己的两行");
        assert_eq!(page_a.lines[0].text, "a-first");
        assert_eq!(page_a.lines[1].text, "a-second");
        assert!(
            !page_a.lines.iter().any(|l| l.text.starts_with('b')),
            "B 的行不能串进 A"
        );

        let page_b = history(b, 0, 100);
        assert_eq!(page_b.total, 1);
        assert_eq!(page_b.lines[0].text, "b-first");
        assert!(!page_b.lines.iter().any(|l| l.text.starts_with('a')));

        // seq 是会话内序号，两个会话都从 1 开始
        assert_eq!(page_a.lines[0].seq, 1);
        assert_eq!(page_b.lines[0].seq, 1);
        assert_eq!(page_a.latest_seq, 2);
    }

    #[test]
    fn since_uses_session_local_seq() {
        let _guard = fixture();

        let a = begin_session("p", "g");
        push("system", "line-1");
        push("system", "line-2");
        let page = since(a, 1);
        assert_eq!(page.latest_seq, 2);
        assert_eq!(page.lines.len(), 1);
        assert_eq!(page.lines[0].seq, 2);
        assert_eq!(page.lines[0].text, "line-2");

        // 用别的会话的 seq 不能造成误判：B 从 1 重新开始
        end_session(a);
        let b = begin_session("p2", "g2");
        push("system", "b-1");
        let page_b = since(b, 0);
        assert_eq!(page_b.latest_seq, 1);
        assert_eq!(page_b.lines.len(), 1);
    }

    /* ── 分页 ── */

    #[test]
    fn history_paginates_by_offset_and_limit() {
        let _guard = fixture();

        let id = begin_session("p", "g");
        for i in 1..=10 {
            push("system", &format!("line-{}", i));
        }

        let page1 = history(id, 0, 3);
        assert_eq!(page1.total, 10);
        assert_eq!(page1.latest_seq, 10);
        assert_eq!(page1.lines.len(), 3);
        assert_eq!(page1.lines[0].text, "line-1");
        assert_eq!(page1.lines[2].text, "line-3");
        // offset=0 且总量 10 > 取了 3 行 → 还有更早的行
        assert!(0 + page1.lines.len() < page1.total, "hasMore 应为 true");

        let page2 = history(id, 3, 3);
        assert_eq!(page2.lines[0].text, "line-4");

        // 越过末尾返回空，不报错
        let tail = history(id, 100, 5);
        assert!(tail.lines.is_empty());

        // limit 大于剩余行数时返回剩下全部
        let rest = history(id, 8, 100);
        assert_eq!(rest.lines.len(), 2);
        // 取到末尾时 hasMore 必须为 false，否则前端会一直翻页
        assert_eq!(8 + rest.lines.len(), rest.total);
    }

    /* ── 归属规则 ── */

    #[test]
    fn push_after_end_goes_to_latest_ended_session() {
        let _guard = fixture();

        let a = begin_session("p", "g");
        push("system", "during-a");
        end_session(a);

        // 会话已结束，但收尾 system 行仍应归到 A
        push("system", "游戏已退出");
        let page = history(a, 0, 100);
        assert_eq!(page.total, 2);
        assert_eq!(page.lines[1].text, "游戏已退出");
    }

    #[test]
    fn push_without_any_session_goes_to_loose_bucket() {
        let _guard = fixture();

        push("system", "启动期错误");
        assert_eq!(resolve_default(), LOOSE_SESSION_ID);

        let page = history(LOOSE_SESSION_ID, 0, 100);
        assert_eq!(page.total, 1);
        assert_eq!(page.lines[0].text, "启动期错误");
        assert_eq!(page.latest_seq, 1);
        assert!(page.session_known, "游离桶永远可读");
        assert_eq!(count(LOOSE_SESSION_ID), 1);

        // 游离桶不冒充会话
        assert!(session_list().is_empty());
    }

    #[test]
    fn loose_lines_stay_visible_after_first_session_starts() {
        let _guard = fixture();

        // 启动期先有游离日志，之后才开始真正的会话
        push("system", "before-session");
        let a = begin_session("p", "g");
        push("system", "in-session");

        // 明确指定游离桶仍能读到它
        let loose = history(LOOSE_SESSION_ID, 0, 10);
        assert_eq!(loose.total, 1);
        assert_eq!(loose.lines[0].text, "before-session");
        assert_eq!(loose.latest_seq, 1);

        // 但新会话的默认解析不再指向游离桶
        assert_eq!(resolve_default(), a);
        let in_session = history(LOOSE_SESSION_ID, 0, 10);
        assert_eq!(in_session.lines.len(), 1, "游离桶空时默认解析到真实会话");
    }

    #[test]
    fn resolve_default_prefers_active_then_latest_ended() {
        let _guard = fixture();

        assert_eq!(resolve_default(), LOOSE_SESSION_ID, "无会话时是游离桶");

        let a = begin_session("p", "g");
        assert_eq!(resolve_default(), a, "活跃会话优先");

        end_session(a);
        assert_eq!(resolve_default(), a, "结束后回落最近结束会话");

        let b = begin_session("p2", "g2");
        assert_eq!(resolve_default(), b, "新会话重新优先");
    }

    /* ── LRU ── */

    #[test]
    fn keeps_only_latest_eight_sessions() {
        let _guard = fixture();

        let mut ids = Vec::new();
        for i in 0..10 {
            let id = begin_session(&format!("p{}", i), "g");
            push("system", &format!("s{}", i));
            end_session(id);
            ids.push(id);
        }

        let list = session_list();
        assert_eq!(list.len(), MAX_SESSIONS, "最多保留最近 8 个会话");
        assert_eq!(list[0].id, ids[2], "最旧的两个（0、1）应被整桶丢弃");
        assert_eq!(list[MAX_SESSIONS - 1].id, ids[9]);

        // 被淘汰的会话读不到任何行，且必须显式报告「会话已不存在」
        let page = history(ids[0], 0, 10);
        assert_eq!(page.total, 0);
        assert!(page.lines.is_empty());
        assert!(!page.session_known, "被 LRU 回收的会话必须标记为不可用");
        assert!(!session_exists(ids[0]));
        assert_eq!(count(ids[1]), 0);
    }

    #[test]
    fn session_meta_reports_line_count_and_times() {
        let _guard = fixture();

        let id = begin_session("proj-x", "game-y");
        push("system", "x");
        push("system", "y");
        let list = session_list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, id);
        assert_eq!(list[0].project_id, "proj-x");
        assert_eq!(list[0].game_id, "game-y");
        assert_eq!(list[0].line_count, 2);
        assert!(list[0].ended_at.is_none(), "进行中的会话没有结束时间");
        assert!(!list[0].started_at.is_empty());

        end_session(id);
        let list = session_list();
        assert!(list[0].ended_at.is_some(), "结束后应记录结束时间");
    }

    /* ── 清空 ── */

    #[test]
    fn clear_only_affects_target_session() {
        let _guard = fixture();

        let a = begin_session("p", "g");
        push("system", "a");
        end_session(a);
        let b = begin_session("p", "g");
        push("system", "b");

        clear(a);
        assert_eq!(count(a), 0);
        assert_eq!(count(b), 1, "清 A 不能影响 B");
        // 桶本身还在，会话仍出现在列表里（清屏 ≠ 删除会话）
        assert_eq!(session_list().len(), 2);

        clear_all();
        assert_eq!(count(b), 0);
        assert_eq!(session_list().len(), 2, "清空行不删会话元信息");
    }

    #[test]
    fn session_ring_buffer_drops_oldest_lines_but_seq_keeps_growing() {
        let _guard = fixture();

        let id = begin_session("p", "g");
        for i in 0..(MAX_LINES + 5) {
            push("system", &format!("l{}", i));
        }

        let total = count(id);
        assert_eq!(total, MAX_LINES, "单会话行数上限");
        let latest = latest_seq(id);
        assert_eq!(
            latest,
            (MAX_LINES + 5) as u64,
            "seq 必须持续增长，否则 since 会重复拉取已丢弃的行"
        );

        // 最旧的行被丢弃，最新的还在
        let tail = history(id, MAX_LINES - 1, 1);
        assert_eq!(tail.lines[0].text, format!("l{}", MAX_LINES + 4));
        // 环形淘汰后 total 变小，调用方必须以返回值为准（这里 total == 上限）
        assert_eq!(tail.total, MAX_LINES);
    }

    /* ── 定稿口径 2：end_session 必须幂等 ── */

    #[test]
    fn end_session_is_idempotent() {
        let _guard = fixture();

        let id = begin_session("p", "g");
        push("system", "x");
        end_session(id);

        let first_ended_at = session_list()[0].ended_at.clone();
        assert!(first_ended_at.is_some());

        // reap() 会被 test.status 高频轮询，同一会话可能被反复 end
        end_session(id);
        end_session(id);
        end_session(id);

        let after = session_list()[0].ended_at.clone();
        assert_eq!(
            after, first_ended_at,
            "重复 end 不能刷新 ended_at（否则「会话何时结束」会随时间漂移）"
        );

        // 重复 end 之后，收尾行归属仍然正确
        push("system", "游戏已退出");
        let page = history(id, 0, 10);
        assert_eq!(page.total, 2);
        assert_eq!(page.lines[1].text, "游戏已退出");
    }

    /// end 一个根本不存在/已被回收的会话也不能 panic
    #[test]
    fn end_session_ignores_unknown_id() {
        let _guard = fixture();

        end_session(999_999);
        end_session(LOOSE_SESSION_ID);
        assert!(session_list().is_empty());
    }

    /* ── 定稿口径 3：LRU 硬约束 ── */

    /// 活跃会话即使排在队首也不能被淘汰。
    ///
    /// 直接构造 Buffer 状态而不是走 `begin_session`：后者每次都会把 active
    /// 指向新会话，没法制造出「活跃会话是队首最旧项」这个边界。这里要验的是
    /// `evict_old_sessions` 的保护分支本身——它是安全网，正常路径下 activ​e
    /// 始终是最新的会话。
    #[test]
    fn active_session_survives_lru() {
        let _guard = fixture();

        let mut buffer = Buffer::new();
        // 先建 9 个会话，然后把 active 强行指向最旧的那个
        for i in 0..(MAX_SESSIONS + 1) {
            let id = buffer.begin(&format!("p{}", i), "g");
            buffer.end(id);
        }
        let oldest = buffer.order[0];
        buffer.active = Some(oldest);
        // 让 oldest 看起来仍是进行中的会话
        buffer.sessions.get_mut(&oldest).unwrap().ended_at = None;

        buffer.evict_old_sessions();

        assert_eq!(buffer.order.len(), MAX_SESSIONS, "仍要淘汰到上限");
        assert!(
            buffer.sessions.contains_key(&oldest),
            "活跃会话绝不能被 LRU 淘汰（哪怕它排在队首最旧位置）"
        );
        assert_eq!(buffer.active, Some(oldest), "活跃指针不能被动过");

        // 被淘汰的应当是次旧的（order 里第一个非活跃项）
        let evicted = (1..=MAX_SESSIONS + 1)
            .map(|id| id as u64)
            .find(|id| !buffer.sessions.contains_key(id))
            .expect("应当有一个会话被淘汰");
        assert_ne!(evicted, oldest);
    }

    /// 被回收会话的查询返回可读信号而不是 panic / 伪装成空会话
    #[test]
    fn reaped_session_reports_not_known() {
        let _guard = fixture();

        let mut ids = Vec::new();
        for i in 0..(MAX_SESSIONS + 2) {
            let id = begin_session(&format!("p{}", i), "g");
            push("system", "x");
            end_session(id);
            ids.push(id);
        }

        let dead = ids[0];
        assert!(!session_exists(dead));

        let page = history(dead, 0, 100);
        assert!(!page.session_known, "history 必须报告会话已回收");
        assert!(page.lines.is_empty());

        let inc = since(dead, 0);
        assert!(!inc.session_known, "since 必须报告会话已回收");
        assert!(inc.lines.is_empty());

        // 仍存活的会话正常可读
        let alive = ids[ids.len() - 1];
        assert!(session_exists(alive));
        assert!(history(alive, 0, 100).session_known);
    }

    /// latest_ended 指向的桶被淘汰后，收尾行不能掉进一个不存在的桶
    #[test]
    fn latest_ended_falls_back_when_evicted() {
        let _guard = fixture();

        // A 结束 → 成为 latest_ended
        let a = begin_session("a", "g");
        push("system", "a-line");
        end_session(a);

        // 再开足够多的会话把 A 挤出去
        for i in 0..MAX_SESSIONS {
            let id = begin_session(&format!("p{}", i), "g");
            end_session(id);
        }
        assert!(!session_exists(a), "A 应已被淘汰");

        // 此后的 push 必须仍能落到某个真实桶里（顺延到最近的已结束会话），
        // 而不是 panic 或永久写游离桶
        push("system", "收尾行");
        let default_id = resolve_default();
        assert!(session_exists(default_id), "默认会话必须存在");
        let page = history(default_id, 0, 100);
        assert!(
            page.lines.iter().any(|l| l.text == "收尾行"),
            "淘汰后收尾行仍应归入某个现存会话"
        );
    }
}
