//! 方法路由：把 JSON-RPC 方法名映射到具体业务。

use crate::data::config;
use crate::error::{AppError, AppResult};
use crate::domain::game;
use crate::runtime::launch::LaunchRequest;
use crate::domain::project;
use crate::rpc::Request;
use crate::runtime::session;
use crate::domain::world;
use serde_json::{json, Value};
use std::path::PathBuf;

/// `log.history` 的默认分页大小：对应「打开会话先拉最新一页」的交互。
const DEFAULT_LOG_PAGE: u64 = 500;

/// `log.history` 的单页上限。前端窗口本身是有界的（约 2000 行），
/// 一次要超过这个量只会白占带宽与内存，所以在这里夹住。
const MAX_LOG_PAGE: u64 = 2000;

/// 把一次安装的自检结果并入游戏注册表。
///
/// 返回 `true` 表示注册表内容真的变了（需要落盘），`false` 表示这次是空操作。
///
/// **同 id 必须更新而不是跳过**：同一版本可能换了安装路径——比如先装在
/// `gamesA`、目录被外部删掉后状态变 `broken`，用户又重新装到 `gamesB`。
/// 若只判断「id 在表里」就返回，`game.list` 会永远显示那条指向旧坏路径的记录，
/// 用户看到「安装完成」却用不了，且没有任何自愈途径。
/// 覆盖时要**保留 `addedAt`**：那是首次登记时间，反映的是「这个版本什么时候
/// 第一次进列表」，不该被重复安装改写。
///
/// 抽成纯数据函数是为了可单测：真正落盘那层依赖 `LOCALAPPDATA`，单测环境不好隔离。
fn upsert_installed_game(registry: &mut game::GameRegistry, inspected: game::GameVersion) -> bool {
    let id = inspected.id.clone();

    if let Some(existing) = registry.games.iter_mut().find(|g| g.id == id) {
        // 路径与状态都没变时不写盘：重试安装是常见路径，没必要每次重写注册表
        let unchanged = existing.path.eq_ignore_ascii_case(&inspected.path)
            && existing.status == inspected.status
            && existing.client_type == inspected.client_type
            && existing.engines == inspected.engines
            && existing.file_count == inspected.file_count;
        if unchanged {
            return false;
        }

        let added_at = std::mem::take(&mut existing.added_at);
        *existing = inspected;
        existing.added_at = added_at;
        return true;
    }

    registry.games.push(inspected);
    true
}

/// 把刚装好的版本登记进游戏列表（P0-1）。
///
/// 返回是否登记成功。**失败不抛错**：此时 `download.commit` 已经把游戏写到盘上，
/// 让整个安装回报失败会把人引向「重下」，而实际只差一次手动 `game.import`。
/// 因此这里尽力而为，失败只体现在返回值的 `registered: false`。
fn register_installed_game(path: &str) -> bool {
    let dir = PathBuf::from(path);

    // 记录一律由 inspect_dir 生成，不手搓字段：status / clientType / fileCount
    // 的判定口径只应有 game.rs 一处，抄一份必然随着那边改动而漂移。
    let Ok(inspected) = game::inspect_dir(&dir) else {
        return false;
    };

    let Ok(mut registry) = game::load_registry() else {
        return false;
    };
    // 与 game.import 同口径：只有列表原本为空时才顺带设默认版本
    let first_game = registry.games.is_empty();
    let new_id = inspected.id.clone();
    let changed = upsert_installed_game(&mut registry, inspected);

    // 无变化说明这条记录本来就指向刚装好的目录，落盘是多余写
    if changed && game::save_registry(&registry).is_err() {
        return false;
    }

    if first_game {
        // 默认版本属于首启便利，写失败只少一次顺带设置（用户可手动设默认），
        // 不能因此把「已入库」的安装结果改判成失败。
        if let Ok(mut cfg) = config::load_config() {
            if cfg.default_game_id.is_none() {
                cfg.default_game_id = Some(new_id);
                let _ = config::save_config(&cfg);
            }
        }
    }
    true
}

/// 取绝对路径字符串；路径函数失败时向上抛错，不静默返回空串
fn path_string(path: AppResult<PathBuf>, what: &str) -> AppResult<Value> {
    let path = path?;
    if path.as_os_str().is_empty() {
        return Err(AppError::io(format!("无法定位{}，请检查系统环境", what)));
    }
    Ok(json!(path.to_string_lossy().to_string()))
}

