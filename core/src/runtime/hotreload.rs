//! 模组热重载：生成并部署「游戏内辅助行为包」。
//!
//! ## 为什么是辅助行为包，而不是纯 Python 定时扫描
//!
//! 参考项目 MCDevHelper / MCDK 的实测结论（见 `docs/MCDevHelper热重载实现分析.md`）：
//! 文件监听那一层解决不了「谁来执行重载」——真正的重载动作必须发生在游戏进程内，
//! 而游戏进程内唯一可编程的入口就是行为包里的 Python 脚本。因此本实现的按键链路是：
//!
//! ```text
//! ① 玩家在游戏内按热重载键（默认 F8）
//!      ↓
//! ② OnKeyPressInGame（客户端引擎事件）派发到辅助包的客户端系统
//!      ↓
//! ③ 客户端系统在游戏主线程直接调用 common.utils.xupdate 重载已加载的模块
//!      ↓
//! ④ 客户端 → 服务端自定义事件 → NotifyOneMessage 在聊天框提示结果
//! ```
//!
//! ## 这个模块只做一件事：把上面的辅助包**按本次测试的配置生成到磁盘**
//!
//! 配置（目标脚本目录、键码、是否提示）在内核侧已知，直接**内联进生成的 Python
//! 源码**，而不是让游戏内脚本去读配置文件——Python 2.7 读文件要 `os`，而 `os`
//! 不在网易 Python 模块白名单里（456 项精确白名单，无 `os` / `sys`）。
//!
//! ## 证据边界
//!
//! - `OnKeyPressInGame`、`RegisterSystem`、`NotifyOneMessage`、`SetTipMessage`
//!   均有 ModSDK 3.10 官方文档支撑（参数与端侧已查证）。
//! - `common.utils.xupdate` 是引擎自带模块，**不在公开 API 文档内**，其
//!   `updata_all(dir)` 的精确语义来自 MCDK 的调用方式推断，无源码复核。
//!   因此这里做了能力探测（`ImportError` / `AttributeError`）与失败降级提示，
//!   探测不到时只提示「当前游戏版本不支持」，不会崩游戏。
//! - 脚本重载的固有边界（新增文件、全局变量不生效）来自官方文档与 MCDK 实测，
//!   属技术路线限制，不在本模块掩盖。

use crate::data::config;
use crate::error::{AppError, AppResult};
use crate::runtime::launch::InjectedPack;
use std::fs;
use std::path::{Path, PathBuf};

/// 辅助包在 `behavior_packs` 下的固定目录名。
///
/// 每次启动先删旧目录再重建，保证内容与本次配置一致；
/// 固定名字也避免在 `games\com.netease\behavior_packs\` 下堆一堆用过就废的包。
pub const AUX_PACK_DIR: &str = "mcdevHotReloadPack";

/// 辅助包内脚本文件夹（ModSDK 要求 modMain.py 位于脚本文件夹下）。
const SCRIPT_DIR: &str = "mcdevHotReloadScript";

/// 辅助包固定 uuid。
///
/// **必须固定**：世界包清单 `world_behavior_packs.json` 里按 uuid 记录加载项，
/// 每次启动换 uuid 会让存档里的清单不断累积失效条目，游戏随后把整个清单写成 null。
const PACK_UUID: &str = "6f3d9c2a-8b41-4d7e-9a67-1c5e2b8d4f30";
const MODULE_UUID: &str = "b71c4e58-2d9a-4f36-8c05-7a3e9d1b6f24";

/// ModSDK 命名空间 / 系统名。与 uuid 一样保持稳定。
const NAMESPACE: &str = "MCDevStudioHotReload";
const CLIENT_SYSTEM_NAME: &str = "MCDevHotReloadClientSystem";
const SERVER_SYSTEM_NAME: &str = "MCDevHotReloadServerSystem";
const CLIENT_CLASS: &str = "MCDevHotReloadClient";
const SERVER_CLASS: &str = "MCDevHotReloadServer";

/// 客户端通知服务端的自定义事件名
const NOTIFY_EVENT: &str = "MCDevHotReloadNotifyToServer";

/// 生成辅助包所需的配置
#[derive(Debug, Clone)]
pub struct AuxConfig {
    /// 需要参与脚本重载的包根目录（游戏实际加载的 junction 目录）
    pub target_dirs: Vec<PathBuf>,
    /// 热重载按键码（Win32 虚拟键码，与 `OnKeyPressInGame` 的 key 对应）
    pub reload_key: u16,
    /// 重载后是否在聊天框 / 物品栏上方提示
    pub notify: bool,
}

