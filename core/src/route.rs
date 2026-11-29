//! 方法路由：把 JSON-RPC 方法名映射到具体业务。

use crate::config;
use crate::error::{AppError, AppResult};
use crate::game;
use crate::launch::LaunchRequest;
use crate::project;
use crate::rpc::Request;
use crate::session;
use crate::world;
use serde_json::{json, Value};
use std::path::PathBuf;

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
                    cfg.hot_reload_key = crate::config::validate_hot_reload_key(code)?;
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
            }
            config::save_config(&cfg)?;
            Ok(serde_json::to_value(cfg)?)
        }

        // ── 游戏 ──
        "game.list" => {
            let mut registry = game::load_registry()?;
            let cfg = config::load_config()?;
            game::refresh_all(&mut registry)?;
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
            let mut registry = game::load_registry()?;
            let before = registry.games.len();
            registry.games.retain(|g| g.id != id);
            if registry.games.len() == before {
                return Err(AppError::not_found("该游戏版本未在列表中"));
            }
            game::save_registry(&registry)?;

            // 默认版本被移除时顺延到第一个可用项
            let mut cfg = config::load_config()?;
            if cfg.default_game_id.as_deref() == Some(id.as_str()) {
                cfg.default_game_id = registry.games.first().map(|g| g.id.clone());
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
                crate::template::resolve_template(&template_id, builtin_path.as_deref())?;

            let target = PathBuf::from(&root).join(&folder_name);
            crate::template::instantiate_template(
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
            let list = crate::template::list_templates(path.as_deref())?;
            Ok(json!({ "templates": list }))
        }
        "template.probe" => {
            // 只读校验：不写注册表、不动目录。暂存目录的清理由主进程负责。
            let staging = PathBuf::from(req.str_param("staging")?);
            let probe = crate::template::probe_template_dir(&staging)?;
            Ok(serde_json::to_value(probe)?)
        }
        "template.import" => {
            let staging = PathBuf::from(req.str_param("staging")?);
            let id = req.str_param("id")?;
            let name = req.str_param("name")?;
            let description = req.opt_str("description").unwrap_or_default();
            let info = crate::template::import_template(&staging, &id, &name, &description)?;
            Ok(serde_json::to_value(info)?)
        }
        "template.remove" => {
            let id = req.str_param("id")?;
            crate::template::remove_template(&id)?;
            Ok(json!({ "removed": id }))
        }
        "template.fromProject" => {
            let project_id = req.str_param("projectId")?;
            let id = req.str_param("id")?;
            let name = req.str_param("name")?;
            let info = crate::template::create_from_project(&project_id, &id, &name)?;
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

        // ── 登录态（凭据加解密在主进程，内核只做落盘） ──
        "auth.session.get" => crate::auth::session_state(),
        "auth.session.set" => {
            let session = req
                .get("session")
                .cloned()
                .ok_or_else(|| AppError::invalid("缺少参数 session"))?;
            crate::auth::save_session(&session)?;
            crate::auth::session_state()
        }
        "auth.session.clear" => {
            crate::auth::clear_session()?;
            Ok(json!({ "state": "anonymous" }))
        }

        // ── 下载安装：路径规划、校验、原子提交 ──
        "download.paths" => Ok(json!({
            "auth": path_string(config::auth_dir(), "登录凭据目录")?,
            "downloads": path_string(config::downloads_dir(), "下载缓存目录")?,
            "games": path_string(config::games_dir(), "游戏安装目录")?,
            "stage": path_string(config::stage_dir(), "解压暂存目录")?,
        })),
        "download.check" => {
            let stage = PathBuf::from(req.str_param("stage")?);
            let patch_text = req.str_param("patchText")?;
            // 暂存目录由调用方（主进程）先建好；不存在是调用顺序错误，直接报错
            let report = crate::download::check(&stage, &patch_text)?;
            Ok(serde_json::to_value(report)?)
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

            let report = crate::download::commit(
                &stage,
                &version,
                &install_root,
                meta.as_ref(),
                &patch_text,
            )?;
            Ok(serde_json::to_value(report)?)
        }

        // ── 测试 ──
        "test.start" => {
            let project_id = req.str_param("projectId")?;
            let game_id = req.str_param("gameId")?;
            let level_id = req.str_param("levelId")?;

            world::validate_level_id(&level_id)?;

            let world_options: crate::launch::WorldOptions = req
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
                fresh_world: req
                    .get("freshWorld")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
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
            let (token, user_id) = crate::auth::session_credentials(&cfg);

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
            let path = crate::hotreload::aux_pack_path();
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
            crate::hotreload::remove_aux_pack();
            Ok(json!({ "removed": true }))
        }

        // ── 日志 ──
        "log.history" => {
            let lines = crate::logbuf::history();
            Ok(json!({
                "lines": lines,
                "latestSeq": crate::logbuf::latest_seq(),
                "count": lines.len(),
            }))
        }
        "log.since" => {
            let seq = req.get("seq").and_then(Value::as_u64).unwrap_or(0);
            let lines = crate::logbuf::since(seq);
            Ok(json!({
                "lines": lines,
                "latestSeq": crate::logbuf::latest_seq(),
            }))
        }
        "log.clear" => {
            crate::logbuf::clear();
            Ok(json!({ "cleared": true }))
        }
        "log.count" => Ok(json!({ "count": crate::logbuf::count() })),

        _ => Err(AppError::new(
            crate::error::ErrorKind::Unsupported,
            format!("未实现的方法：{}", req.method),
        )),
    }
}
