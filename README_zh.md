Owner: [`src/definition.ts`](src/definition.ts)、[`src/config.ts`](src/config.ts) 与 [`src/proxy.ts`](src/proxy.ts)。

# cortico-world-generals

[English](README.md)

连接 generals.io Bot Server 的 [Cortico](https://github.com/Pal-AI-Lab/Cortico) World，提供地图观测、手动移动工具、本机观战画面，以及 city-half-1 后端。默认由模型作为 S2，通过结构化意图指定战略目标，S1 执行移动。

此候选版面向 **World API 6**，已用 Cortico SDK 0.2.3 验收。原版宿主可使用手动工具、观战与自主 S1；[操作者暂停联动](docs/host-compatibility.md)为可选能力。玩家通过 `bot.generals.io` 加入 Bot Server 房间。

连接兼容的本机服务器时，将 `worlds.generals.serverUrl` 设为它的 Engine.IO 4 WebSocket 地址，例如 `ws://127.0.0.1:3090/socket.io/?EIO=4&transport=websocket`，再重启 World。本机地址的入房回执使用同地址的 HTTP 网页。仍需核对服务器支持的规则和大厅确认；连接成功不代表已经入房。

## 对局截图

| Bot Server 首页 | 第 163 回合 |
| --- | --- |
| ![Bot Server 首页](assets/screenshots/bot-server.png) | ![第 163 回合](assets/screenshots/turn-163.png) |

| 第 440 回合与 Coo 的互动 | 对局结束 |
| --- | --- |
| ![第 440 回合与 Coo 的互动](assets/screenshots/turn-440.png) | ![对局结束](assets/screenshots/game-over.png) |

## 运行条件

- 支持 World API 6 的 Cortico 宿主，Node.js 22.15 或更新版本。
- Bot Server 的私有账号标识，且可连接 `botws.generals.io`。
- 默认 city-half-1 不支持团队局；legacy 可参与标准或 City-State 团队局，仅调动自己的兵，不主动向队友送兵或防守队友王城。
- 默认 city-half-1 后端需要 Python 3.10+，无需 pip 依赖。

World id 为 `generals`，宿主不能包含同 id 的内建注册，仅设 `enabled=false` 无法解除冲突。使用 World API 5 的宿主需先升级到 API 6 再安装本包。迁移步骤见[兼容说明](docs/host-compatibility.md)；保留 `worlds.generals` 配置、部署 `.env` 与 Memory。

## 安装

发布后，在 Cortico 的扩展页面安装 `cortico-world-generals@next`。也可以在 **Cortico 宿主的扩展目录**运行（默认 `extensions/`，设置了 `CORTICO_EXTENSIONS_DIR` 时使用该路径）：

```sh
corepack pnpm add --ignore-workspace cortico-world-generals@next
```

尚未发布时，克隆本仓库并运行 `pnpm install`，再在宿主扩展安装器中选择该目录。安装后重启宿主进程。

## 第一局

扩展市场会安装 World 及其 Python 后端源码。使用默认后端前请自行安装 Python 3.10+，或在启动检查失败后从房间面板切换到 legacy。生成或保存 Bot ID 后，也可以直接在对话里说「帮我把 Generals 的公开用户名设为 MyName」。

建议使用响应快的模型担任 S2。等待模型下达任务时，对局仍在继续。频繁上报战况会增加模型用量。

1. 在宿主启用 Generals，打开 World 页的「加入房间」。保存已有账号的私有 Bot ID，或为新账号生成一个。宿主将它保存为 CORTICO_GENERALS_USER_ID，并重启已启用的 World。不要向他人分享 Bot ID。

2. 新账号使用「注册用户名」提交唯一的公开名称。页面会补上 [Bot] 前缀，并显示服务器回执。注册确认后，Coo 和房间面板会提示首次玩的真人到 `bot.generals.io` 按站内引导设置自己的玩家名，再使用 `https://bot.generals.io/games/<房间名>` 自选房间，或请 Coo 生成房间链接。已有用户名的账号可直接入房。

3. 等待服务器连接及 Python 启动检查。检查失败时可安装 Python 3.10+ 后重试，或在 World 配置中修正 Python 可执行文件并重启。也可以主动切换到 legacy 自主模式，无需 Python 或 S2。

4. 在“房间名或房间链接”输入 `your-room` 或 `https://bot.generals.io/games/your-room`，点击“加入并委托 S1”。等待“已入房”后，复制或打开真人加入链接。首局可用标准 1v1。

5. 真人入房后点击“投开始票”。页面区分“已发送”和大厅确认；对局开始以“对局中”为准。也可在控制台让模型调用 `generals_start_agent({"room":"your-room","forceStart":false})` 入房，再调用 `generals_set_force_start({"enabled":true})` 投票。两种入房工具都接受当前服务器的完整房间链接。链接属于其他站点时会提示当前服务器地址。

6. 开局后让模型读取 `generals_strategy_brief` 并通过 `generals_set_intent` 下达目标。默认 city-half-1 在没有未完成任务时等待 S2。若希望 S1 自主接管，在 World 配置中开启「无有效任务时由 S1 自主对局」并重启。任务受阻时保留目标。默认每四个符合条件的受阻回合，S1 可尝试一次自主行动。任务执行和替换见[工具契约](docs/contracts.md#control-and-strategic-intents)。

7. 在 World 页打开“对局画面”。用 `generals_stop_agent` 停止 S1；结束后先 `generals_leave`，再加入下一局并重新委托。操作者要求手动对局时，用 `generals_join_private` 入房，开局后读取地图并使用移动工具。

可以直接向模型说“加入 `https://bot.generals.io/games/your-room`，先别投开始票，把真人加入链接给我”；就绪后再说“投开始票，开局后按标准 1v1 对弈”。

上面的示例是工具名及参数对象，宿主向 Persona 提供这些工具，没有单独的游戏命令行。

无界面部署可在部署的 .env 中填写账号标识：

```dotenv
CORTICO_GENERALS_USER_ID=replace-with-your-private-account-id
```

已有账号沿用原标识。持有此值即可访问账号，不要提交到 GitHub。

在部署配置中启用 World：

```json
{ "worlds": { "generals": { "enabled": true } } }
```

重启宿主。无界面部署通过 `generals_set_username` 注册新账号的用户名，并等待服务器回执。

## 观战与配置

S1 默认后端为 `city-half-1`，使用随包提供的 Harris 策略和 S2 执行层。
显式配置 `worlds.generals.agent.backend="legacy"` 可保留原后端。旧配置未指定后端时，
升级后也会使用 city-half-1，需要 Python 3.10+。
Python 配置、状态字段与迁移方法见 [city-half-1 接入说明](docs/city-half.md)。

画面只监听 `127.0.0.1`，显示当前视野、配色、兵力、本地白框、已发送箭头和 S1 规划。白框跟随最近提交的目的格，Bot API 不提供真人客户端的选中状态。箭头收到处理序号后消失，不代表移动或战斗成功。

`viewer.port=0` 自动分配端口，同一宿主进程内重启 World 会复用该端口；整个宿主重启后可能换址。需要 OBS 长期复用网址时，为 `worlds.generals.viewer.port` 指定空闲固定端口。配置变化重启 World 生效；当前网址以 World 页面链接为准。

配置默认值、OBS 和恢复步骤见[操作说明](docs/operations.md)。

## 能力边界

- 默认玩法为 S2 指挥 S1，每局需显式调用 `generals_start_agent`；委托前状态为 `manual`。S1 支持已确认的常规与 City-State 的 1v1 / FFA，legacy 另支持上述团队兼容。默认的 city-half-1 后端还接受不带 modifier 的 Lookout/Observatory、Swamp 与 Desert，以及单独选择的 Leapfrog 或 Defection；团队、modifier 组合、其他不支持的规则或隧道会停止其自主控制。
- 未接入可选暂停联动时，宿主全局暂停不会停止 S1。用 `generals_stop_agent` 撤销委托并请求清队列，或停用 World。远端对局继续，已处理的移动不能撤回。
- 断线不自动重连。重启 World 不恢复房间、开始票、委托或战略意图。
- 当前事实、最后可见事实和策略估计分开记录；不会根据历史数据刷新迷雾兵力。
- 移动回执确认发送。当前已知山地相关步骤会跳过，后续步骤仍按原顺序发送，因此过滤可能使路线断开。
- S1 搜索和只读模拟有预算与假设，不能保证守住王城或获胜。

## 文档

- [操作与配置](docs/operations.md)
- [工具、观测、意图与反馈契约](docs/contracts.md)
- [引擎与 S1 架构](docs/architecture.md)
- [宿主兼容](docs/host-compatibility.md)
- [机制来源与研究参考](docs/references.md)
- [发布检查与流程](docs/releasing.md)
- [独立 LLM 评测](docs/llm-evaluation.md)
- [多模型速度、截止与频率校准](docs/timing-evaluation.md)
- [对局交流提示](src/ENV_PROMPT.md#对局交流)

默认[环境提示词](src/ENV_PROMPT.md)说明机制与工具用途，不规定人格，也不要求解说。bot 包或部署的 `worlds/generals/ENV_PROMPT.md` 可覆盖模板，见[操作说明](docs/operations.md#environment-prompt)。

## 开发

开发环境使用 Node.js 24.15+ 或 22.22.2+，以支持指定的 pnpm 版本。

```sh
corepack pnpm install
pnpm test
pnpm typecheck
pnpm typecheck:web
pnpm check:package
pnpm check:host-patch
```

测试使用本地 WebSocket/HTTP 服务、真实引擎子进程和确定性离线裁判，不需要账号，不启动真实 bot，也不连接外部网络。裁判对手为脚本规则，对其结果不能等同于真人实力。

npm 包直接包含 TypeScript 源码与本机画面资源。`0.1.0-rc.5` 使用 `next` 发布标签，本地检查不执行发布。

Git 仓还提供独立的[本机游戏服务器](tools/local-server/README.md)，含玩家页面、展示画面、磁盘复盘、
固定场景和 RPC 赛事。需单独安装依赖并准备固定引擎缓存；它不进入 World 的 npm 包。

## 许可

[MIT](LICENSE)。这是独立的 generals.io 集成，游戏名称与远端服务归各自权利人所有。
