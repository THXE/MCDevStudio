//! 命令实现。
//!
//! 分层约定（CLI-PRD 18.3）：命令层**只做参数校验、上下文补全与输出**，
//! 任何业务判断都交给内核的 `route`。这里唯一「像业务」的东西是
//! 「缺省值按什么优先级补」——那本来就是命令行自己的职责（PRD 8.4）。

use crate::out::{Notifier, Out};
use std::path::PathBuf;
use std::sync::Arc;

pub mod auth;
pub mod config;
pub mod dev;
pub mod doctor;
pub mod game;
pub mod project;
pub mod template;
pub mod world;

pub struct Ctx {
    pub out: Out,
    /// `--yes`：脚本里的危险操作确认
    pub assume_yes: bool,
    /// 解析后的数据根目录（后台宿主必须收到同一个，否则两边看不到同一份任务）
    pub data_root: PathBuf,
    pub notifier: Arc<Notifier>,
}
