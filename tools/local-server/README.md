Owner: `server.mjs` (`createLocalServer`, `startLocalServer`, `stopLocalServer`), `rules-engine.mjs`, `maps.mjs`, `scenarios.mjs`, `referee-adapter.mjs`, `replay-store.mjs`, `replay-branch.mjs`, `tournament.mjs`, `socket-client.mjs`, `cli.mjs`, `practice.mjs`, `practice/profiles.mjs`, `practice/companion.mjs`, `practice/easy.mjs`, `practice/rules.mjs`, `practice/rule-policy.mjs`, `acceptance/`, `scripts/migrate-practice-profiles.mjs`, `public/app.js`, `public/editor-host.mjs`, `public/editor.mjs`, `public/editor-model.mjs`.

本任务限定分支的 city-half-1 只执行 S2 意图；独立陪练不提供 S2，因此该档等待且不出兵。需要自主陪练时显式选择 hard、medium、easy 或 naive。服务器规则及这些档位不变。


# 本机 Generals 兼容服务器 v1

只绑定 `127.0.0.1` 的 HTTP + Engine.IO 4 / Socket.IO 默认命名空间服务。规则结算由
`referee/` 加载固定哈希的回放引擎；标准模式使用官方 31.4.3，
特殊规则加载 `rules-engine.mjs` 固定哈希的官方 31.4.5 引擎与视野代码。支持 2–32 席 duel/FFA/团队局、
动作队列、attackIndex、按队共享雾视野、回放和重开。

## 启动

需要 Node 24.15+。本工具有独立的 `package.json` 与锁文件，可从 Git 仓库直接运行；不会随 World 自动启动，也不进入扩展的 npm 包。

在本目录执行：

```bash
pnpm install --frozen-lockfile
node scripts/prepare-engines.mjs --download
```

准备命令从固定 URL 获取两份官方客户端并验证 SHA256。若旧 URL 已失效，可将已有的
`official-client-31.4.3.js` 与 `official-client-31.4.5.js` 放入同一目录，再执行：

```bash
node scripts/prepare-engines.mjs --from /path/to/snapshots
```

默认缓存为 `.cache/engines/`。自定义路径用 `--target` 写入，并在运行时设置
`CORTICO_GENERALS_ENGINE_DIR`。服务运行和测试均不访问官网；缺失或哈希不符时拒绝启动。
官方快照的来源与分发边界见 [THIRD_PARTY.md](THIRD_PARTY.md)。

```bash
node cli.mjs
# http://127.0.0.1:3090/
# http://127.0.0.1:3090/games/local-1
```

可选参数：

```bash
node cli.mjs --port 3090 --tick-ms 500 --replay-dir ./data/replays
```

`--port 0` 自动分配端口，启动日志会打印实际地址。`Ctrl+C` 停止；程序化调用使用
`await server.stop()`，会清理该服务创建的房间定时器、WebSocket 和 HTTP 端口。

断线重连：`--reconnect-grace-ms <n>`（程序化参数 `reconnectGraceMs`，默认 `30000`）内网络断开保留身份、席位和王城，游戏继续；该席位的动作队列和旧 `attackIndex` 待发全部丢弃，宽限期满才按既有投降规则结算，显式 `leave_game`/`cancel`/投降仍立即生效。同一 privateId 重连认领原 seat，补发 `game_start`、当前 `game_update`、`game_control`，不重开棋局或改比分；活连接重复身份仍拒绝。identity 不进入公开响应或日志。大厅断线同样保留席位并清除 ready，宽限期满移除。页面自动有限退避重连，先恢复快照再启用操作，清除旧待发队列；刷新可通过同 localStorage/sessionStorage 身份恢复。陪练同样自动重连，只用一个策略 worker，旧 inflight 响应用 generation 丢弃。运行中服务器进程重启后的恢复不在本版范围。

人数：大厅人数支持 2–32；2 人为 `duel`，3 人及以上为 `ffa`，分队包含同队玩家时为 `team`。大厅房主按席位输入 `1,1,2,2`；留空恢复各自为队。HTTP options 的 `teams` 为0起编号、长度等于席位数的数组，至少两个对立队伍。固定场景从map.teams读取分队，开局后不可变。随机地图大厅席位移除或重开时压缩席位会清除分队；固定场景保留其席位分队。FFA 分类器只要求安全整数 >=2，`practice`/`createPolicy` 不设 32 人策略上限；服务器/引擎因 `1 << playerIndex` 的 32 位位掩码在 32 席处拒绝，超过 32 会返回明确平台错误，不把平台上限称为 FFA 策略限制。2/4 标准地图继续使用冻结生成器，其他人数使用确定性地图生成器，默认边长按人数增长；团队局使用官方31.4.5结算和视野；友军普通格合兵后归出兵者，友军王城保持归属。个人淘汰不结束队伍，最后存活队伍获胜。回放与分支保留teams。easy、medium、hard与naive支持保守团队兼容：仅控制自己的兵，不主动进入队友格、送兵或救队友王城；medium/hard冻结源码不变，无队友时走原路径。city-half-1拒绝团队局。

## 独立陪练

完成上述依赖安装与引擎准备后，在本工具目录运行：

```bash
pnpm start:practice
```

