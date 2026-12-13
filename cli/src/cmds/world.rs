//! `mcdve world …`：项目关联的测试世界（CLI-PRD 第 7 章）。
//!
//! 一条硬规则（PRD 7.1 / 7.3）：**所有世界命令都必须带项目上下文**，
//! 不存在「对所有项目的世界一视同仁」的操作。因此每个子命令都有 `--project`。
//!
//! 另一条必须知道的事实：存档目录由游戏在首次启动时创建，命令行无法凭空造出
//! 一个合法存档。所以 `world create` 是「登记 + 记住首启参数」，
//! 真正落盘发生在第一次 `dev test`。

use crate::cmds::Ctx;
use crate::core_api;
use crate::decode;
use crate::error::{CliError, CliResult};
use crate::model;
use crate::out::Status;
use crate::prompt;
use clap::Subcommand;
use serde_json::{json, Value};
use std::path::PathBuf;

#[derive(Subcommand)]
pub enum WorldCmd {
    /// 列出项目关联的世界
    List {
        #[arg(long, value_name = "PROJECT")]
        project: String,
    },
    /// 为项目创建（登记）一个测试世界
    Create {
        #[arg(long, value_name = "PROJECT")]
        project: String,
        /// 世界名称
        #[arg(long, value_name = "NAME")]
        name: Option<String>,
        /// 游戏模式：creative / survival
        #[arg(long = "game-mode", value_name = "MODE")]
        game_mode: Option<String>,
        /// 难度：peaceful / easy / normal / hard
        #[arg(long, value_name = "LEVEL")]
        difficulty: Option<String>,
        /// 是否启用作弊
        #[arg(long, value_name = "BOOL")]
        cheats: Option<String>,
        /// 世界种子（留空随机）
        #[arg(long, value_name = "SEED")]
        seed: Option<String>,
        /// 默认权限等级：member / visitor / operator / custom
        #[arg(long, value_name = "LEVEL")]
        permission: Option<String>,
        /// 世界类型：infinite / flat
        #[arg(long = "world-type", value_name = "TYPE")]
        world_type: Option<String>,
        /// 出生点带地图
        #[arg(long = "start-with-map")]
        start_with_map: bool,
        /// 奖励箱
        #[arg(long = "bonus-items")]
        bonus_items: bool,
        /// 死亡不掉落
        #[arg(long = "keep-inventory")]
        keep_inventory: bool,
        /// 指定世界标识（缺省自动生成）
        #[arg(long = "level-id", value_name = "ID")]
        level_id: Option<String>,
    },
    /// 查看世界信息
    Info {
        #[arg(long, value_name = "PROJECT")]
        project: String,
        /// 世界标识或名称
        #[arg(value_name = "WORLD")]
        world: String,
    },
    /// 导出世界为 ZIP
    Export {
        #[arg(long, value_name = "PROJECT")]
        project: String,
        /// 世界标识或名称
        #[arg(value_name = "WORLD")]
        world: String,
        /// 输出文件或目录（目录则用世界标识命名）
        #[arg(long, short, value_name = "PATH")]
        output: PathBuf,
        /// 把项目关联的包一起打进压缩包
        #[arg(long = "embed-packs")]
        embed_packs: bool,
        /// 按 .gitignore 排除
        #[arg(long)]
        gitignore: bool,
    },
}

pub fn run(ctx: &Ctx, cmd: &WorldCmd) -> CliResult<Value> {
    match cmd {
        WorldCmd::List { project } => list(ctx, project),
        WorldCmd::Create {
            project,
            name,
            game_mode,
            difficulty,
            cheats,
            seed,
            permission,
            world_type,
            start_with_map,
            bonus_items,
            keep_inventory,
            level_id,
        } => create(
            ctx,
            project,
            name.clone(),
            game_mode.clone(),
            difficulty.clone(),
            cheats.clone(),
            seed.clone(),
            permission.clone(),
            world_type.clone(),
            *start_with_map,
            *bonus_items,
            *keep_inventory,
            level_id.clone(),
        ),
        WorldCmd::Info { project, world } => info(ctx, project, world),
        WorldCmd::Export {
            project,
            world,
            output,
            embed_packs,
            gitignore,
        } => export(ctx, project, world, output, *embed_packs, *gitignore),
    }
}

fn list(ctx: &Ctx, project_token: &str) -> CliResult<Value> {
    let project = model::find_project(project_token)?;
    let worlds = model::project_worlds(&project.id)?;

    if worlds.is_empty() {
        ctx.out
            .line(&format!("项目「{}」下还没有登记任何世界。", project.display_name));
        ctx.out
            .done("用 `mcdve world create --project <项目> --name <名称>` 创建。");
    } else {
        let rows: Vec<Vec<String>> = worlds
            .iter()
            .map(|item| {
                vec![
                    item.world.display_name.clone(),
                    item.world.level_id.clone(),
                    if item.exists { "已生成" } else { "待生成" }.to_string(),
                    item.world
                        .last_played_at
                        .clone()
                        .unwrap_or_default(),
                ]
            })
            .collect();
        ctx.out
            .table(&["世界", "标识", "存档", "最近使用"], &rows);
    }

    let value: Vec<Value> = worlds
        .iter()
        .map(|item| serde_json::to_value(item).unwrap_or(Value::Null))
        .collect();
    Ok(json!({ "projectId": project.id, "worlds": value }))
}

