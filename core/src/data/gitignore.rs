//! `.gitignore` 解析与匹配（导出功能专用，独立模块）。
//!
//! **为什么单独成文件**：导出要按用户仓库的排除规则筛文件，但「什么样的路径算被
//! 忽略」是一套有歧义的规则集。把它内联进导出业务代码，会让「导出逻辑」与
//! 「路径匹配逻辑」混在一处，两边都难改、也难单测（验收标准 7 明确要求不内联）。
//!
//! 支持的范围（与 git 的常用子集一致）：
//! - `*` 匹配除 `/` 外的任意字符序列，`?` 匹配除 `/` 外的单个字符；
//! - `**` 跨 `/` 匹配（`**/x`、`x/**`、`a/**/b`）；
//! - 以 `/` 结尾的是**目录规则**，只对目录及其内部生效；
//! - `!` 开头的取反规则，按「最后一条命中的规则说了算」；
//! - `#` 开头的注释行与空行忽略；
//! - 含 `/`（或前导 `/`）的模式相对 `.gitignore` 所在目录锚定，否则在任意层级匹配。
//!
//! 只读**根目录**那一份 `.gitignore`，不递归解析子目录里的 `.gitignore`：
//! 导出场景是「项目根/世界根」一个根，多份规则会给同一路径算出互相矛盾的结论，
//! 而用户预期是「按我仓库根的那份排」。
//!
//! `.gitignore` 自身永不导出（见 [`GITIGNORE_FILE_NAME`] 与 [`Gitignore::is_ignored`]）。

use std::fs;
use std::path::Path;

/// `.gitignore` 文件名。无论是否启用排除，导出都不得把它自己写进压缩包
/// （需求 3.3 / 4.4：它是本地开发配置，不是作品内容）。
pub const GITIGNORE_FILE_NAME: &str = ".gitignore";

/// 一份解析后的排除规则集
#[derive(Debug, Clone, Default)]
pub struct Gitignore {
    rules: Vec<Rule>,
}

#[derive(Debug, Clone)]
struct Rule {
    /// 去掉前导 `/`、末尾 `/` 与取反标记后的模式
    pattern: String,
    /// `!` 取反：命中即重新纳入
    negated: bool,
    /// 以 `/` 结尾：只对目录生效（含其内部）
    dir_only: bool,
    /// 含 `/` 或前导 `/`：相对 `.gitignore` 所在目录锚定
    anchored: bool,
}

impl Gitignore {
    /// 空规则集：只保留「`.gitignore` 自身永不导出」这条默认规则。
    ///
    /// 未勾选排除时用它，而不是在调用处写 `if use_gitignore &&`——这样
    /// 「永不导出 .gitignore 自身」只有一处实现，不会漏。
    pub fn empty() -> Self {
        Self { rules: Vec::new() }
    }

    /// 从根目录读 `.gitignore`；文件不存在或读不出来时当作空规则集。
    ///
    /// 读失败不报错：`.gitignore` 是**可选**的辅助配置，一个权限异常的
    /// `.gitignore` 不该让整个导出失败——顶多是没排除掉本该排除的东西，
    /// 用户可以看见并自己判断。真正必须失败的是「包结构不对」这类硬错误。
    pub fn from_root(root: &Path) -> Self {
        match fs::read_to_string(root.join(GITIGNORE_FILE_NAME)) {
            Ok(text) => Self::parse(&text),
            Err(_) => Self::empty(),
        }
    }

    /// 解析 `.gitignore` 文本
    pub fn parse(text: &str) -> Self {
        let mut rules = Vec::new();

        for raw in text.lines() {
            // git 会裁掉行尾空白（除非用反斜杠转义），这里同样裁掉
            let line = raw.trim_end();
            if line.is_empty() {
                continue;
            }
            // 注释只认第 0 列的 '#'：行首有空格的 '#' 在 git 里不是注释。
            // 但真实仓库里手写 .gitignore 常带缩进，用户预期它仍是注释——
            // 这里按「trim 后以 # 开头就是注释」处理，宁可少一条规则也不要
            // 把一句中文说明当成路径模式。
            if line.trim_start().starts_with('#') {
                continue;
            }

            let mut pattern = line.trim();
            let negated = pattern.starts_with('!');
            if negated {
                pattern = &pattern[1..];
            }

            let dir_only = pattern.ends_with('/');
            if dir_only {
                pattern = &pattern[..pattern.len() - 1];
            }

            let explicit_anchor = pattern.starts_with('/');
            if explicit_anchor {
                pattern = &pattern[1..];
            }

            if pattern.is_empty() {
                // `!`、`/`、`!/` 这类退化写法在 git 里就是无效规则，直接跳过
                continue;
            }

            let anchored = explicit_anchor || pattern.contains('/');
            rules.push(Rule {
                pattern: pattern.to_string(),
                negated,
                dir_only,
                anchored,
            });
        }

        Self { rules }
    }