默认创建 3090 服务器，在 `practice` 房间等待一名真人，然后加入一个 city-half-1。
先打开命令打印的玩家网址并加入；陪练自动投准备票，真人点击准备后开局。
真人先占首席，保留初始房主权。根目录也可执行 `pnpm --dir tools/local-server start:practice`。

| `--bots` 中的名字 | 来源与行为 |
|---|---|
| `city-half-1` | 当前扩展内的 Harris 后端；需要 Python 3.10+，不启动 Cortico、Persona 或 LLM |
| `naive` | 原 easy；每四 turn 最多移动一次，至少六兵起步，不集兵、不攻城、不主动回防 |
| `easy` | 基础攻城、攻将、回防与拦截；普通行动每两 turn 一次，紧急防守可立即行动 |
| `medium` | 冻结 `45d5572`；`s1-new` 为兼容别名 |
| `hard` | 旧版 `6feaa73` 的最小 FFA 适配 `22c9f9b`；`s1-old` 为兼容别名 |

档位名是陪练入口；medium/hard 保持对应冻结策略，名称不构成完整实力排名。
冻结策略从本工具内的源码加载，启动时验证 SHA256，不依赖 Git、旧工作树或网络下载。
city-half-1 使用同一 Git 仓中的 `src/agent/city-half/`；只安装本工具的依赖即可运行陪练。

```bash
# 最简单的原 easy
pnpm start:practice --bots naive

# 具备基础攻防的 easy
pnpm start:practice --bots easy

# 一个真人与三个不同陪练，自动建立四人大厅
pnpm start:practice --bots city-half-1,hard,medium --room ffa-practice

# 四种策略直接机机对局；展示网址由命令打印
pnpm start:practice --bots city-half-1,hard,medium,easy --human-seats 0

# 两队各两席；city-half-1 不参与团队局
pnpm start:practice --bots hard,medium,easy,naive --human-seats 0 --teams 1,1,2,2

# 加入已启动的本机服务器；真人先加入，并将大厅人数设为总人数
pnpm start:practice --server http://127.0.0.1:3090/ --bots medium --room 1asu

# 本机 Python 不叫 python 时指定路径
pnpm start:practice --python /path/to/python
```

`--human-seats` 默认 1；普通房间的真人与陪练数量之和必须为 2–32。加入回放分支房时，该总数必须等于分支的存活席位
（例如原 3 席淘汰 1 人后剩 2 个存活席位，就使用 1 名真人 + 1 个陪练）；分支的固定席位数仍为 3，不会为陪练重编号或复活淘汰席位。
可重复同一策略名。`--port` 默认 3090，`--tick-ms` 默认 500，`--log-dir` 默认独立的 `data/practice/<id>/`。
3090 已有服务时使用 `--server`，或指定其他端口；命令不会接管或停止已有服务。
连接已有服务器不需要本机引擎缓存。
指定 `--teams` 接入已有服务器时，房间必须已存在，且大厅分队与参数逐席一致。
`node practice.mjs --list` 列出策略来源，不需要引擎缓存或 Python。

每个陪练使用随机本机身份和独立策略子进程，仅读取自己的雾视野。房间重开后重新初始化策略并投准备票；
结束后不自行重开。暂停时停止新决策发送；同一时刻最多保留一个待确认移动，旧 turn 的迟到结果丢弃。
策略进程出错会报告并停止本次陪练会话；网络断线在席位宽限期内自动重连。Ctrl+C 停止陪练，以及该命令自己创建的服务器。
只连接回环 HTTP 服务，不使用正式站账号。

easy、medium、hard 支持标准、City-State、单独的 Leapfrog/Defection，以及标准下的瞭望塔、天文台、沼泽、沙漠和混合地形；这些规则均可用于团队局。
它们避开当前或历史已知的塔类建筑，使用共享视野；沼泽每偶数 tick 减兵、沙漠不获每 50 tick 土地增兵，城市和王城仍保留每 2 tick 产兵。迁将后清除旧任务，历史王城在确认新位置后更新。
Defection 补兵直接读取每帧实况，不搜索未来战损补兵连锁；沼泽归零后的实际归属以下一帧为准。没有新增争夺塔视野、沼泽驻守或 Defection 专项战略。
medium/hard 的特殊局使用 `local-rules/1` 派生实现，日志 implementation 带该后缀，验收来源哈希包含规则适配文件；冻结源码不变。标准与 City-State 仍直接加载原实现。
city-half-1 的特殊规则边界与扩展一致。这里只运行各策略的自主部分，没有 S2 模型指挥；
`decision` 事件保留实际后端返回的任务与执行状态供程序化调用者分析。

### easy 的行为边界

easy 以一股主力沿最多 12 步的短路径行动，优先攻击兵力足够的已知敌将或城市，再扩张与探雾。
它保留仍可执行的目标，并只在观测到处理序号推进、来源兵力减少且目的格归己方后更新主力位置。
附近其他大股兵可沿最多六步的己方路线补到主力，没有多源集兵树。