/// 把一条 Rust 路径写成 Python 2.7 可解析的字符串字面量。
///
/// `serde_json::to_string` 产出的转义规则（反斜杠、双引号、控制字符）与
/// Python 的双引号字符串字面量一致，因此可以直接复用，避免手写转义漏 case。
fn py_str(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

/// 生成 `hotReloadConfig.py`。
///
/// 所有运行时配置都内联在这里：游戏内脚本不需要任何文件读取能力，
/// 也就不需要 `os`，可以只依赖白名单内的模块。
fn build_config_py(cfg: &AuxConfig) -> String {
    let dirs = cfg
        .target_dirs
        .iter()
        .map(|p| py_str(&p.to_string_lossy()))
        .collect::<Vec<_>>()
        .join(", ");

    format!(
        "# -*- coding: utf-8 -*-\n\
         # MCDevStudio 热重载辅助包配置（由内核生成，停止测试时随目录一并删除）\n\
         # 不要手改：每次启动测试都会按设置页与本次注入结果重新生成。\n\n\
         NAMESPACE = {namespace}\n\
         CLIENT_SYSTEM_NAME = {client_system}\n\
         SERVER_SYSTEM_NAME = {server_system}\n\
         CLIENT_CLASS_PATH = {client_cls_path}\n\
         SERVER_CLASS_PATH = {server_cls_path}\n\
         NOTIFY_EVENT = {notify_event}\n\n\
         # 热重载按键码。OnKeyPressInGame 的 key 参数是「int 转成的 str」，\n\
         # 因此这里保留整数，比较时统一转 str。\n\
         RELOAD_KEY = {reload_key}\n\
         # 重载后是否提示（对应设置页「重载后聊天提示」）\n\
         RELOAD_NOTIFY = {notify}\n\n\
         # 参与重载的包根目录（游戏实际加载的 junction 目录，绝对路径）\n\
         TARGET_MOD_DIRS = [{dirs}]\n",
        namespace = py_str(NAMESPACE),
        client_system = py_str(CLIENT_SYSTEM_NAME),
        server_system = py_str(SERVER_SYSTEM_NAME),
        client_cls_path = py_str(&format!(
            "{}.hotReloadClientSystem.{}",
            SCRIPT_DIR, CLIENT_CLASS
        )),
        server_cls_path = py_str(&format!(
            "{}.hotReloadServerSystem.{}",
            SCRIPT_DIR, SERVER_CLASS
        )),
        notify_event = py_str(NOTIFY_EVENT),
        reload_key = cfg.reload_key,
        notify = if cfg.notify { "True" } else { "False" },
        dirs = dirs,
    )
}

/// `modMain.py`：Mod 入口，注册客户端与服务端两个系统。
///
/// **两端的 API 在各自的生命周期函数内导入**，不在文件顶层导入：
/// 顶层同时写 `mod.client.*` 与 `mod.server.*` 会被认定为跨端导入
/// （官方示例也这么写，但静态审查按「common 文件不得导入跨端模块」判定）。
/// 放进 `InitClient` / `InitServer` 内，语义更准确——这本就是各端各自执行的初始化，
/// 也顺便避免了服务端加载时引入客户端模块。
const MOD_MAIN_PY: &str = r#"# -*- coding: utf-8 -*-
# MCDevStudio 热重载辅助包入口（由内核生成，停止测试时随目录一并删除）
from mod.common.mod import Mod

from .hotReloadConfig import (
    NAMESPACE,
    CLIENT_SYSTEM_NAME,
    SERVER_SYSTEM_NAME,
    CLIENT_CLASS_PATH,
    SERVER_CLASS_PATH,
)


@Mod.Binding(name=NAMESPACE, version="1.0.0")
class MCDevHotReloadMod(object):

    @Mod.InitClient()
    def InitClient(self):
        import mod.client.extraClientApi as clientApi

        clientApi.RegisterSystem(NAMESPACE, CLIENT_SYSTEM_NAME, CLIENT_CLASS_PATH)

    @Mod.InitServer()
    def InitServer(self):
        import mod.server.extraServerApi as serverApi

        serverApi.RegisterSystem(NAMESPACE, SERVER_SYSTEM_NAME, SERVER_CLASS_PATH)

    @Mod.DestroyClient()
    def DestroyClient(self):
        pass

    @Mod.DestroyServer()
    def DestroyServer(self):
        pass
"#;

/// `hotReloadActions.py`：真正执行重载的地方。
///
/// `common.utils.xupdate` 是引擎自带模块，不在公开 API 文档内，因此这里：
/// 1. 用 `from common.utils import xupdate` 探测能力，导入失败即视为不支持；
/// 2. 每个目标目录单独捕获异常，一个失败不影响其余目录；
/// 3. 不重试——重载失败通常是「模块互相读到新旧版本」，重试只会掩盖问题
///    （MCDK 的帮助文档同样建议此时重载存档，而不是加兜底）。
const ACTIONS_PY: &str = r#"# -*- coding: utf-8 -*-
# MCDevStudio 热重载辅助包：重载动作（由内核生成，停止测试时随目录一并删除）
import traceback

from .hotReloadConfig import TARGET_MOD_DIRS

try:
    from common.utils import xupdate
except ImportError:
    xupdate = None


def ToFsPath(text):
    # 源码是 UTF-8，Windows 的 Python 2.7 文件接口按本地代码页解释 str。
    # 路径含中文（项目名、桌面目录）时若不转码，文件系统调用会找不到目录。
    try:
        return text.decode("utf-8").encode("mbcs")
    except (UnicodeDecodeError, UnicodeEncodeError, LookupError):
        return text


def ReloadScripts():
    # 返回 (state, detail)：
    #   state: "ok" / "nochange" / "unsupported"
    #   detail: 失败目录的说明，成功时为空字符串
    if xupdate is None:
        return ("unsupported", "common.utils.xupdate 不可用")

    if not hasattr(xupdate, "updata_all"):
        return ("unsupported", "xupdate 缺少 updata_all")

    reloaded = False
    errors = []
    for root in TARGET_MOD_DIRS:
        try:
            if xupdate.updata_all(ToFsPath(root)):
                reloaded = True
        except Exception:
            errors.append(root)
            traceback.print_exc()

    if reloaded:
        return ("ok", "")
    if errors:
        return ("failed", ",".join(errors))
    return ("nochange", "")
"#;

/// `hotReloadClientSystem.py`：按键监听与重载触发。
const CLIENT_SYSTEM_PY: &str = r#"# -*- coding: utf-8 -*-
# MCDevStudio 热重载辅助包：客户端系统（由内核生成，停止测试时随目录一并删除）
import mod.client.extraClientApi as clientApi

from .hotReloadConfig import (
    NAMESPACE,
    SERVER_SYSTEM_NAME,
    NOTIFY_EVENT,
    RELOAD_KEY,
    RELOAD_NOTIFY,
)
from .hotReloadActions import ReloadScripts

ClientSystem = clientApi.GetClientSystemCls()

# 只在 HUD 界面响应，与 MCDK 的默认语义一致（非 HUD 界面需显式放开，
# 本工具不提供该开关，避免在背包 / 暂停菜单里误触发重载）。
HUD_SCREEN = "hud_screen"

MSG_OK = "[MCDve]MODSDK脚本已完成热重载！"
MSG_NOCHANGE = "[MCDve]没有检测到脚本更新"
MSG_UNSUPPORTED = "[MCDve]当前游戏版本不支持脚本重载"
MSG_FAILED = "[MCDve]脚本重载失败，详见日志"


def _TIP(gameComp, text):
    gameComp.SetTipMessage(text)


class MCDevHotReloadClient(ClientSystem):

    def __init__(self, namespace, systemName):
        ClientSystem.__init__(self, namespace, systemName)
        self.mGameComp = clientApi.GetEngineCompFactory().CreateGame(
            clientApi.GetLevelId()
        )
        self.ListenForEvent(
            clientApi.GetEngineNamespace(),
            clientApi.GetEngineSystemName(),
            "OnKeyPressInGame",
            self,
            self.OnKeyPressInGame,
        )

    def OnKeyPressInGame(self, args):
        # 只响应抬起：按下也会触发一次，按抬起判定可避免长按连发
        if args["isDown"] != "0":
            return
        if args["key"] != str(RELOAD_KEY):
            return
        if args["screenName"] != HUD_SCREEN:
            print("[MCDevHotReload] 按键 %s 仅在游戏主界面生效（当前 %s），已忽略" % (
                str(RELOAD_KEY), args["screenName"]))
            return

        state, detail = ReloadScripts()
        if state == "ok":
            message = MSG_OK
        elif state == "nochange":
            message = MSG_NOCHANGE
        elif state == "unsupported":
            message = MSG_UNSUPPORTED
        else:
            message = MSG_FAILED
        print("[MCDevHotReload] %s %s" % (state, detail))

        if not RELOAD_NOTIFY:
            return

        # 物品栏上方的 tip 是客户端本地可见的，服务端未就绪时也能给反馈
        _TIP(self.mGameComp, message)

        # 同时请服务端在聊天框播报一次（PRD 6.4 要求的提示位置）
        try:
            data = self.CreateEventData()
            data["message"] = message
            self.NotifyToServer(NOTIFY_EVENT, data)
        except Exception:
            import traceback
            traceback.print_exc()
"#;

/// `hotReloadServerSystem.py`：把重载结果播报到聊天框。
const SERVER_SYSTEM_PY: &str = r#"# -*- coding: utf-8 -*-
# MCDevStudio 热重载辅助包：服务端系统（由内核生成，停止测试时随目录一并删除）
import traceback

import mod.server.extraServerApi as serverApi

from .hotReloadConfig import NAMESPACE, CLIENT_SYSTEM_NAME, NOTIFY_EVENT

ServerSystem = serverApi.GetServerSystemCls()

DEFAULT_MESSAGE = "[MCDve]MODSDK脚本已完成热重载！"


class MCDevHotReloadServer(ServerSystem):

    def __init__(self, namespace, systemName):
        ServerSystem.__init__(self, namespace, systemName)
        self.ListenForEvent(
            NAMESPACE,
            CLIENT_SYSTEM_NAME,
            NOTIFY_EVENT,
            self,
            self.OnReloadNotify,
        )

    def OnReloadNotify(self, args):
        # 服务端监听客户端系统事件时，引擎会自动补上发起玩家的 id
        playerId = args["__id__"]
        message = args.get("message", DEFAULT_MESSAGE)
        try:
            # 客户端已经弹过 tip，这里只补聊天框；color 走文档默认值（白色）
            msgComp = serverApi.GetEngineCompFactory().CreateMsg(playerId)
            msgComp.NotifyOneMessage(playerId, message)
        except Exception:
            traceback.print_exc()
"#;

/// 生成整个辅助包的文件列表：`(相对路径, 内容)`。
///
/// 抽成纯函数，便于单测直接校验生成结果，不必碰真实游戏目录。
pub fn build_aux_files(cfg: &AuxConfig) -> Vec<(String, String)> {
    let script = format!("{}/", SCRIPT_DIR);
    vec![
        (
            "manifest.json".to_string(),
            serde_json::to_string_pretty(&serde_json::json!({
                "format_version": 1,
                "header": {
                    "name": "MCDevStudio 热重载",
                    "description": "MCDevStudio 开发测试会话自动部署的热重载辅助包，停止测试后自动删除",
                    "uuid": PACK_UUID,
                    "version": [1, 0, 0],
                    "min_engine_version": [1, 18, 0]
                },
                "modules": [
                    { "type": "data", "uuid": MODULE_UUID, "version": [1, 0, 0] }
                ]
            }))
            .unwrap_or_default(),
        ),
        (format!("{}__init__.py", script), String::new()),
        (format!("{}modMain.py", script), MOD_MAIN_PY.to_string()),
        (format!("{}hotReloadConfig.py", script), build_config_py(cfg)),
        (format!("{}hotReloadActions.py", script), ACTIONS_PY.to_string()),
        (
            format!("{}hotReloadClientSystem.py", script),
            CLIENT_SYSTEM_PY.to_string(),
        ),
        (
            format!("{}hotReloadServerSystem.py", script),
            SERVER_SYSTEM_PY.to_string(),
        ),
    ]
}

/// 删除已部署的辅助包目录。
///
/// 只删 `behavior_packs/mcdevHotReloadPack` 这一条固定路径，且要求目录名完全一致，
/// 不会波及用户自己的包或 MCStudio 的 `BP` / `RP` 链接。
pub fn remove_aux_pack() {
    let Some(game_root) = config::developer_game_dir() else {
        return;
    };
    let dir = game_root.join("behavior_packs").join(AUX_PACK_DIR);
    if dir.file_name().map(|n| n.to_string_lossy() == AUX_PACK_DIR) != Some(true) {
        return;
    }
    if dir.is_dir() {
        let _ = fs::remove_dir_all(&dir);
    }
}

/// 把辅助包写到 `games\com.netease\behavior_packs\mcdevHotReloadPack\`。
///
/// 返回的 `InjectedPack` 由调用方并入世界包清单，游戏启动时按清单加载它。
pub fn install_aux_pack(cfg: &AuxConfig) -> AppResult<InjectedPack> {
    let game_root = config::developer_game_dir().ok_or_else(|| {
        AppError::not_found("找不到开发者包目录 games\\com.netease，无法部署热重载辅助包")
    })?;

    let behavior_root = game_root.join("behavior_packs");
    config::ensure_dir(&behavior_root)?;

    // 先清掉上一次的部署，避免残留旧脚本（尤其是旧配置里的目标目录）
    remove_aux_pack();

    let pack_dir = behavior_root.join(AUX_PACK_DIR);
    config::ensure_dir(&pack_dir)?;

    for (relative, content) in build_aux_files(cfg) {
        let path = pack_dir.join(relative.replace('/', "\\"));
        if let Some(parent) = path.parent() {
            config::ensure_dir(parent)?;
        }
        fs::write(&path, content.as_bytes()).map_err(|e| {
            AppError::io(format!("写入热重载辅助包失败（{}）：{}", path.display(), e))
        })?;
    }

    Ok(InjectedPack {
        dir_name: AUX_PACK_DIR.to_string(),
        uuid: PACK_UUID.to_string(),
        version: vec![1, 0, 0],
        is_behavior: true,
        // 辅助包自己不参与脚本重载（它是执行体，不是被重载的对象），
        // 这里留空表示「没有组件根」。
        component_root: PathBuf::new(),
    })
}

/// 辅助包在磁盘上的绝对路径（未部署时为 None）。
pub fn aux_pack_path() -> Option<PathBuf> {
    config::developer_game_dir().map(|root| root.join("behavior_packs").join(AUX_PACK_DIR))
}

/// 判断一个目录是否是本工具部署的辅助包。
///
/// 停止测试时用它做最后一道确认：目录名对得上才删，防止误删。
pub fn is_aux_pack_dir(path: &Path) -> bool {
    path.file_name()
        .map(|n| n.to_string_lossy() == AUX_PACK_DIR)
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_cfg() -> AuxConfig {
        AuxConfig {
            target_dirs: vec![
                PathBuf::from("C:\\Users\\dev\\Desktop\\Demo\\behavior_pack"),
                PathBuf::from("C:\\Users\\dev\\Desktop\\Demo\\resource_pack"),
            ],
            reload_key: 119,
            notify: true,
        }
    }

    fn file<'a>(files: &'a [(String, String)], name: &str) -> &'a str {
        files
            .iter()
            .find(|(path, _)| path == name)
            .map(|(_, content)| content.as_str())
            .unwrap_or_else(|| panic!("缺少文件 {}", name))
    }

    /// Python 源文件必须带 UTF-8 编码声明：ModSDK 2.7 运行环境在
    /// 没有声明时按 ASCII 解析，源码里的中文注释会直接让 import 失败。
    #[test]
    fn python_files_declare_utf8() {
        let files = build_aux_files(&sample_cfg());
        for (path, content) in &files {
            if !path.ends_with(".py") || content.is_empty() {
                continue;
            }
            assert!(
                content.starts_with("# -*- coding: utf-8 -*-"),
                "{} 首行必须是 UTF-8 编码声明",
                path
            );
        }
    }

    /// 生成的 Python 必须能被 Python 2.7 解析：不能出现 f-string、类型注解、
    /// unicode 前缀等 3.x 或规范禁止的写法。
    #[test]
    fn python_files_avoid_python3_syntax() {
        let files = build_aux_files(&sample_cfg());
        for (path, content) in &files {
            if !path.ends_with(".py") {
                continue;
            }
            assert!(!content.contains("f\""), "{} 不应使用 f-string", path);
            assert!(!content.contains("f'"), "{} 不应使用 f-string", path);
            assert!(
                !content.contains("u\"") && !content.contains("u'"),
                "{} 不应使用 unicode 前缀字符串",
                path
            );
            assert!(!content.contains("async "), "{} 不应使用 async", path);
            assert!(
                !content.contains("-> ") && !content.contains(": str"),
                "{} 不应使用类型注解",
                path
            );
        }
    }

    /// `OnKeyPressInGame` 的 key 是「int 转成的 str」，必须按字符串比较。
    #[test]
    fn key_comparison_is_string_based() {
        let files = build_aux_files(&sample_cfg());
        let client = file(&files, "mcdevHotReloadScript/hotReloadClientSystem.py");
        assert!(
            client.contains("args[\"key\"] != str(RELOAD_KEY)"),
            "按键必须与 str(RELOAD_KEY) 比较，实际：\n{}",
            client
        );
        assert!(
            client.contains("args[\"isDown\"] != \"0\""),
            "必须只响应抬起（isDown == \"0\"）"
        );
        assert!(
            client.contains("HUD_SCREEN"),
            "必须按 screenName 做界面门控"
        );
    }

    /// 目标目录必须写成转义正确的 Python 字面量：反斜杠漏转义会让路径变成
    /// 转义序列（`\b`、`\t`），游戏内静默找不到目录。
    #[test]
    fn target_dirs_are_escaped_python_literals() {
        let files = build_aux_files(&sample_cfg());
        let cfg = file(&files, "mcdevHotReloadScript/hotReloadConfig.py");
        assert!(
            cfg.contains(r#""C:\\Users\\dev\\Desktop\\Demo\\behavior_pack""#),
            "路径反斜杠必须转义，实际：\n{}",
            cfg
        );
        assert!(cfg.contains("RELOAD_KEY = 119"));
        assert!(cfg.contains("RELOAD_NOTIFY = True"));
    }

    /// 提示开关关掉时必须生成 False，否则设置页的开关不生效。
    #[test]
    fn notify_switch_is_written_through() {
        let mut cfg = sample_cfg();
        cfg.notify = false;
        let files = build_aux_files(&cfg);
        let text = file(&files, "mcdevHotReloadScript/hotReloadConfig.py");
        assert!(text.contains("RELOAD_NOTIFY = False"));
    }

    /// 系统类路径必须与 RegisterSystem 的 clsPath 一致，且首段是脚本文件夹名
    /// （官方文档：clsPath 从脚本第一层算起）。
    #[test]
    fn class_paths_match_script_layout() {
        let files = build_aux_files(&sample_cfg());
        let cfg = file(&files, "mcdevHotReloadScript/hotReloadConfig.py");
        assert!(cfg.contains(&format!(
            "CLIENT_CLASS_PATH = \"{}.hotReloadClientSystem.{}\"",
            SCRIPT_DIR, CLIENT_CLASS
        )));
        assert!(cfg.contains(&format!(
            "SERVER_CLASS_PATH = \"{}.hotReloadServerSystem.{}\"",
            SCRIPT_DIR, SERVER_CLASS
        )));

        // 被引用的类必须真实定义在对应文件里
        let client = file(&files, "mcdevHotReloadScript/hotReloadClientSystem.py");
        assert!(client.contains(&format!("class {}(", CLIENT_CLASS)));
        let server = file(&files, "mcdevHotReloadScript/hotReloadServerSystem.py");
        assert!(server.contains(&format!("class {}(", SERVER_CLASS)));

        // modMain 必须注册这两个系统，否则系统类永远不会被实例化
        let mod_main = file(&files, "mcdevHotReloadScript/modMain.py");
        assert!(mod_main.contains("RegisterSystem"));
        assert!(mod_main.contains("Client") && mod_main.contains("Server"));
    }

    /// manifest 必须是行为包（data 模块）且 uuid 固定。
    #[test]
    fn manifest_is_stable_behavior_pack() {
        let files = build_aux_files(&sample_cfg());
        let manifest: serde_json::Value =
            serde_json::from_str(file(&files, "manifest.json")).expect("manifest 必须是合法 JSON");
        assert_eq!(manifest["header"]["uuid"], PACK_UUID);
        assert_eq!(manifest["modules"][0]["type"], "data");
        assert_eq!(manifest["modules"][0]["uuid"], MODULE_UUID);
        // min_engine_version 是数组，写错会导致包被忽略
        assert!(manifest["header"]["min_engine_version"].is_array());
    }

    /// 只有包目录名完全匹配时才允许删除，避免误删用户自己的包。
    #[test]
    fn aux_dir_guard_rejects_other_dirs() {
        assert!(is_aux_pack_dir(Path::new(
            "C:\\Users\\dev\\AppData\\Roaming\\MinecraftPE_Netease\\games\\com.netease\\behavior_packs\\mcdevHotReloadPack"
        )));
        assert!(!is_aux_pack_dir(Path::new("C:\\packs\\BP")));
        assert!(!is_aux_pack_dir(Path::new("C:\\packs\\mcdevHotReloadPack_backup")));
    }

    /// 空目标目录也必须能生成（项目没有脚本包时按键仍要有反馈，
    /// 不能因为 TARGET_MOD_DIRS 为空就生成非法 Python）。
    #[test]
    fn empty_targets_generate_valid_python() {
        let cfg = AuxConfig {
            target_dirs: Vec::new(),
            reload_key: 82,
            notify: false,
        };
        let files = build_aux_files(&cfg);
        let text = file(&files, "mcdevHotReloadScript/hotReloadConfig.py");
        assert!(text.contains("TARGET_MOD_DIRS = []"), "实际：\n{}", text);
    }

    /// 临时导出（仅本机校验用）：把生成结果写到临时目录，供 Python 2.7 解析。
    #[test]
    fn dump_for_python2_check() {
        let Some(root) = std::env::var_os("MCDEV_DUMP_AUX") else {
            return;
        };
        let root = PathBuf::from(root);
        let _ = fs::remove_dir_all(&root);
        let cfg = AuxConfig {
            target_dirs: vec![PathBuf::from(
                "C:\\Users\\dev\\Desktop\\演示 项目\\behavior_pack",
            )],
            reload_key: 119,
            notify: true,
        };
        for (relative, content) in build_aux_files(&cfg) {
            let path = root.join(relative.replace('/', "\\"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, content.as_bytes()).unwrap();
        }
    }

    /// 真机部署校验（手动执行，默认跳过）。
    ///
    /// 会**真实写入** `%APPDATA%\MinecraftPE_Netease\games\com.netease\behavior_packs\`，
    /// 因此默认不跑，只在显式设了 `MCDEV_DEPLOY_AUX=1` 时执行，跑完立刻清理。
    /// 这是在没有游戏进程的情况下验证「部署 → 落盘 → 回收」的唯一途径。
    #[test]
    fn deploy_to_real_game_dir_when_asked() {
        if std::env::var("MCDEV_DEPLOY_AUX").as_deref() != Ok("1") {
            return;
        }
        let Some(game_root) = config::developer_game_dir() else {
            eprintln!("跳过：本机没有 games\\com.netease");
            return;
        };

        let cfg = AuxConfig {
            target_dirs: vec![game_root.join("behavior_packs").join("behavior_pack")],
            reload_key: 119,
            notify: true,
        };
        let pack = install_aux_pack(&cfg).expect("部署应成功");

        let dir = game_root.join("behavior_packs").join(AUX_PACK_DIR);
        assert!(dir.is_dir(), "部署目录必须存在");
        for name in [
            "manifest.json",
            "mcdevHotReloadScript\\modMain.py",
            "mcdevHotReloadScript\\hotReloadConfig.py",
            "mcdevHotReloadScript\\hotReloadClientSystem.py",
            "mcdevHotReloadScript\\hotReloadServerSystem.py",
            "mcdevHotReloadScript\\hotReloadActions.py",
            "mcdevHotReloadScript\\__init__.py",
        ] {
            assert!(dir.join(name).is_file(), "缺少 {} ", name);
        }

        // 配置必须是本次写入的内容，而不是上一次的残留
        let text = fs::read_to_string(dir.join("mcdevHotReloadScript\\hotReloadConfig.py")).unwrap();
        assert!(text.contains("RELOAD_KEY = 119"));
        assert!(
            text.contains("behavior_pack\""),
            "应写入本次的目标包目录，实际：\n{}",
            text
        );

        assert_eq!(pack.dir_name, AUX_PACK_DIR);
        assert_eq!(pack.uuid, PACK_UUID);
        assert!(pack.is_behavior);

        // 回收：目录必须消失，且不误删同级的其它包（BP / behavior_pack）
        let siblings: Vec<String> = fs::read_dir(game_root.join("behavior_packs"))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n != AUX_PACK_DIR)
            .collect();

        remove_aux_pack();
        assert!(!dir.exists(), "回收后辅助包目录必须消失");

        for name in siblings {
            assert!(
                game_root.join("behavior_packs").join(&name).exists(),
                "回收不能波及同级的 {}",
                name
            );
        }
        eprintln!("部署校验通过：{}", dir.display());
    }
}