    /// 路径是否应被排除。
    ///
    /// `relative_path` 相对 `.gitignore` 所在目录，分隔符可用 `\` 或 `/`
    /// （Windows 上遍历拿到的是 `\`，这里统一归一）。
    pub fn is_ignored(&self, relative_path: &str, is_dir: bool) -> bool {
        let path = normalize(relative_path);
        if path.is_empty() {
            return false;
        }

        // 默认规则：`.gitignore` 自身永不导出。
        // 放在规则之前判断，取反规则也拉不回来——用户不会希望自己把排除规则
        // 写进作品里，而这个文件对游戏毫无用处。
        if basename(&path) == GITIGNORE_FILE_NAME {
            return true;
        }

        // 最后一条命中的规则说了算（与 git 一致），所以顺序遍历并覆盖结论
        let mut ignored = false;
        for rule in &self.rules {
            if rule.matches(&path, is_dir) {
                ignored = !rule.negated;
            }
        }
        ignored
    }

    /// 规则条数（测试与诊断用；生产链路不需要知道有几条规则）
    #[allow(dead_code)]
    pub fn rule_count(&self) -> usize {
        self.rules.len()
    }
}

impl Rule {
    /// 规则是否命中该路径。
    ///
    /// 除匹配路径自身外，还要匹配**所有祖先目录**：一条规则命中某个目录时，
    /// git 会连同目录内的一切一起排除。遍历虽然会在目录处剪枝，但 `is_ignored`
    /// 是公开 API，单独问一个深层文件时也必须给出正确结论。
    fn matches(&self, path: &str, is_dir: bool) -> bool {
        if (!self.dir_only || is_dir) && self.match_path(path) {
            return true;
        }

        let mut cut = 0;
        while let Some(offset) = path[cut..].find('/') {
            let end = cut + offset;
            if self.match_path(&path[..end]) {
                return true;
            }
            cut = end + 1;
        }
        false
    }

    fn match_path(&self, candidate: &str) -> bool {
        if candidate.is_empty() {
            return false;
        }
        if self.anchored {
            return glob_match(&self.pattern, candidate);
        }
        // 未锚定的模式在任意层级匹配：整体试一次，再对每个 `/` 之后的后缀试
        if glob_match(&self.pattern, candidate) {
            return true;
        }
        let mut cut = 0;
        while let Some(offset) = candidate[cut..].find('/') {
            cut += offset + 1;
            if glob_match(&self.pattern, &candidate[cut..]) {
                return true;
            }
        }
        false
    }
}

/// 统一分隔符并去掉首尾 `/`、`./` 前缀
fn normalize(path: &str) -> String {
    let unified = path.replace('\\', "/");
    let trimmed = unified.trim_matches('/');
    let trimmed = trimmed.strip_prefix("./").unwrap_or(trimmed);
    trimmed.trim_end_matches('/').to_string()
}

fn basename(path: &str) -> &str {
    match path.rfind('/') {
        Some(index) => &path[index + 1..],
        None => path,
    }
}