防守只考虑王城四步内当前可见的敌军，按其中最大一股的行军剩余兵量留守，不汇总多股同时攻击；没有利用敌军穿越沼泽的额外损耗降低留兵。
能直接消灭相邻进攻者时拦截；王城不足时寻找能在最近敌军到达前增援的己方兵源。
它不估算隐藏兵团，不搜索长期防守方案；路径兵量按当前格子估算，执行前逐步核对。
naive 可接受服务器支持的特殊规则，但不按特殊机制规划。

### 原 easy 配置迁移

`easy` 现在指基础攻防策略，原低频策略改用 `naive`；旧 `s1-new`、`s1-old` 命令仍可使用。
已有 RPC 名单需要保持原 easy 行为时，先查看迁移预览，再选择写入：

```bash
node scripts/migrate-practice-profiles.mjs /path/to/roster.json
node scripts/migrate-practice-profiles.mjs /path/to/roster.json --write
```

写入会备份并原子替换名单，只修改旧 easy 的 RPC 参数与已识别的版本标记，保留策略 ID、其他选项和外部命令。
已标记 `local-easy/2` 的新 easy 保留。冻结赛事使用新的 runDir，不改写旧 manifest 或已有赛果。

## 程序化 API

```js
import { createLocalServer, startLocalServer, stopLocalServer } from './server.mjs';

const server = createLocalServer({
  port: 0,              // 默认 3090
  tickMs: 500,          // 房间默认；100-5000 可在大厅配置
  defaultPlayers: 2,    // 新建大厅默认人数，2-32
  reconnectGraceMs: 30000, // 网络断开后保留席位的宽限期；0 表示立即按旧语义处理
  autoTick: false,      // 测试用；生产默认 true
  replayDir: './data/replays', // 程序化调用省略时仅保留内存回放；CLI 默认启用磁盘记录
  branchRoomTtlMs: 600000, // 未连接的回放分支大厅清理时间；1000-3600000
  branchReservationTtlMs: 120000, // 分支创建者未认领时保留席位的释放时间；100-3600000
  mapFactory: ({ seed, players, width, height }) => spec, // 测试注入
});
await server.start();
server.tick();          // 结算所有未暂停的进行中房间，返回处理的房间数
server.events;          // EventEmitter: command / gameStart / tick / gameEnd / gameAborted / ...
server.state;           // 只读检查用：rooms / replays / sockets
server.address();       // { host, port, url } 或 null
server.urlFor('room');  // http://127.0.0.1:<port>/games/room
await server.stop();
```

`startLocalServer(options)` 返回已启动的同一对象；`stopLocalServer(server)` 是 `server.stop()` 的简写。

## 房间与网页

- `/games/<room>`：加入、显示名、准备/撤销、2–32 人、种子、tickMs、名单、己方雾棋盘、白框、
  方向键/WASD、半兵、点击相邻移动、路线提交、待处理箭头、清队列、离开、结束与重开。
- 棋盘使用固定正方格，支持缩放和适应窗口。快速输入接在待处理路线末端，最多排队 64 步；
  已知山地拒绝后白框不前移。未占领后续路线所需的兵源时，会请求清空剩余队列并提示。
- 排名显示兵力、土地、城市；城市不含王城，己方为拥有数，其他玩家为当前可见数。中立城显示守军。
- 再次点击已选兵源、H 或半兵按钮切换下一步半兵；右键相邻格直接半兵移动。
  半兵按执行时兵数取一半向下取整，成功发送后恢复全兵；提交连续路线时只对首步分兵。
  队列中的半兵箭头标注 50%。未进入视野的城市与山地统一显示问号，进入视野后显示具体地形。
- `/viewer/<room>?player=0`：本机展示画面，可切换玩家雾视角，不占席位、不发送动作。
  玩家页右上角“展示画面”打开当前视角。白框为服务端最近接受的目的格，箭头为未消费队列；
  展示画面每 100ms 请求一次快照，断线后继续重试。此入口供本机操作者观看，允许选择任一玩家视角。
- 配置只在大厅由房主设置；`POST /api/rooms/<room>/options`。
- 地图宽、高各为 8–64 格；关闭“按人数使用默认尺寸”后可分别设置，支持矩形。
  默认尺寸为 2 人 15×15、4 人 17×17。自定义尺寸在切换人数或重开时保留。
  API 使用整数 `width`、`height`；两者都为 `null` 时恢复按人数设置。非法请求不会部分更新配置。
  2/4 人正方形继续使用冻结基准生成器；矩形 1v1 为中心对称、4 人 FFA 为左右与上下对称。其他人数使用确定性生成器，所有可通行格保持连通。
  相同种子、尺寸与人数得到相同地图；尺寸配置不启用 custom-map 协议模式。
- 结束后房主可 `POST /api/rooms/<room>/reset` 回到大厅；不会自动连续开局。
- 浏览器在本地保存随机身份和名字；同一页面刷新或网络断线后，在席位宽限期内自动恢复当前快照，旧待发动作丢弃。
- 大厅房主可用“编辑地图”读取当前初始图（随机或固定）、在本地编辑并应用；非房主、对局中与展示页不可打开。

## 地图编辑器

