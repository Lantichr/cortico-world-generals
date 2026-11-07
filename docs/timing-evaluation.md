Owner: `scripts/eval-timing.ts`, `scripts/llm-suite/timing-*.ts`, `scripts/llm-suite/runner.ts`, `src/evaluation-config.ts`, `src/config.ts`, `src/world.ts`.

# 多模型 S2 计时评测

`pnpm eval:timing` 校准完整响应、首次接受变更和整轮工具交互的耗时，再比较实时对局的截止与报告频率。命令从源码仓运行，不包含在npm包内；不启动Cortico bot、连接账号或改写部署。

`s1.allowTaskReinforcement` 和 `s1.persistTaskTransport` 分别控制 city-half-1
攻城、攻将任务内的额外补兵与运输续行，默认均开启；其他后端忽略。

## 运行

[`examples/timing-models.json`](../examples/timing-models.json) 提供现有官方接口配置。复制条目并修改 `id`、`model` 可测试其他模型；不同推理配置使用独立id。模型名原样发送，接口、思考与token参数沿用[独立评测](llm-evaluation.md)的三种协议。账号权限和参数支持由服务校验。

密钥只从 `apiKeyEnv` 指定的 `CORTICO_*` 进程环境变量读取，不接受明文apiKey，不自动寻找历史凭据。manifest保存变量名，不保存变量值。

```powershell
pnpm eval:timing --config examples/timing-models.json --out scratch/timing-smoke --smoke
pnpm eval:timing --config examples/timing-models.json --out scratch/timing-calibration --stage calibrate
pnpm eval:timing --config examples/timing-models.json --out scratch/timing-all
```

`--models id1,id2` 选择子集。每次使用新输出目录。smoke只运行legacy、1v1、保持任务和夺城各一轮，最多12次请求；不降低产生建议所需的默认32周期样本量。HTTP 400/401/403/404停用该模型配置，其他配置继续，不自动重试或换模型。请求总预算计入失败尝试，缺失案例不记通过。

## World 配置页

配置声明由宿主现有表单渲染，路径前缀为 `worlds.generals`：

| 字段 | 生效范围 |
|---|---|
| `agent.reportIntervalMs` | 实际World常规报告间隔 |
| `agent.minReportIntervalMs` | 游戏更新引起的提前报告最短间隔；控制切换立即报告，0保留原行为 |
| `evaluation.requestTimeoutMs` | 独立评测单请求截止 |
| `evaluation.cycleTimeoutMs` | 独立评测整轮截止 |
| `evaluation.reportIntervalMs` | 独立评测常规周期间隔 |
| `evaluation.minReportIntervalMs` | 独立评测事件周期间隔 |
| `evaluation.maxToolRounds` / `maxToolCalls` | 每周期请求/工具预算 |
| `evaluation.maxContextChars` | 序列化消息字符上限 |

World运行参数重启World生效；评测参数保存后通过以下命令读取：

```powershell
pnpm eval:timing --config examples/timing-models.json --world-config /path/to/deployment/config.json --out scratch/timing-from-world
```

只读取 `worlds.generals.evaluation`，独立配置的 `limits` 显式值优先，其余补默认值。其他部署字段不写入manifest。模型列表、凭据变量、样本和总预算由独立配置提供。

评测截止不取消Persona主模型：WorldHost没有该接口。没有向Core、Persona或provider加入游戏分支。评测候选不会自动改写实际World报告参数。

## 样本与调度

默认校准：旧S1、city-half-1 × 1v1/FFA × 保持、扩张、夺城、已知敌将、防守、受阻、目标失守、持续驻军 × 三次重复，共96周期/模型。`backends` 也接受 `legacy` 和 `s1-new`。city-half-1需要Python，旧/新快照在导入前校验manifest，退出关闭资源。

校准冻结棋钟，先执行一次不发送移动的S1预决策，首包包含实际任务与执行反馈；首包和续轮使用现有工具契约、目标事实、持续任务和变化反馈。每个模型独立估计，不混合其他模型或推理配置的分布。模型次序在同一局面间轮换。

整轮上限覆盖查询、工具回执与续轮。每请求同时受单请求上限和整轮剩余时间约束。截止后保留旧有效意图，S1继续；迟到结果不执行，意图依据与期限不自动修改。忽略取消的请求未结算时不启动本席下一周期。

候选为整轮p95的0.75/1/1.5倍，以及周期p90的0.5/1/2倍（间隔至少2秒）；单请求上限为总体及各回复类别p95最大值的1.25倍。周期、轮数和上下文预算分开记录。

`all` 比较原配置、三档截止、三档间隔和纯S1对照，重复设置去重。截止组频率固定，频率组整轮截止固定为中档。未通过实时质量检查前不自动选优；样本或完成覆盖不足则建议为null并跳过扫描。

实时阶段默认240 turn、500ms/turn；S1和脚本对手在模型思考时继续行动，不追赶补帧。对手固定turn攻击，源格失效记pass和原因，不读取模型输出后重选动作。S1计算耗时会延长实际tick，逐帧日志可核对时钟。

## 独立实验配置

| 字段 | 默认 |
|---|---|
| `backends` | `s1-old`, `city-half-1` |
| `formats` | `duel`, `ffa` |
| `situations` | `hold`, `expand`, `city`, `general`, `defend`, `blocked`, `lost-target`, `sustained` |
| `calibrationRepetitions` / `validationRepetitions` | 3 / 1 |
| `minimumCalibrationCycles` | 32 |
| `requestBudget` | 2000，所有模型合计 |
| `validationTurns` / `tickMs` | 240 / 500 |
| `s1` | 搜索节点、决策预算、Python路径和超时 |
| `injectedDelaysMs` | 空；只在scripted模式使用 |

`mode: "scripted"` 和延迟数组用于离线调度验收。脚本先按请求时事实计算回复，再延迟交付；其结果不代表LLM速度。正式全矩阵可能运行较久，应先smoke，再校准，再根据预算运行扫描。

## 结果与解释

`manifest.json` 保存配置、提示、源码哈希、版本；`events.jsonl` 保存逐请求/周期/工具和逐turn裁判记录。模型只见遮雾观测；全知归档只用于验收。`summary.json` 与 `report.md` 包含：

- 请求、整轮、首次接受变更的p50/p90/p95，以及按局面分组的周期bootstrap区间。
- 单请求/整轮超时、终局取消、上下文与工具预算截止。失败与截断没有有限完成时间，保留在运营分位数分母中；它不是服务延迟的无偏估计。缺失首次发令不记0秒。
- 指令事实年龄、重要变化到下一周期开启的turn数、请求/分钟和tokens。
- 后端实际移动的任务、自主、紧急抢占分类，不用工具接受次数替代动作。异步S1计算期间意图改变时，旧动作丢弃，下一turn重规划。
- 防守、夺城、攻将和未来驻军的客观检查；其他情境仅诊断，不强设唯一策略。提前胜利使未来驻军窗口缺失时记截断。

未提供价格时只报告tokens；失败未返回usage时不能准确估算费用。非流式接口没有TTFT，不执行半份工具JSON。

短场景不构成完整比赛实力排名，也不自动证明质量非劣。校准和扫描使用相同局面类别，采纳前应增加独立场景验证并审查任务质量。保持任务可以没有变更，周期结束时间与首次接受变更分开统计。