/// 通配匹配：`*`/`?` 不跨 `/`，`**` 跨 `/`。
///
/// **按路径段匹配**而不是按字符：git 里 `**` 的语义是「零个或多个完整路径段」，
/// 所以 `a/**/c` 必须能命中 `a/c`（`**` 匹配零段）。纯字符级回溯实现这个语义
/// 要额外判断 `/` 的归属，容易在「零段」这种边界上出错——按段切分后，
/// `**` 就是一个普通的「任意多段」通配，语义与实现一一对应。
///
/// 段内的 `*`/`?` 仍按字符匹配且不跨 `/`；段内的 `**` 退化为 `*`（与 git 一致：
/// 非整段的 `**` 就是两个连续的 `*`，不获得跨目录能力）。
fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<&str> = pattern.split('/').collect();
    let t: Vec<&str> = text.split('/').collect();
    let plen = p.len();
    let tlen = t.len();
    let width = tlen + 1;

    // dp[i][j] = pattern 前 i 段能否匹配 text 前 j 段
    let mut dp = vec![false; (plen + 1) * width];
    dp[0] = true;

    for i in 0..plen {
        let row = i * width;
        let next_row = (i + 1) * width;

        if p[i] == "**" {
            // `**` 匹配零段或多段：dp[i+1][j] = OR_{j' <= j} dp[i][j']
            let mut accumulated = false;
            for j in 0..=tlen {
                accumulated = accumulated || dp[row + j];
                if accumulated {
                    dp[next_row + j] = true;
                }
            }
            continue;
        }

        for j in 0..tlen {
            // 只有 j < tlen 时才拿一段去比：j == tlen 是「文本已耗尽」的状态，
            // 只有 `**` 能把它带到下一行（上面的分支已处理）
            if dp[row + j] && segment_match(p[i], t[j]) {
                dp[next_row + j + 1] = true;
            }
        }
    }

    dp[plen * width + tlen]
}