大厅的“编辑地图”由 `public/editor-host.mjs` 接入。打开时 POST 现有
`/api/rooms/<room>/scenario/export` 读取当前初始场景；固定场景返回固定 map，随机器返回当前种子、人数与尺寸生成的 map。
导出响应同时返回当前房间的编辑 token。token 在房间创建时生成，不包含身份；在 options/scenario 修改、开局和重开时轮换，
不随准备票或成员变化轮换。应用时可携 `expectedToken`，不匹配返回 409 且不修改房间；旧的不带 token 的导入接口继续兼容。
编辑器只在本地草稿上修改，不写房间；应用时 POST 现有 `/api/rooms/<room>/scenario`，服务器仍按房主与大厅状态校验，
成功后清空准备票并广播大厅。取消、导入失败或本地校验失败都不修改房间。

编辑器支持 2–32 人、平地/山地/城市/王城/瞭望塔/天文台/沼泽/沙漠/擦除、归属与兵力、撤销/重做、文件或文本导入、
JSON 导出、尺寸与人数调整。缩小地图或减少人数会先列出将移除的王城、城市与初始兵力，确认后才执行。
模式与特殊地形冲突会保留内容并报错；王城不可达、阻挡物藏兵、属主或兵力越界等错误会阻止应用。

离开大厅、断线、进入对局、房间重开或房主权限变化会关闭并使当前编辑器失效；进行中的旧请求会被取消，
迟返回不会应用到其他房间或下一局。编辑器和脚本只从本站 `/public/` 加载，CSP 不放宽 `unsafe-inline` 或 `eval`；
没有新增公开全图端点。

## 固定场景

房主在大厅选择预设或导入 JSON。可固定山地、城市、王城、初始归属与兵力；初始兵力仅支持玩家所有的格子，
中立城守军写在城市对象中。切换场景清空准备票。场景锁定布局、人数与尺寸，调速仍可使用。
“恢复随机地图”恢复按人数生成，结束后的重开保留所选场景。

场景以 `version: 1`、`id`、`title`、`map` 组成。地图沿用 `normalizeMapSpec` 的字段；可选
`initialTiles` 为 `{ index, owner, armies }[]`，`owner` 为 0 起始的玩家编号。禁止把山地设为玩家土地、
改动王城归属或重复指定初始格。导入上限 512 KiB。初始兵力在创建裁判后设置，后续全部规则由同一官方引擎结算。

`index = 行号 * width + 列号`，行列从 0 开始。固定场景宽高各为 2–64，必须包含 2–32 个王城；
玩家初始兵力为 0–1,000,000，中立城市守军为 0–10,000。初始格只支持玩家归属，普通中立格不能指定散兵。
场景从新对局开始，不恢复历史回合、历史视野、动作队列或 S1/S2 内部状态，也不指定对手后续行为。

`GET /api/scenarios` 返回预设摘要。`POST /api/rooms/<room>/scenario` 接收 `{ privateId, preset }`，
或 `{ privateId, scenario }`；`scenario: null` 恢复随机地图。房主可在大厅或结束后通过
`POST /api/rooms/<room>/scenario/export` 导出初始场景；进行中禁止导出完整布局。
普通玩家包仅携带 `options.localScenario` 的名称与哈希，以及各自应有的雾地图。
固定场景在 `map.mode` 与地形数组中指定支持的机制，额外元数据标记测试布局；协议 `options.map` 保持空值。

预设包括关口集兵、王城与相邻城市往返、夺城与持续补兵、三种修饰规则及四种特殊地形。
它们用于固定局面回归；未经过平衡性验收的场景不能用于实力排名。

## 场景验收

`acceptance/` 用真实 `Referee` 和被测策略自己的雾观测执行固定脚本对局。场景、脚本、初始布局和成功条件在运行前冻结；脚本只按 turn 提交预先声明的动作，默认 pass，不读取被测策略或全图。每个 step 记录己方决策、合法性、实际结算、脚本动作与结算、必要的受测视野事实和状态哈希。结果分为 `passed`、`failed`、`invalid`：脚本意外非法、场景/环境初始化失败是 `invalid`，策略行为不满足条件是 `failed`，策略自身异常也是 `failed`。

支持的条件只有明确枚举的机械谓词：指定格归属、指定格最低兵力、指定 seat 王城存活/被消灭、被测 seat 非法动作为 0、往返次数与净进展。`firstAchieved` 同时记录 `step`（被测策略决策步）和 `turn`（游戏回合）；初始成立为 `{step:0,turn:0}`。保护条件（王城、指定格归属）每步检查，终局再验收；`firstFailed` 记录首次失效，`checkedThroughTurn` 记录检查截止。往返把最近一次有效移动与当前有效移动比较，pass 不重置；只有距上次反转以来没有新增进展的往返计入 `wastedReversals`，一次扩地不会永久豁免后续循环。

脚本动作可写 `requires` 与 `skipReason`；来源格已被正确拦截时跳过并记录原因，不算无效。统一规则：脚本 seat 一旦被消灭，该 seat 的后续动作一律跳过并记录 `seat_eliminated`。没有声明前置条件的意外非法仍判 `invalid`。

日志与 result 使用独占创建（`wx`）；同一输出目录已有同名文件时返回 `invalid/output_exists`，不覆盖已有 run。CLI 默认每次生成新的 `runs/acceptance-<时间>-<随机>`，显式 `--out` 指向非空目录会直接拒绝。