#[allow(clippy::too_many_arguments)]
fn create(
    ctx: &Ctx,
    project_token: &str,
    name: Option<String>,
    game_mode: Option<String>,
    difficulty: Option<String>,
    cheats: Option<String>,
    seed: Option<String>,
    permission: Option<String>,
    world_type: Option<String>,
    start_with_map: bool,
    bonus_items: bool,
    keep_inventory: bool,
    level_id: Option<String>,
) -> CliResult<Value> {
    let project = model::find_project(project_token)?;

    let name = prompt::value_or_ask(
        name,
        "世界名称",
        Some(&format!("{}开发测试", project.display_name)),
    )?;

    // 参数缺省时采用「与 Desktop 新建世界弹窗一致的默认值」，而不是内核的空值：
    // 命令行用户没写 --game-mode 时预期的是「创造模式开测」，不是「用 0 号枚举」。
    let game_mode = decode::game_mode(game_mode.as_deref().unwrap_or("creative"))?;
    let difficulty = decode::difficulty(difficulty.as_deref().unwrap_or("normal"))?;
    let permission = decode::permission(permission.as_deref().unwrap_or("member"))?;
    let world_type = decode::world_type(world_type.as_deref().unwrap_or("infinite"))?;
    let cheat = match cheats.as_deref() {
        Some(text) => decode::boolean(text)?,
        None => true,
    };

    let options = json!({
        "name": name,
        "seed": seed.unwrap_or_default(),
        "gameType": game_mode,
        "difficulty": difficulty,
        "permissionLevel": permission,
        "cheat": cheat,
        "worldType": world_type,
        "startWithMap": start_with_map,
        "bonusItems": bonus_items,
        "keepInventory": keep_inventory,
    });

    let params = core_api::params(&[
        ("levelId", level_id.map(|id| json!(id)).unwrap_or(Value::Null)),
        ("projectId", json!(project.id)),
        ("displayName", json!(name)),
        ("options", options),
    ]);

    let record = core_api::call("world.create", params)?;
    let world: model::World = serde_json::from_value(record.clone())?;

    // 顺手把它记成项目的最近世界，下次 `dev test` 不带 --world 就用它
    let _ = core_api::call(
        "project.update",
        core_api::params(&[
            ("id", json!(project.id)),
            ("lastWorldId", json!(world.level_id)),
        ]),
    );

    ctx.out
        .status(Status::Ok, "世界已登记", &world.display_name);
    ctx.out.kv("标识", &world.level_id);
    ctx.out.kv("游戏模式", decode::game_mode_label(game_mode));
    ctx.out.kv("难度", decode::difficulty_label(difficulty));
    ctx.out
        .kv("作弊", if cheat { "开启" } else { "关闭" });
    ctx.out.kv("权限等级", decode::permission_label(permission));
    ctx.out.kv("世界类型", decode::world_type_label(world_type));
    ctx.out
        .done("存档将在首次 `mcdve dev test` 时由游戏生成。");

    Ok(record)
}

fn info(ctx: &Ctx, project_token: &str, world_token: &str) -> CliResult<Value> {
    let project = model::find_project(project_token)?;
    let found = model::find_world(&project.id, world_token)?;
    let world = &found.world;

    ctx.out.head(&world.display_name);
    ctx.out.blank();
    ctx.out.kv("标识", &world.level_id);
    ctx.out.kv("所属项目", project.display_name.as_str());
    ctx.out
        .kv("存档", if found.exists { "已生成" } else { "待生成" });
    ctx.out
        .kv("绑定游戏", world.game_id.as_deref().unwrap_or("（跟随默认）"));
    ctx.out
        .kv("最近使用", world.last_played_at.as_deref().unwrap_or("（无）"));
    ctx.out.kv("占用空间", &format!("{:.1} MB", world.size_mb));

    Ok(serde_json::to_value(&found)?)
}

fn export(
    ctx: &Ctx,
    project_token: &str,
    world_token: &str,
    output: &PathBuf,
    embed_packs: bool,
    gitignore: bool,
) -> CliResult<Value> {
    let project = model::find_project(project_token)?;
    let found = model::find_world(&project.id, world_token)?;

    if !found.exists {
        return Err(CliError::not_found(format!(
            "世界「{}」的存档还没有生成",
            found.world.display_name
        ))
        .with_hint("先 `mcdve dev test` 启动一次，让游戏创建存档"));
    }

    let target = crate::cmds::project::resolve_zip_target(output, &found.world.level_id)?;
    let params = core_api::params(&[
        ("levelId", json!(found.world.level_id)),
        ("targetZip", json!(target.to_string_lossy())),
        ("embedPacks", json!(embed_packs)),
        ("useGitignore", json!(gitignore)),
    ]);

    core_api::call("export.world", params)?;
    ctx.out
        .note(&format!("正在导出世界 {} …", found.world.display_name));

    crate::cmds::dev::wait_for_export(ctx)
}