/// 单个路径段的匹配：`*` 任意字符序列，`?` 单字符，`**` 等价 `*`（不跨段）
fn segment_match(pattern: &str, segment: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let s: Vec<char> = segment.chars().collect();
    let plen = p.len();
    let slen = s.len();
    let width = slen + 1;

    let mut dp = vec![false; (plen + 1) * width];
    dp[0] = true;

    for i in 0..plen {
        let row = i * width;
        let next_row = (i + 1) * width;
        for j in 0..=slen {
            if !dp[row + j] {
                continue;
            }
            match p[i] {
                '*' => {
                    // 贪婪展开：吃掉零个或多个字符
                    dp[next_row + j] = true;
                    if j < slen {
                        dp[row + j + 1] = true;
                    }
                }
                '?' => {
                    if j < slen {
                        dp[next_row + j + 1] = true;
                    }
                }
                literal => {
                    if j < slen && s[j] == literal {
                        dp[next_row + j + 1] = true;
                    }
                }
            }
        }
    }

    dp[plen * width + slen]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ig(text: &str) -> Gitignore {
        Gitignore::parse(text)
    }

    /* ── 基本通配 ── */

    #[test]
    fn star_matches_segment_but_not_separator() {
        let rules = ig("*.log");
        assert!(rules.is_ignored("a.log", false));
        assert!(rules.is_ignored("logs/a.log", false));
        // `*` 不跨 `/`：`a/b.log` 的模式是 `*.log`，能命中是因为未锚定时按后缀匹配
        assert!(rules.is_ignored("nested/dir/b.log", false));
        // 但 `logs/*.log` 这种锚定模式不该跨目录
        let anchored = ig("logs/*.log");
        assert!(anchored.is_ignored("logs/a.log", false));
        assert!(!anchored.is_ignored("logs/a/b.log", false));
    }

    #[test]
    fn question_matches_single_char() {
        let rules = ig("file?.txt");
        assert!(rules.is_ignored("file1.txt", false));
        assert!(!rules.is_ignored("file12.txt", false));
        assert!(!rules.is_ignored("file/.txt", false));
    }

    #[test]
    fn double_star_crosses_directories() {
        assert!(ig("**/temp").is_ignored("temp", true));
        assert!(ig("**/temp").is_ignored("a/b/temp", true));
        assert!(ig("a/**").is_ignored("a/x", false));
        assert!(ig("a/**").is_ignored("a/x/y/z", false));
        assert!(ig("a/**/b.txt").is_ignored("a/b.txt", false));
        assert!(ig("a/**/b.txt").is_ignored("a/x/y/b.txt", false));
    }

    /* ── 目录规则 ── */

    #[test]
    fn directory_rule_covers_its_contents() {
        let rules = ig("build/");
        assert!(rules.is_ignored("build", true), "目录本身命中");
        assert!(rules.is_ignored("build/src/main.rs", false), "目录内的文件");
        assert!(rules.is_ignored("build/nested/deep.txt", false));
        assert!(!rules.is_ignored("src", true));
    }

    #[test]
    fn directory_rule_does_not_match_file_of_same_name() {
        let rules = ig("cache/");
        // 同名文件不是目录，目录规则不应命中
        assert!(!rules.is_ignored("cache", false));
        assert!(rules.is_ignored("cache", true));
    }

    /* ── 取反 ── */

    #[test]
    fn negation_reincludes_by_last_match_wins() {
        let rules = ig("*.log\n!keep.log");
        assert!(rules.is_ignored("a.log", false));
        assert!(!rules.is_ignored("keep.log", false), "取反重新纳入");
        assert!(
            rules.is_ignored("keep.txt.log", false),
            "取反只针对精确名字"
        );
    }

    #[test]
    fn negation_can_rescue_file_inside_ignored_dir() {
        let rules = ig("build/\n!build/keep.txt");
        assert!(rules.is_ignored("build/drop.txt", false));
        assert!(!rules.is_ignored("build/keep.txt", false));
    }

    #[test]
    fn order_matters_later_rule_wins() {
        // 先取反再排除：最终结论是排除
        let rules = ig("!a.txt\n*.txt");
        assert!(rules.is_ignored("a.txt", false));
    }

    /* ── 注释、空行、锚定 ── */

    #[test]
    fn comments_and_blank_lines_are_skipped() {
        let rules = ig("# 注释\n\n   \n*.tmp\n  # 行首有空格的也算注释\n");
        assert_eq!(rules.rule_count(), 1, "只有 *.tmp 是有效规则");
        assert!(rules.is_ignored("a.tmp", false));
        // 注释内容不该被当成模式
        assert!(!rules.is_ignored("注释", false));
    }

    #[test]
    fn leading_slash_anchors_to_root() {
        let rules = ig("/root-only.txt");
        assert!(rules.is_ignored("root-only.txt", false));
        assert!(!rules.is_ignored("sub/root-only.txt", false));
    }

    #[test]
    fn pattern_with_inner_slash_is_anchored() {
        let rules = ig("src/gen");
        assert!(rules.is_ignored("src/gen", true));
        assert!(rules.is_ignored("src/gen/a.rs", false));
        assert!(
            !rules.is_ignored("other/src/gen", true),
            "含 / 的模式锚定在根"
        );
    }

    /* ── 嵌套与路径归一 ── */

    #[test]
    fn nested_relative_paths_are_matched() {
        let rules = ig("node_modules/\n*.bak\n.DS_Store");
        assert!(rules.is_ignored("assets/node_modules/pkg/index.js", false));
        assert!(rules.is_ignored("bp/src/main.py.bak", false));
        assert!(rules.is_ignored("rp/.DS_Store", false));
        assert!(!rules.is_ignored("bp/src/main.py", false));
    }

    #[test]
    fn backslash_separators_are_normalized() {
        let rules = ig("build/");
        // Windows 上遍历拿到的是反斜杠，必须能命中
        assert!(rules.is_ignored("build\\data\\a.bin", false));
        assert!(rules.is_ignored(".\\build\\a.bin", false));
    }

    /* ── .gitignore 自身 ── */

    #[test]
    fn gitignore_itself_is_always_excluded() {
        // 空规则集也要排除：未勾选「按 .gitignore 排除」时同样不能导出它
        assert!(Gitignore::empty().is_ignored(".gitignore", false));
        assert!(Gitignore::empty().is_ignored("sub/.gitignore", false));

        // 取反也拉不回来
        let rules = ig("!.gitignore");
        assert!(rules.is_ignored(".gitignore", false));

        // 名字相近的文件不受影响
        assert!(!ig("").is_ignored(".gitignore.bak", false));
    }

    /* ── 空规则集 ── */

    #[test]
    fn empty_rules_ignore_nothing_else() {
        let rules = Gitignore::empty();
        assert!(!rules.is_ignored("any/file.txt", false));
        assert!(!rules.is_ignored("build", true));
        assert_eq!(rules.rule_count(), 0);
    }

    /* ── glob 单元层的已知向量 ── */

    #[test]
    fn glob_known_vectors() {
        assert!(glob_match("*", "abc"));
        assert!(!glob_match("*", "a/b"));
        assert!(glob_match("a/*/c", "a/b/c"));
        assert!(!glob_match("a/*/c", "a/b/d"));
        assert!(glob_match("**", "a/b/c"));
        assert!(glob_match("a/**/c", "a/c"));
        assert!(glob_match("a/**/c", "a/x/y/c"));
        assert!(glob_match("?.txt", "a.txt"));
        assert!(!glob_match("?.txt", "ab.txt"));
        assert!(glob_match("exact", "exact"));
        assert!(!glob_match("exact", "exactly"));
    }
}