```bash
node acceptance/cli.mjs list
node acceptance/cli.mjs run --scenario short-path-city --profile easy --out ./runs/acceptance-manual
node acceptance/cli.mjs run-all --profiles naive,easy,medium,hard --out ./runs/acceptance-all
```

`run-all` 写出 `comparison.json` 与 `comparison.md`，含每项首达 `{step,turn}`、终局条件、失败证据和复现命令。十个内置场景覆盖足兵夺城、山阻绕路、可见敌将击杀、王城受援、相邻拦截、双威胁守军、兵力不足不撞城、己方通道集兵、王城邻城往返检测和四人第三方攻击下的防守与机会。`naive` 是弱对照，允许失败；这些固定脚本不是强度排名。场景 JSON 位于 `acceptance/scenarios/`，可直接复制为新场景。

`two-threats-reserve` 验收王城归属、守军和生存。两股敌军按 turn 1/turn 2 先后攻击；拦截第一股或留守王城都可通过。全出 6→7 会只留 1 兵，第二股攻击丢城并失败；半出或留守则通过。

`mountain-detour` 的失败含义是“未在截止夺城（turn 24）”，不是非法移动或寻路失败。medium/hard 在侦察到 1000 兵敌将后选择保守/守势是有效策略反应；报告只记录终局目标未达成，不把该反应写成规则错误。

结果中的 `frozen` 同时含场景哈希、脚本哈希、官方引擎/服务源码哈希、`acceptance/` 执行器文件哈希，以及本次实际加载的策略源码文件哈希（easy/naive 本地文件、medium/hard 冻结 manifest、city-half 的 `src/agent` TS/Python 含 `vendor/base`，跳过 `__pycache__`/`.pyc`）。只改策略或验收执行器也会使 hash 变化；city-half 缺少必需源文件会直接报错。

## 特殊规则

大厅 `mode` 接收 `standard`、`city-state`、`leapfrog`、`defection`，修饰规则各自单独启用。
`terrain` 接收 `lookouts`、`observatories`、`swamps`、`deserts` 的无重复子集，仅用于 `standard`。
固定场景把地形索引数组直接写到 `map` 同名字段。上述各模式、单种地形与混合地形均可与团队组合。
模式与特殊地形组合、其他修饰符、隧道及要塞仍拒绝。陪练的规则支持边界见“独立陪练”。

- City-State：随机地图为每位玩家在王城旁生成一座守军 `-1` 的免费城。固定场景须显式放置免费城；不自动改变导入布局。
- Leapfrog：夺将后王城移到被夺王城，旧王城变城市；后续观测与城市列表同步更新。
- Defection：采用官方 replay version 19 的结算，攻击消灭的敌兵及同时交战的对应补兵进入存活玩家的王城；中立城损耗不产生补兵。
- 瞭望塔 `-5`：不可通行，按官方相邻军队争夺计算提供 5×5 视野；使用官方实际阈值公式。
- 天文台 `-6`：不可通行，从相邻己方土地穿过建筑延伸七格直线视野。
- 沼泽：每两个服务器 tick 扣一兵，降至零转中立；回合增长与扣兵顺序由官方引擎决定。
- 沙漠：抵消每 50 tick 的土地增长；不取消城和王城自身增长。

`game_start.options.modifiers` 分别为 `[]`、`[1]`、`[0]`、`[9]`，特殊地形数组位于 `game_start` 顶层。
后续雾帧由官方可见性及序列化代码生成，未辨明的城市、山地和视野建筑统一显示问号。
地形数组沿协议提供给后端；显示层只在当前可见格绘制沼泽与沙漠。
展示画面、内存回放与磁盘重建使用同一观测。存档同时记录标准和特殊规则引擎的源哈希。

随机特殊地形按原地图的对称轨道布置；瞭望塔与天文台替换山地，保持原有连通性。
若种子或尺寸没有足够的对称位置，保存设置返回错误，需更换种子或尺寸。官方地图生成分布不属于兼容范围。
赛事的显式 schedule 可包含上述规则场景，RPC init 和每帧 observation 携带修饰符及地形元数据；默认自动赛程仍只选标准地图。

## 游戏时钟

房主在对局中暂停、继续、单步或修改回合间隔。展示画面同步显示时钟状态。
对局中控制权属于首个在线存活玩家；原房主被淘汰或离开后自动移交。结束后的重开权属于首个在线玩家。
暂停停止移动结算和产兵，仍接收入队与清队列请求；不暂停 S1/S2 的思考、网络连接或发令。离开仍立即断开玩家，投降在下次单步或恢复后结算；
所有人离开则中止对局。调速从新的计时周期生效，重复继续不会增加计时器。

`POST /api/rooms/<room>/control` 接收 `{ privateId, action }`。action 为 `pause`、`resume`、`step`、`speed`；
`step` 仅可在暂停时使用，可选 `count` 为 1–100，结束后停止剩余步数；`speed` 的 `tickMs` 为 100–5000。
赛事还可使用 `abort`，reason 限 `turn_cap`、`adapter_failure` 或 `operator`；中止不产生胜者。
本机 `game_control` 事件携带 paused、tickMs、turn、owner、gameId；`game_update.localOutcome` 是该玩家本回合的实际处理结果。