pub fn route(req: Request) -> AppResult<Value> {
    match req.method.as_str() {
        // ── 系统 ──
        "core.status" => Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "dataRoot": config::data_root().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
            "gameDataRoot": config::game_data_root().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        })),
        "core.config.get" => {
            let cfg = config::load_config()?;
            Ok(serde_json::to_value(cfg)?)
        }
        "core.config.set" => {
            let mut cfg = config::load_config()?;
            if let Some(patch) = req.get("config") {
                if let Some(v) = patch.get("gameInstallRoot").and_then(Value::as_str) {
                    cfg.game_install_root = v.to_string();
                }
                if let Some(v) = patch.get("defaultGameId") {
                    cfg.default_game_id = v.as_str().map(str::to_string);
                }
                if let Some(v) = patch.get("autoCheckGames").and_then(Value::as_bool) {
                    cfg.auto_check_games = v;
                }
                if let Some(v) = patch.get("hotReloadKey") {
                    // 键码直接存进配置，写错会让游戏内永远匹配不上按键，
                    // 所以在这里做一次校验：必须是合法虚拟键码（见 config）。
                    let code = v
                        .as_u64()
                        .ok_or_else(|| AppError::invalid("热重载按键必须是数字键码"))?;
                    cfg.hot_reload_key = crate::data::config::validate_hot_reload_key(code)?;
                }
                if let Some(v) = patch.get("theme").and_then(Value::as_str) {
                    cfg.theme = v.to_string();
                }
                if let Some(v) = patch.get("projectRoot").and_then(Value::as_str) {
                    cfg.project_root = v.to_string();
                }
                if let Some(v) = patch.get("keepLogin").and_then(Value::as_bool) {
                    cfg.keep_login = v;
                }
                if let Some(v) = patch.get("reloadNotify").and_then(Value::as_bool) {
                    cfg.reload_notify = v;
                }
                if let Some(v) = patch.get("logFilter").and_then(Value::as_bool) {
                    cfg.log_filter = v;
                }
                if let Some(v) = patch.get("reduceMotion").and_then(Value::as_bool) {
                    cfg.reduce_motion = v;
                }
                // ── 外观：字体 ──
                // 存的是逗号分隔的候选列表（回退链）。空串表示用内置默认。
                if let Some(v) = patch.get("uiFont").and_then(Value::as_str) {
                    cfg.ui_font = v.to_string();
                }
                if let Some(v) = patch.get("monoFont").and_then(Value::as_str) {
                    cfg.mono_font = v.to_string();
                }
                // ── 外观：配色方案 ──
                if let Some(v) = patch.get("colorScheme").and_then(Value::as_str) {
                    cfg.color_scheme = v.to_string();
                }
                // CLI 的 dev.default-renderer / dev.default-skin：Desktop 不写这两项，
                // 但读的是同一个结构体，所以它会原样保留（load → patch → save）。
                if let Some(v) = patch.get("defaultRenderer") {
                    let code = v
                        .as_u64()
                        .ok_or_else(|| AppError::invalid("渲染引擎必须是数字（0 = OpenGL，1 = RenderDragon）"))?;
                    if code > 1 {
                        return Err(AppError::invalid("渲染引擎只能是 0（OpenGL）或 1（RenderDragon）"));
                    }
                    cfg.default_renderer = code as u8;
                }
                if let Some(v) = patch.get("defaultSkin").and_then(Value::as_str) {
                    let skin = v.trim().to_ascii_lowercase();
                    if skin != "steve" && skin != "alex" {
                        return Err(AppError::invalid("皮肤只能是 steve 或 alex"));
                    }
                    cfg.default_skin = skin;
                }
            }
            config::save_config(&cfg)?;
            Ok(serde_json::to_value(cfg)?)
        }

        // ── 配色方案 ──
        //
        // 用户把纯 JSON 配色文件放进 %LOCALAPPDATA%\MCDevStudio\themes\，
        // 软件扫描该目录列出方案。这里只读该目录，不接受渲染层传来的任意路径——
        // 否则渲染层能让主进程读任意 .json 文件。
        "theme.list" => {
            let dir = crate::data::theme_scheme::ensure_themes_dir()?;
            let schemes = crate::data::theme_scheme::list_user_schemes()?;
            Ok(json!({
                "dir": dir,
                "schemes": schemes,
            }))
        }

        // 读单个方案：渲染层按 id 取令牌覆盖表。
        "theme.get" => {
            let id = req.str_param("id")?;
            match crate::data::theme_scheme::find_user_scheme(&id)? {
                Some(scheme) => Ok(serde_json::to_value(scheme)?),
                None => Err(AppError::not_found(format!("配色方案不存在：{}", id))),
            }
        }

        // ── 游戏 ──
        "game.list" => {
            let mut registry = game::load_registry()?;
            let cfg = config::load_config()?;
            // 设置页关掉「自动检查版本」时应立刻生效：这里只刷新内存状态，
            // 既不写盘也不改注册表，关掉开关就是纯读。
            if cfg.auto_check_games {
                game::refresh_all(&mut registry)?;
            }
            for item in registry.games.iter_mut() {
                item.default = cfg.default_game_id.as_deref() == Some(item.id.as_str());
            }
            Ok(serde_json::to_value(registry.games)?)
        }
        "game.scanRoot" => {
            let root = req
                .opt_str("root")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| config::load_config().map(|c| c.game_install_root).unwrap_or_default());

            if root.is_empty() {
                return Err(AppError::invalid("尚未配置游戏安装目录"));
            }
            let found = game::scan_root(&PathBuf::from(&root))?;
            Ok(serde_json::to_value(found)?)
        }
        "game.import" => {
            let path = req.str_param("path")?;
            let dir = PathBuf::from(&path);
            let inspected = game::inspect_dir(&dir)?;

            let mut registry = game::load_registry()?;
            if let Some(existing) = registry
                .games
                .iter_mut()
                .find(|g| g.path.eq_ignore_ascii_case(&inspected.path))
            {
                *existing = inspected.clone();
            } else {
                if registry.games.is_empty() {
                    let mut cfg = config::load_config()?;
                    cfg.default_game_id = Some(inspected.id.clone());
                    config::save_config(&cfg)?;
                }
                registry.games.push(inspected.clone());
            }
            game::save_registry(&registry)?;
            Ok(serde_json::to_value(inspected)?)
        }
        "game.remove" => {
            let id = req.str_param("id")?;
            // force 是唯一的外部输入（前端勾选「仍要移除」后置 true）；其余数据都来自注册表
            let force = req.get("force").and_then(Value::as_bool).unwrap_or(false);

            let mut registry = game::load_registry()?;
            let before = registry.games.len();
            registry.games.retain(|g| g.id != id);
            if registry.games.len() == before {
                return Err(AppError::not_found("该游戏版本未在列表中"));
            }

            // 删版本前先确认谁在用：项目对版本的绑定是用户数据，静默清掉等于
            // 让项目下次启动换一个游戏版本，且没有任何提示。
            let mut projects = project::load_registry()?;
            let project_names: Vec<String> = projects
                .projects
                .iter()
                .filter(|p| p.game_id.as_deref() == Some(id.as_str()))
                .map(|p| p.display_name.clone())
                .collect();
            if !project_names.is_empty() && !force {
                return Err(AppError::conflict(format!(
                    "该版本正被以下项目引用：{}。继续移除将清除这些项目的版本绑定。",
                    project_names.join("、")
                ))
                .with_data(json!({ "projects": project_names })));
            }

            // 顺序：先移除版本条目 → 再清项目/世界引用 → 最后改默认版本。
            // 最坏情况只会在中途崩溃时留下「引用指向已删版本」，前端对未知
            // 版本 id 已能降级；反过来先清引用再删版本，崩溃则会留下一个
            // 仍被引用却已消失的版本，用户无从发现。
            game::save_registry(&registry)?;

            if !project_names.is_empty() {
                let now = game::now_iso8601();
                for item in projects.projects.iter_mut() {
                    if item.game_id.as_deref() == Some(id.as_str()) {
                        item.game_id = None;
                        item.updated_at = now.clone();
                    }
                }
                project::save_registry(&projects)?;
            }

            // 世界绑定也要跟着失效，但**只清字段不删存档**：世界本身是用户的
            // 游戏数据，与版本无关，只是「用哪个版本跑」这个绑定没了。
            {
                let mut worlds = world::load_registry()?;
                let mut touched = false;
                for item in worlds.worlds.iter_mut() {
                    if item.game_id.as_deref() == Some(id.as_str()) {
                        item.game_id = None;
                        touched = true;
                    }
                }
                if touched {
                    world::save_registry(&worlds)?;
                }
            }

            // 默认版本被移除时顺延：只认状态为 ok 的版本（缺 exe / 目录已坏
            // 的版本设成默认只会让「开始测试」一按就报错），一个都没有就留空。
            // 无论哪种都不能把已删除的 id 继续当默认。
            let mut cfg = config::load_config()?;
            if cfg.default_game_id.as_deref() == Some(id.as_str()) {
                cfg.default_game_id = registry
                    .games
                    .iter()
                    .find(|g| g.status == "ok")
                    .map(|g| g.id.clone());
                config::save_config(&cfg)?;
            }
            Ok(json!({ "removed": id }))
        }
        "game.setDefault" => {
            let id = req.str_param("id")?;
            let registry = game::load_registry()?;
            if !registry.games.iter().any(|g| g.id == id) {
                return Err(AppError::not_found("该游戏版本未在列表中"));
            }
            let mut cfg = config::load_config()?;
            cfg.default_game_id = Some(id);
            config::save_config(&cfg)?;
            Ok(json!({ "defaultGameId": cfg.default_game_id }))
        }
        "game.refresh" => {
            let mut registry = game::load_registry()?;
            game::refresh_all(&mut registry)?;
            game::save_registry(&registry)?;
            Ok(serde_json::to_value(registry.games)?)
        }

        // ── 项目 ──
        "project.list" => {
            let registry = project::load_registry()?;
            Ok(serde_json::to_value(registry.projects)?)
        }
        "project.create" => {
            let display_name = req.str_param("displayName")?;
            let folder_name = req.str_param("folderName")?;
            let namespace = req.str_param("namespace")?;
            // PRD 5.2：类型（模组/地图）；模板不再是固定枚举，而是模板系统里的一个 id
            let kind = req
                .opt_str("type")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "mod".to_string());
            if kind != "mod" && kind != "map" {
                return Err(AppError::invalid("项目类型只能是 mod 或 map"));
            }

            // 任何项目都必须基于模板创建（docs/模板系统.md 4.6）。
            // 这里不接受旧的 blank/item/block 字符串：那些值不在模板 id 空间里，
            // 静默当成内置模板会把「模板已被删除」伪装成「用了空白模板」。
            let template_id = req
                .opt_str("templateId")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::invalid("请先选择模板"))?;
            let builtin_root = req.opt_str("builtinRoot").filter(|s| !s.is_empty());

            let root = req
                .opt_str("root")
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    let cfg = config::load_config().ok()?;
                    Some(cfg.project_root).filter(|s| !s.is_empty())
                })
                .ok_or_else(|| AppError::invalid("请先选择项目存放位置"))?;

            // 名字与命名空间先校验，避免在磁盘上建了一半才发现参数非法
            project::validate_folder_name(&folder_name)?;
            project::validate_namespace(&namespace)?;

            let builtin_path = builtin_root.as_ref().map(PathBuf::from);
            let (template_dir, project_root_name) =
                crate::domain::template::resolve_template(&template_id, builtin_path.as_deref())?;

            let target = PathBuf::from(&root).join(&folder_name);
            crate::domain::template::instantiate_template(
                &template_dir,
                &project_root_name,
                &target,
                &display_name,
                &folder_name,
                &namespace,
            )?;

            let mut record = project::inspect_project_dir(&target, &namespace, &display_name)?;
            record.kind = kind;
            record.template = template_id;

            let mut registry = project::load_registry()?;
            registry.projects.push(record.clone());
            project::save_registry(&registry)?;

            Ok(serde_json::to_value(record)?)
        }
        "project.probe" => {
            let path = req.str_param("path")?;
            let probe = project::probe_import_dir(&PathBuf::from(&path))?;

            // 已在列表里的目录直接在这一步拦下，避免用户填完表才失败
            let registry = project::load_registry()?;
            if registry
                .projects
                .iter()
                .any(|p| p.path.eq_ignore_ascii_case(&probe.path))
            {
                return Err(AppError::conflict("该项目已在列表中"));
            }

            Ok(serde_json::to_value(probe)?)
        }
        "project.scanDirs" => {
            // 批量导入候选枚举：勾选「导入 <上级目录> 中全部的包」后，
            // 前端先把上级目录下符合项目结构的一级子目录列出来让用户确认。
            //
            // 这里**不做 registry 去重**：已导入的项目由前端在逐项导入时跳过，
            // 与「导入游戏」的批量模式一致。内核若在这里过滤，前端就拿不到
            // 「哪些已存在」的信息，没法给用户展示「N 个已导入、M 个新增」。
            let path = req.str_param("path")?;
            let candidates = project::scan_project_dirs(&PathBuf::from(&path))?;
            Ok(serde_json::to_value(candidates)?)
        }
        "project.import" => {
            let path = req.str_param("path")?;
            let namespace = req.opt_str("namespace").unwrap_or_default();
            let display_name = req.opt_str("displayName").unwrap_or_default();
            let dir = PathBuf::from(&path);

            // 弹窗里命名空间可留空（表示未设），非空时必须合法
            if !namespace.is_empty() {
                project::validate_namespace(&namespace)?;
            }

            let record = project::inspect_project_dir(&dir, &namespace, &display_name)?;

            let mut registry = project::load_registry()?;
            if registry
                .projects
                .iter()
                .any(|p| p.path.eq_ignore_ascii_case(&record.path))
            {
                return Err(AppError::conflict("该项目已在列表中"));
            }
            registry.projects.push(record.clone());
            project::save_registry(&registry)?;
            Ok(serde_json::to_value(record)?)
        }
        "project.remove" => {
            let id = req.str_param("id")?;
            let mut registry = project::load_registry()?;
            let before = registry.projects.len();
            registry.projects.retain(|p| p.id != id);
            if registry.projects.len() == before {
                return Err(AppError::not_found("项目不存在"));
            }
            project::save_registry(&registry)?;
            Ok(json!({ "removed": id }))
        }
        "project.delete" => {
            let id = req.str_param("id")?;
            let mut registry = project::load_registry()?;

            let record = registry
                .projects
                .iter()
                .find(|p| p.id == id)
                .cloned()
                .ok_or_else(|| AppError::not_found("项目不存在"))?;

            // 先删磁盘再注销登记：删失败时登记还在，用户能看到项目并重试
            project::delete_project_dir(&PathBuf::from(&record.path))?;

            registry.projects.retain(|p| p.id != id);
            project::save_registry(&registry)?;

            Ok(json!({ "deleted": id, "path": record.path }))
        }
        "project.pin" => {
            let id = req.str_param("id")?;
            let pinned = req
                .get("pinned")
                .and_then(Value::as_bool)
                .ok_or_else(|| AppError::invalid("缺少 pinned 参数"))?;

            let mut registry = project::load_registry()?;
            let item = registry
                .projects
                .iter_mut()
                .find(|p| p.id == id)
                .ok_or_else(|| AppError::not_found("项目不存在"))?;
            item.pinned = pinned;
            item.updated_at = game::now_iso8601();
            project::save_registry(&registry)?;
            Ok(json!({ "id": id, "pinned": pinned }))
        }
        "project.update" => {
            let id = req.str_param("id")?;
            let mut registry = project::load_registry()?;

            // 先在独立作用域内完成修改，避免与 save_registry 的可变借用冲突
            let snapshot = {
                let item = registry
                    .projects
                    .iter_mut()
                    .find(|p| p.id == id)
                    .ok_or_else(|| AppError::not_found("项目不存在"))?;

                if let Some(v) = req.opt_str("gameId") {
                    item.game_id = if v.is_empty() { None } else { Some(v) };
                }
                if let Some(v) = req.opt_str("lastWorldId") {
                    item.last_world_id = if v.is_empty() { None } else { Some(v) };
                }
                if let Some(v) = req.opt_str("namespace") {
                    if !v.is_empty() {
                        project::validate_namespace(&v)?;
                        item.namespace = v;
                    }
                }
                if let Some(v) = req.opt_str("displayName") {
                    if !v.is_empty() {
                        item.display_name = v;
                    }
                }
                item.updated_at = game::now_iso8601();
                item.clone()
            };

            project::save_registry(&registry)?;
            Ok(serde_json::to_value(snapshot)?)
        }

        // ── 模板 ──
        //
        // 模板系统取代了原来的「新建项目脚手架」：任何项目都从模板实例化而来
        // （docs/模板系统.md）。zip 解压在主进程（内核零依赖没有 zip 库），
        // 这里只做校验、转正、生成与实例化。
        "template.list" => {
            let builtin_root = req.opt_str("builtinRoot").filter(|s| !s.is_empty());
            let path = builtin_root.as_ref().map(PathBuf::from);
            let list = crate::domain::template::list_templates(path.as_deref())?;
            Ok(json!({ "templates": list }))
        }
        "template.probe" => {
            // 只读校验：不写注册表、不动目录。暂存目录的清理由主进程负责。
            let staging = PathBuf::from(req.str_param("staging")?);
            let probe = crate::domain::template::probe_template_dir(&staging)?;
            Ok(serde_json::to_value(probe)?)
        }
        "template.import" => {
            let staging = PathBuf::from(req.str_param("staging")?);
            let id = req.str_param("id")?;
            let name = req.str_param("name")?;
            let description = req.opt_str("description").unwrap_or_default();
            let info = crate::domain::template::import_template(&staging, &id, &name, &description)?;
            Ok(serde_json::to_value(info)?)
        }
        "template.remove" => {
            let id = req.str_param("id")?;
            crate::domain::template::remove_template(&id)?;
            Ok(json!({ "removed": id }))
        }
        "template.fromProject" => {
            let project_id = req.str_param("projectId")?;
            let id = req.str_param("id")?;
            let name = req.str_param("name")?;
            let info = crate::domain::template::create_from_project(&project_id, &id, &name)?;
            Ok(serde_json::to_value(info)?)
        }

        // ── 世界 ──
        "world.list" => {
            let registry = world::load_registry()?;
            let list = world::scan_worlds(&registry)?;
            Ok(serde_json::to_value(list)?)
        }
        "world.bind" => {
            let level_id = req.str_param("levelId")?;
            world::validate_level_id(&level_id)?;
            let project_id = req.opt_str("projectId");
            let display_name = req.opt_str("displayName");

            let mut registry = world::load_registry()?;
            if let Some(existing) = registry
                .worlds
                .iter_mut()
                .find(|w| w.level_id == level_id)
            {
                if project_id.is_some() {
                    existing.project_id = project_id;
                }
                if let Some(name) = display_name {
                    existing.display_name = name;
                }
            } else {
                registry.worlds.push(world::World {
                    level_id: level_id.clone(),
                    project_id,
                    display_name: display_name.unwrap_or_else(|| level_id.clone()),
                    last_played_at: Some(game::now_iso8601()),
                    size_mb: 0.0,
                    game_id: None,
                    options: None,
                });
            }
            world::save_registry(&registry)?;
            Ok(json!({ "levelId": level_id }))
        }
        "world.unbind" => {
            let level_id = req.str_param("levelId")?;
            let mut registry = world::load_registry()?;
            registry.worlds.retain(|w| w.level_id != level_id);
            world::save_registry(&registry)?;
            Ok(json!({ "removed": level_id }))
        }
        "world.newLevelId" => Ok(json!({ "levelId": world::new_level_id() })),
        // 登记一个「尚未生成存档」的世界。命令行 `world create` 走这条：
        // 存档目录只能由游戏在首次启动时创建，命令行无法凭空造出一个合法存档。
        "world.create" => {
            let level_id = req
                .opt_str("levelId")
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(world::new_level_id);
            let project_id = req.opt_str("projectId").filter(|s| !s.is_empty());
            let display_name = req.opt_str("displayName").unwrap_or_default();
            let options = req.get("options").cloned().filter(|v| !v.is_null());
            let record = world::create(&level_id, project_id, &display_name, options)?;
            Ok(serde_json::to_value(record)?)
        }
        // 只读注册表的世界列表（含未生成存档的条目）。
        // `world.list` 扫的是磁盘，命令行刚登记的世界在首次开测前扫不到，
        // 所以世界管理命令一律以注册表为事实来源，`exists` 表示存档是否已生成。
        "world.listRegistered" => {
            let registry = world::load_registry()?;
            let mut list = registry.worlds;
            list.sort_by(|a, b| b.last_played_at.cmp(&a.last_played_at));
            let items: Vec<Value> = list
                .into_iter()
                .map(|item| {
                    let exists = world::world_exists(&item.level_id);
                    let mut value = serde_json::to_value(&item).unwrap_or(Value::Null);
                    if let Some(obj) = value.as_object_mut() {
                        obj.insert("exists".to_string(), json!(exists));
                    }
                    value
                })
                .collect();
            Ok(json!({ "worlds": items }))
        }
        "world.export" => {
            // 导出把整个存档目录复制到用户指定位置，targetDir 是外部路径，
            // 只能是目录：文件名由 levelId 决定，避免同名存档互相覆盖到意外位置。
            let level_id = req.str_param("levelId")?;
            let target_dir = PathBuf::from(req.str_param("targetDir")?);
            let target = world::export_world(&level_id, &target_dir)?;
            Ok(json!({ "path": target.to_string_lossy().to_string() }))
        }

        // ── 登录态（凭据加解密在主进程，内核只做落盘） ──
        "auth.session.get" => crate::domain::auth::session_state(),
        "auth.session.set" => {
            let session = req
                .get("session")
                .cloned()
                .ok_or_else(|| AppError::invalid("缺少参数 session"))?;
            crate::domain::auth::save_session(&session)?;
            crate::domain::auth::session_state()
        }
        "auth.session.clear" => {
            crate::domain::auth::clear_session()?;
            Ok(json!({ "state": "anonymous" }))
        }

        // ── 下载安装：路径规划、校验、原子提交 ──
        // 只返回主进程实际消费的路径：downloads 用于缓存落点，
        // games 作为安装根的兜底。auth / stage 不在此暴露（主进程
        // 不经此通道取用，避免契约与实现漂移）。
        "download.paths" => Ok(json!({
            "downloads": path_string(config::downloads_dir(), "下载缓存目录")?,
            "games": path_string(config::games_dir(), "游戏安装目录")?,
        })),
        // ── 校验：同步解析参数，真正的读盘/删除在后台线程，结果走 stdout 通知 ──
        //
        // 与导出同款节奏：这里只做「能立刻判定对错」的事（参数、清单格式），
        // 返回 `{ started: true }` 后立即交还主循环，校验线程通过
        // `download.check.progress / done / failed / cancelled` 四条通知汇报进度与结局。
        "download.check" => {
            let stage = PathBuf::from(req.str_param("stage")?);
            let patch_text = req.str_param("patchText")?;
            // 暂存目录由调用方（主进程）先建好；不存在是调用顺序错误，直接报错
            crate::transfer::download::start_check(&stage, &patch_text)?;
            Ok(json!({ "started": true }))
        }
        "download.check.cancel" => {
            // 幂等：没有任务时也返回成功，前端不必先查询再取消
            crate::transfer::download::cancel_check()?;
            Ok(json!({ "cancelled": true }))
        }
        "download.commit" => {
            let stage = PathBuf::from(req.str_param("stage")?);
            let version = req.str_param("version")?;
            // root 缺省时回落到软件数据目录下的 games/
            let install_root = match req.opt_str("root").filter(|s| !s.is_empty()) {
                Some(root) => PathBuf::from(root),
                None => config::games_dir()?,
            };
            let patch_text = req.str_param("patchText")?;
            let meta = req.get("meta").cloned();

            let report = crate::transfer::download::commit(
                &stage,
                &version,
                &install_root,
                meta.as_ref(),
                &patch_text,
            )?;

            // 装完立刻登记，用户才不用再去「手动导入」一遍。commit 成功即磁盘
            // 已就位，登记失败只报 registered:false，不能否定安装结果。
            let registered = register_installed_game(&report.path);

            let mut value = serde_json::to_value(&report)?;
            if let Some(obj) = value.as_object_mut() {
                obj.insert("registered".to_string(), json!(registered));
            }
            Ok(value)
        }

        // ── 导出：校验 + 扫清单（同步），打包在独立线程跑，进度走 stdout 通知 ──
        //
        // 这里只做「能立刻判定对错」的事：参数、目录、包结构、必备条目。
        // 真正的写盘全部交给后台线程，否则主循环会被卡住，连取消都收不到。
        "export.project" => {
            let project_id = req.str_param("projectId")?;
            let target_zip = req.str_param("targetZip")?;
            let use_gitignore = req
                .get("useGitignore")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            crate::transfer::export::start_project(&project_id, &target_zip, use_gitignore)?;
            Ok(json!({ "started": true }))
        }
        "export.world" => {
            let level_id = req.str_param("levelId")?;
            let target_zip = req.str_param("targetZip")?;
            let embed_packs = req
                .get("embedPacks")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let use_gitignore = req
                .get("useGitignore")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            crate::transfer::export::start_world(&level_id, &target_zip, embed_packs, use_gitignore)?;
            Ok(json!({ "started": true }))
        }
        "export.cancel" => {
            // 幂等：没有任务时也返回成功，前端不必先查询再取消
            crate::transfer::export::cancel()?;
            Ok(json!({ "cancelled": true }))
        }

        // ── 测试 ──
        "test.start" => {
            let project_id = req.str_param("projectId")?;
            let game_id = req.str_param("gameId")?;
            let level_id = req.str_param("levelId")?;

            world::validate_level_id(&level_id)?;

            let world_options: crate::runtime::launch::WorldOptions = req
                .get("world")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| AppError::invalid(format!("世界参数格式错误：{}", e)))?
                .unwrap_or_default();

            // 热重载键位与提示开关来自全局配置（PRD 6.4：在设置页配置），
            // 不由前端逐次下发——否则两处状态会打架。
            let cfg = config::load_config()?;

            let launch_req = LaunchRequest {
                project_id: project_id.clone(),
                game_id: game_id.clone(),
                level_id: level_id.clone(),
                player_name: req.opt_str("playerName").unwrap_or_default(),
                skin: req.opt_str("skin").unwrap_or_else(|| "steve".to_string()),
                // 皮肤路径由 session 依据游戏目录算出，这里留空
                skin_path: String::new(),
                render_engine: req
                    .get("renderEngine")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u8,
                world: world_options,
                // PRD 6.2「加载模组」：当前项目之外要一起加载的项目 id
                mod_project_ids: req
                    .get("modProjectIds")
                    .and_then(Value::as_array)
                    .map(|list| {
                        list.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
                reload_key: cfg.hot_reload_key,
                reload_notify: cfg.reload_notify,
            };

            // 登录 token 与 user_id 先读配置；未登录时用占位值保证可启动本地测试
            let (token, user_id) = crate::domain::auth::session_credentials(&cfg);

            // 把「本次用的是谁的凭据」写进日志缓冲，测试日志窗里能直接看到。
            // 没有这条日志，就没法从行为上区分「真登录态生效」和「静默回退占位」——
            // 而下游 cppconfig 并不消费 token（见 session_credentials 注释），
            // 日志是当前唯一可观测的信号。只写昵称/邮箱，绝不写 token/cookie。
            match crate::domain::auth::credential_source_state() {
                crate::domain::auth::CredentialSource::Account => {
                    let label =
                        crate::domain::auth::current_user_label().unwrap_or_else(|| "未知账号".to_string());
                    crate::runtime::logbuf::push("system", &format!("登录态：已使用账号 {} 的凭据", label));
                }
                crate::domain::auth::CredentialSource::Placeholder => {
                    crate::runtime::logbuf::push("system", "登录态：未登录，测试使用本地占位凭据");
                }
            }

            // 两个服务各占一个端口；session 内部会真正 bind 并返回实际端口
            let log_port = session::pick_free_port();
            let launcher_port = session::pick_free_port_from(log_port + 1);

            let outcome = session::start(launch_req, &token, user_id, log_port, launcher_port)?;

            // 把新世界登记到注册表
            if let Ok(mut reg) = world::load_registry() {
                if !reg.worlds.iter().any(|w| w.level_id == level_id) {
                    reg.worlds.push(world::World {
                        level_id: level_id.clone(),
                        project_id: Some(project_id),
                        display_name: level_id.clone(),
                        last_played_at: Some(game::now_iso8601()),
                        size_mb: 0.0,
                        game_id: Some(game_id),
                        options: None,
                    });
                    let _ = world::save_registry(&reg);
                }
            }

            Ok(json!({
                "pid": outcome.pid,
                "levelId": outcome.level_id,
                "configPath": outcome.config_path,
                "worldDir": outcome.world_dir,
                "logPort": outcome.log_port,
                // 注入失败原因：前端据此提示「模组没加载」，不再静默
                "packFailures": outcome.pack_failures,
                "injectedPacks": outcome.injected_packs,
                // 热重载辅助包是否就位 + 本次生效的键码
                "hotReloadReady": outcome.hot_reload_ready,
                "hotReloadKey": outcome.hot_reload_key,
            }))
        }
        "test.stop" => {
            session::stop()?;
            Ok(json!({ "stopped": true }))
        }
        "test.status" => Ok(session::status()),

        // ── 热重载 ──
        //
        // 游戏内的按键链路是「辅助行为包 → 引擎内部接口」，内核不参与。
        // 这里只提供两个查询/运维入口：辅助包是否已部署、如何清除残留。
        "hotreload.status" => {
            let cfg = config::load_config()?;
            let path = crate::runtime::hotreload::aux_pack_path();
            let deployed = path.as_ref().map(|p| p.is_dir()).unwrap_or(false);
            Ok(json!({
                "ready": deployed,
                "path": path.map(|p| p.to_string_lossy().to_string()),
                "reloadKey": cfg.hot_reload_key,
                "notify": cfg.reload_notify,
                "running": session::is_running(),
            }))
        }
        "hotreload.cleanup" => {
            // 只在没有测试会话时清理：运行中删辅助包会让本次会话的按键失效
            if session::is_running() {
                return Err(AppError::conflict(
                    "测试正在运行，热重载辅助包不能清理，请先停止测试",
                ));
            }
            crate::runtime::hotreload::remove_aux_pack();
            Ok(json!({ "removed": true }))
        }

        // ── 日志（按会话分桶，前端一次只看一个会话） ──
        "log.sessions" => {
            // 只列真实会话，不含游离桶：「还没跑过测试时的启动期日志」不是一次会话，
            // 混进下拉框只会让用户困惑；那种情况由 log.history 的默认解析兜住。
            Ok(json!({ "sessions": crate::runtime::logbuf::session_list() }))
        }
        "log.history" => {
            let session_id = req
                .get("sessionId")
                .and_then(Value::as_u64)
                .unwrap_or_else(crate::runtime::logbuf::resolve_default);
            let offset = req.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            // limit 上限 2000：前端窗口本身就是有界的，一次要更多只会白占带宽与内存；
            // 默认 500 对应「打开会话先拉尾部一页」的交互。
            let limit = req
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_LOG_PAGE)
                .clamp(1, MAX_LOG_PAGE) as usize;

            let page = crate::runtime::logbuf::history(session_id, offset, limit);
            if !page.session_known {
                // 被 LRU 回收的会话必须给可读错误，不能伪装成「空会话」：
                // 否则前端会把「会话已被回收」显示成「这次测试没有日志」。
                return Err(AppError::not_found(
                    "该会话的日志已被回收（只保留最近 8 个会话）",
                )
                .with_data(json!({ "sessionId": session_id, "reason": "session_reaped" })));
            }

            // hasMore：偏移之后还有没有行。前端据此决定滚到顶部时要不要再翻页，
            // 避免「已经到最早一页还在反复请求」。
            let has_more = offset + page.lines.len() < page.total;
            Ok(json!({
                "sessionId": session_id,
                "lines": page.lines,
                "latestSeq": page.latest_seq,
                "total": page.total,
                "offset": offset,
                "limit": limit,
                "hasMore": has_more,
            }))
        }
        "log.since" => {
            let session_id = req
                .get("sessionId")
                .and_then(Value::as_u64)
                .unwrap_or_else(crate::runtime::logbuf::resolve_default);
            let seq = req.get("seq").and_then(Value::as_u64).unwrap_or(0);

            let page = crate::runtime::logbuf::since(session_id, seq);
            if !page.session_known {
                return Err(AppError::not_found(
                    "该会话的日志已被回收（只保留最近 8 个会话）",
                )
                .with_data(json!({ "sessionId": session_id, "reason": "session_reaped" })));
            }

            Ok(json!({
                "sessionId": session_id,
                "lines": page.lines,
                "latestSeq": page.latest_seq,
            }))
        }
        "log.clear" => {
            // 无 sessionId 时清默认会话，而不是把所有会话一起清掉：
            // 前端「清屏」按钮的语义就是清当前正在看的这一个。
            let session_id = req
                .get("sessionId")
                .and_then(Value::as_u64)
                .unwrap_or_else(crate::runtime::logbuf::resolve_default);
            crate::runtime::logbuf::clear(session_id);
            Ok(json!({ "cleared": true, "sessionId": session_id }))
        }
        "log.count" => {
            let session_id = req
                .get("sessionId")
                .and_then(Value::as_u64)
                .unwrap_or_else(crate::runtime::logbuf::resolve_default);
            Ok(json!({
                "count": crate::runtime::logbuf::count(session_id),
                "sessionId": session_id,
            }))
        }

        _ => Err(AppError::new(
            crate::error::ErrorKind::Unsupported,
            format!("未实现的方法：{}", req.method),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一条与 `game::inspect_dir` 输出同形状的记录，避免测试依赖真实游戏目录
    fn fake_game(id: &str, path: &str, status: &str, file_count: u32) -> game::GameVersion {
        game::GameVersion {
            id: id.to_string(),
            version: id.to_string(),
            path: path.to_string(),
            client_type: "opengl".to_string(),
            engines: vec!["opengl".to_string()],
            status: status.to_string(),
            added_at: "2026-01-01T00:00:00Z".to_string(),
            default: false,
            file_count,
        }
    }

    /// 回归点（审查 B3）：同版本换了安装路径时必须更新条目。
    ///
    /// 旧实现只要 `id` 在表里就直接返回，于是「旧目录被删成 broken → 重装到新路径」
    /// 会永远显示旧坏路径，用户看到安装完成却用不了。
    #[test]
    fn upsert_replaces_path_for_same_id_and_keeps_added_at() {
        let mut registry = game::GameRegistry::default();
        registry
            .games
            .push(fake_game("3.10.0.1", "D:/gamesA/3.10.0.1", "ok", 10));
        // 模拟「旧目录被外部删掉」后 list 刷新出的 broken 记录
        registry.games[0].status = "broken".to_string();
        let original_added_at = registry.games[0].added_at.clone();

        let fresh = fake_game("3.10.0.1", "D:/gamesB/3.10.0.1", "ok", 42);
        let changed = upsert_installed_game(&mut registry, fresh);

        assert!(changed, "路径/状态变了必须落盘");
        assert_eq!(registry.games.len(), 1, "同版本不能重复入列");
        assert_eq!(registry.games[0].path, "D:/gamesB/3.10.0.1");
        assert_eq!(registry.games[0].status, "ok");
        assert_eq!(registry.games[0].file_count, 42);
        assert_eq!(
            registry.games[0].added_at, original_added_at,
            "addedAt 是首次登记时间，不能被重复安装改写"
        );
    }

    /// 重复安装到同一路径且状态不变时是空操作，不值得重写注册表
    #[test]
    fn upsert_is_noop_when_nothing_changed() {
        let mut registry = game::GameRegistry::default();
        registry
            .games
            .push(fake_game("3.10.0.2", "D:/games/3.10.0.2", "ok", 5));

        let same = fake_game("3.10.0.2", "D:/games/3.10.0.2", "ok", 5);
        assert!(!upsert_installed_game(&mut registry, same));

        // 路径大小写不同在 Windows 上是同一个目录，不该被当成变化
        let cased = fake_game("3.10.0.2", "d:/GAMES/3.10.0.2", "ok", 5);
        assert!(!upsert_installed_game(&mut registry, cased));
        assert_eq!(registry.games.len(), 1);
    }

    /// 新版本正常追加，不影响已有条目
    #[test]
    fn upsert_appends_new_version() {
        let mut registry = game::GameRegistry::default();
        registry
            .games
            .push(fake_game("1.0.0.1", "D:/games/1.0.0.1", "ok", 1));

        let added = fake_game("2.0.0.1", "D:/games/2.0.0.1", "ok", 2);
        assert!(upsert_installed_game(&mut registry, added));

        assert_eq!(registry.games.len(), 2);
        assert_eq!(registry.games[0].id, "1.0.0.1");
        assert_eq!(registry.games[1].id, "2.0.0.1");
    }
}