## 磁盘复盘

CLI 默认将每局追加到 `data/replays/<id>.jsonl`。日志保存初始布局、种子、场景摘要、引擎与服务源码哈希、
动作入队或拒绝、清队列、投降、时钟控制、逐回合动作及结算结果、状态哈希和结束原因。
结束时同步刷盘；中途强制退出可能丢失尚未完成写入的末行，重启保留完整行并将该局标为 `server_restart`。
正常停止将进行中对局标为 `server_shutdown`。两者均不恢复游戏或补造胜者。

日志目录是操作者的完整分析数据，含全图，不经 HTTP 直接提供。原始身份不写入日志；参与者记录为 HMAC 指纹。
目录内 `.auth-key` 用于重启后验证身份，必须与日志一起保留；同一目录只允许一个活跃服务器写入。
日志不会自动删除；操作者负责备份和空间管理。写入失败会报告错误并中止尚在进行的对局。

网页“历史回放”使用浏览器原有身份列出可读取的已结束对局，可跳帧和下载自己的动作记录。
清空浏览器身份或换浏览器后不能自动认领旧回放。回放仍按各自雾视野重建，状态哈希不一致则拒绝返回错误帧。
HTTP 分页参数 `fromFrame` 从 0 开始，`maxFrames` 为 1–5000（默认 4001）；返回 totalFrames 和 nextFrame。
动作记录 `/analysis` 使用 offset（默认 0）、limit（默认 500，上限 2000），返回 nextOffset；只返回己方命令、己方结算和公开时钟控制。

## 回放分支

网页回放面板的“从此处继续”对当前选中帧调用 `POST /api/replays/<id>/branch`。请求只能包含原参与者身份
`privateId`、0-based `frameIndex`（0 为初始状态，N 为结算 N 次后的状态）、可选合法新房间名 `room` 和可选 `seat`
（必须是存活席位）；不接受客户端 `branchSeed`、地图、状态或整份 record。源对局必须已结束，`privateId` 必须匹配内存参与者或磁盘 journal 的 HMAC 指纹；
进行中的源对局：仅当同名房间当前的 `game.replayId` 恰为这条 record 时返回 409；同名房重开的另一局不会误伤旧回放。非参与者返回 403。
分支房间、`branchSeed` 与源文件校验全部成功后才创建房间，失败不留下半房。
`ReplayBranchError.code` 经接口映射：`invalid_frame_index/invalid_record/invalid_frame/truncated_record` 为 400；
`invalid_seed/prefix_limit_exceeded/terminal_state/turn_mismatch/state_mismatch/engine_mismatch/rules_engine_mismatch` 为 409，响应保留具体错误信息。
分支 seed 的 provenance 和引擎/rules 来源 hash 保存在新 replay header；普通/分支 replay 使用同一来源校验，旧 record 缺少来源时逐帧校验 `stateHash` 并标记 `legacy-unverified`，不伪造来源通过。

分支房间是独立新对局：新 replay id、新 participants/gameId，固定保留源对局的原席位数与索引。淘汰席位是永久
placeholder，不要求连接或准备；只有 `branch.liveSeats` 能被新玩家认领。创建者默认认领原席位（若仍存活）或第一个
存活席位，也可在请求中指定一个存活席位；该席位在新房保留。HTTP 创建成功后网页显示可点击的“打开分支房间”链接；
正常浏览器仍会自动 `location.assign` 到新房，链接作为未跳转时的可操作入口。原房结束后，网页先显式离开旧连接，
再导航到新房；新页面凭本地身份认领保留席位。创建者的旧连接不会在 HTTP 创建时被强制迁移。未被认领的创建者保留席位在
`branchReservationTtlMs` 后释放，避免其他玩家先加入后一直锁住准备；释放后 live 空位可由新连接正常认领。

分支大厅保留原地图、规则和起始回合：人数、种子、地图、模式、场景和编辑器均只读，仅允许修改 `tickMs`。
分支重置继续使用同一个 `branchSeed` 和原席位布局，不重新随机地图，也不删掉已淘汰席位。新局默认暂停，由持有控制权的
存活玩家检查后继续；输入队列和 `attackIndex` 从 0 开始。

分支 replay 的 header 保存 `branchSeed`（原始 `mapSpec` 与有界结算前缀），首帧由 `initialRefereeForReplay` 恢复；
普通回放、分支回放、nested 分支和删除父 record 文件后的磁盘重启都不需要父文件或父进程。对外只返回
`replayId/frameIndex/turn/matchKind/liveSeats/stateHash` 短信息，不返回 prefix、地图、moves 或身份。未连接的分支大厅
在 `branchRoomTtlMs` 后清理；服务器停止时清理其 timer。

## 本地赛事

`tournament.mjs` 把已有 JSONL RPC 适配器接入真实 Socket.IO 房间，复用冻结基准的 `makeSchedule`、`buildSummary` 和排名规则。
默认启动独立临时端口的手动时钟服务器；也可配置 `serverUrl` 指向本机新版服务，让真人通过 `/viewer/<room>` 观看。
赛事创建独立 eval 房间，不占用其他房间。每回合先让所有后端读取同一回合的各自观测，再提交动作并统一单步。
软超时丢弃该次动作，硬超时、进程或协议故障使该局无效并停止后续赛程；达到回合上限的局没有胜者。

```bash
node tournament.mjs freeze tournament.example.json
node tournament.mjs run ./runs/local-test
```

配置见 `tournament.example.json`，示例包含 city-half-1、naive、easy、medium、hard 五种策略，生成两两 1v1 与四人组合 FFA。FFA 需要至少三个不同 id，显式 schedule 可为 3–32 人；同一后端可用不同 id 注册为独立席位，此时必须明确标为自对弈。rosterFile 沿用已有赛事的数组格式，每项含 id、command、modes，可另设 cwd、version、init。
init 原样传给适配器；是否应用搜索预算由适配器决定。结果分别记录声明配置和适配器返回的 options，不能仅凭配置判定预算已生效。
默认赛程只选标准地图，1v1 交换座位、四人 FFA 轮换座位；特殊模式使用显式 scheduleFile。显式 schedule 的 FFA 可为 3–32 人。
scheduleFile 可指定固定场景赛程，条目使用原有 id、format、seed、players、map 格式。
团队条目使用 `format: "team"` 与 `map.teams`，配置 `format: "team"` 可仅冻结团队赛程。
结果保留 `teams`、`winningTeam`、`winners`；统计给获胜队伍各席位记胜，生存分只比较敌方席位，个人淘汰时间另记。
按地图的 `winners` 同样逐席记胜，因此团队胜者计数之和可大于完成局数。

freeze 生成不可覆盖的 manifest，记录政策、赛程、种子、座位、命令、版本、预算、服务与裁判哈希、命令直接引用文件和 sourceDirs 的哈希。
请将适配器间接依赖的后端源码目录加入 sourceDirs；未声明的间接依赖不在冻结范围内。配置路径相对配置文件，freeze 后的适配器 cwd 默认配置文件目录。程序化 playServerGame 的默认 cwd 为本工具目录。
run 校验 manifest 和冻结文件，跳过已完成局；存在无效局时停止。若进程中断留下无结果的半份局日志，保留该记录并使用新 runDir，避免混写。
输出每局 JSONL、result.json、stderr.log、磁盘复盘，以及复用现有算法生成的 summary.json、report.md。短局验收结果不作为强度排名。

### 赛事统计

每局 `result.json` 的 `stats` 逐 seat 记录 `steps`（决策数）、`pass`、`rejected`、`engineInvalid`、`invalid`、`contested`、`late`、`moves`、`surrenders`，并保存精确的 `wallSamplesMs`、`computeSamplesMs`。`startupMs` 单独记录初始化耗时。`summary.json` 增加 `recorded`、`invalidGames`、`censored`、`completed`、`unfinished`、`endReasons`、`bySeat`、`byMap`、`byMode`、`pairwise`、`metadata` 和 `anomalies`。`metadata` 使用名单显式 `profile` 与适配器返回的 `implementation`、`options`，不再按 id 的 `s1-` 前缀分组。

延迟分位数为 nearest-rank p50/p95/p99，并给出样本数；旧 result 没有原始样本时只报告已有均值和最大值，`wall`/`compute` 为 null，不伪造分位数。`compute` 只在存在 `computeSamplesMs` 时计算均值/最大值和分位，旧记录中的累计 `computeMs` 不作为单步最大值。采样达到上限时 `latencySamplesTruncated`/`wallCoverage`/`computeCoverage` 标出覆盖与截断，报告不把截断样本当完整分布。`pass` 率只用带 `pass` 字段的决策作分母，`passCoverage` 给出覆盖决策/总决策；混合旧新结果不会把缺失字段当 0。有效局、无效局、完成局和截止局分开计数；截止局没有胜者，`resolvedWinRate` 排除截止局，积分率中的 0.5 只用于排序。FFA 表分别展示获胜率、生存分及各自的 bootstrap 区间；1v1 表展示积分率及其区间。模式表使用每模式真实有效局数，不按策略行累加。区间按 mapSeed 分簇；少于两个种子簇时为 null。异常列表包含无效局、截止局、缺局、零步、迟到/非法/争抢动作、种子簇不足、座位胜率差和缺失配对。

### 32 局固定赛事

`acceptance/tournament32.mjs` 生成显式 roster 与 schedule，冻结 manifest 和源码后运行 naive/easy/medium/hard：6 对 1v1 × 2 个 15×15 地图种子 × 双座 = 24 局，四人同 2 个 17×17 种子 × 4 轮换 = 8 局。`maxTurns` 2000，软截止 1000 ms，硬超时 15000 ms。

```bash
node acceptance/tournament32.mjs --tag 20261103
# 数据：runs/tournament32-20261103/（manifest、每局日志、summary、report）
```

每次使用新的 runDir，不与旧结果或场景验收目录混用；已冻结的 manifest 不可改写，恢复运行会跳过已完成局。

## 协议

真实 WebSocket：

```
ws://127.0.0.1:<port>/socket.io/?EIO=4&transport=websocket
```

必需入站：`join_private(room, privateId)`、`set_username(privateId, name)`、
`set_force_start(room, enabled)`、`attack(from, to, half, attackIndex)`、`clear_moves`、
`leave_game`、`cancel`。

必需出站：`queue_update`、`queue_left`、`error_set_username`、`gio_error`、`game_start`、
`game_update`、`game_won`、`game_lost`。

`queue_update.lobbyIndex` 是接收者自己的席位索引，`isForcing` 是接收者自己的准备状态，
`numForce` 是所有已准备席位。`game_update` 使用完整替换 diff：地图为
`[width,height,...armies,...terrain]` 的 `[0,length,...values]`，城市同理。每个玩家的
`generals` 中不可见者为 `-1`，隐藏格 `armies=0`，隐藏地形 `-3`，隐藏山/城 `-4`。

本机附加事件：`joined`（自己的席位）、`game_over`（正常结束，含胜者、回放 id 和房主）、
`game_aborted`（中止）、`room_update`（结束后房主变化）、`room_reset`（重开后返回大厅）。连续 1000 回合无有效移动的中止只发
`gio_error` 和 `game_aborted`，不会伪造 `game_won`/`game_lost`。`attack` 没有入队回执；
只有结算后的 `game_update.attackIndex` 才表示已消费。

## HTTP

| 路由 | 说明 |
|---|---|
| `GET /` | 房间入口 |
| `GET /games/<room>` | 真人网页 |
| `GET /viewer/<room>?player=<index>` | 本机展示画面，默认第 0 位玩家视角 |
| `GET /api/rooms/<room>/view?player=<index>` | 指定玩家的雾地图、公开排名和待处理队列；无身份、种子或全图 |
| `GET /healthz` | 存活与房间数 |
| `GET /api/rooms/<room>` | 公开大厅/状态；进行中不返回种子、地图或身份 |
| `POST /api/rooms/<room>/options` | 房主在大厅修改人数、种子、tickMs、width、height；分支房只接受 tickMs |
| `POST /api/rooms/<room>/control` | 房主控制游戏时钟或中止 |
| `GET /api/scenarios` | 固定场景预设摘要 |
| `POST /api/rooms/<room>/scenario` | 房主在大厅加载预设、导入场景或恢复随机地图；分支房拒绝 |
| `POST /api/rooms/<room>/scenario/export` | 房主在大厅或结束后导出初始场景；分支房拒绝 |
| `POST /api/rooms/<room>/reset` | 房主在结束后重开；分支房沿用同一 seed |
| `POST /api/replays/<id>` | 参赛者按自己的视野取回放帧；分支记录从 branchSeed 状态开始 |
| `POST /api/replays` | 按当前身份列出已结束回放 |
| `POST /api/replays/<id>/analysis` | 己方命令与结算记录，分页 |
| `POST /api/replays/<id>/branch` | 原参与者从 0-based frameIndex 创建独立分支房 |

没有公开全图、全将或全视野端点。回放帧只由该参赛者的 `Referee.observe(player)` 生成。
内存缓存最多 8 局、每局最多 4000 帧；启用磁盘记录后，该内存上限不会截断磁盘回放。

## 测试

完整测试需先在扩展仓根目录执行 `pnpm install --frozen-lockfile`，供集成测试加载当前扩展源码与 Cortico SDK。
再在本工具目录准备引擎缓存并运行（真实 `GeneralsClient`、World 和 Python S1，单进程）：

```bash
npm test
# 等价：
node --import tsx --no-warnings --test --test-isolation=none --test-timeout=60000 "tests/*.test.mjs"
```

测试需要 Python 3.10+；`ws`、`typescript`、`tsx`、`jsdom` 均由本工具声明。
16 个规则集成用例运行真实 Python S1，无 Persona 或 LLM。准备命令单独执行，测试没有联网下载步骤。
大厅地图编辑器由 `tests/editor-integration.test.mjs` 用真实 JSDOM、WebSocket 与 HTTP 覆盖；其日志写入
`artifacts/editor-integration-*.log`。
回放分支由 `tests/replay-branch.test.mjs` 覆盖核心重建，由 `tests/replay-branch-integration.test.mjs` 用真实 HTTP、
WebSocket、磁盘复盘和 JSDOM 覆盖权限、帧边界、分支房间、持久化重启、UI 导航和各规则；日志写入
`artifacts/replay-branch-integration-*.log`。practice 分支用例需要允许 Node spawn 子进程的环境。

## 边界

- 仅 WebSocket 传输；不实现 Engine.IO polling。
- 仅支持上述规则组合和 2–32 席；引擎位宽平台上限为 32；生成地图长宽各为 8–64 格。
- 不连接正式站、不启动真实 bot、不调用 LLM。
- 官方回放引擎需要单独准备的固定快照；第三方服务若移除旧版本，需从已有存档导入。
- 分支房不编辑地图，保留原局分队。分支创建受原局已结束、原参与者身份、房间名不冲突和 `maxRooms` 限制；未连接的分支大厅按 `branchRoomTtlMs` 清理。
- World 连接配置为 `serverUrl: "ws://127.0.0.1:3090/socket.io/?EIO=4&transport=websocket"`，加入的 room 与网页 `/games/<room>` 一致。
- 本工具的本机展示页允许操作者查看不同玩家的雾视角，仅适用于本机测试。
