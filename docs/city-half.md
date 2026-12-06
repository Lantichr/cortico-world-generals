Owner: [`src/agent/city-half.ts`](../src/agent/city-half.ts), [`src/agent/python-channel.ts`](../src/agent/python-channel.ts), [`src/agent/city-half/`](../src/agent/city-half/), [`src/config.ts`](../src/config.ts) and [`compat/migrate-city-half.mjs`](../compat/migrate-city-half.mjs).

# city-half-1 backend

`worlds.generals.agent.backend` defaults to `city-half-1` in rc.4. An explicit `legacy`
selection is retained. Configurations without a backend also select city-half-1 on upgrade.
Python 3.10 or later must be available to the host process;
`pythonExecutable` accepts a command name or full executable path, with no shell arguments.
No pip packages are needed. Tools, account configuration and one-game delegation stay the same.

The isolated Python subprocess uses explicit UTF-8 mode for JSONL stdin and stdout,
independent of the Windows locale. Intent text and escaped quotes retain their original bytes.

```json
{
  "worlds": {
    "generals": {
      "enabled": true,
      "agent": {
        "backend": "city-half-1",
        "pythonExecutable": "python",
        "pythonTimeoutMs": 5000
      }
    }
  }
}
```

`generals_start_agent` starts delegation; it does not register an account. Once playing,
`generals_agent_status` reports `backend=city-half-1`, `method=harris_city_half` and an
`execution` object on the last decision. `generals_strategy_brief` includes execution mode,
phase, main-force position and allocated tile count, dated by the decision turn. The viewer
shows the sent next step and local cursor. Python import or startup failure appears as an S1
error on the first observation; manual observation and the viewer remain usable.

S2 selects expand, capture_city, gather, defend, scout or attack_general. The backend rejects
`auto`; a rejected submission preserves the previous accepted intent and revision. Without
an unfinished task, S1 waits by default. Set `worlds.generals.agent.autonomousWithoutTask`
to `true` and restart the World to let Harris play during that time. A blocked task retains
its target and retries on later observations. `worlds.generals.agent.autonomousWhenBlocked`
allows S1 to use unassigned forces within the active intent's constraints on a blocked turn.
This switch defaults to `true` and is independent of `autonomousWithoutTask`. With the
switch enabled, `agent.blockedAutonomyPercent` accepts integers from 0 to 100. The default
of 25 allows one attempt every four eligible blocked turns. A turn must have an unfinished blocked task with no pending move.
An attempt expires on that turn even if there is no legal move. Restart the World to apply
both settings. `generals_agent_status.blockedAutonomy` reports evaluated opportunities,
attempts and moves sent for its control epoch.
Visible emergency general defense and one-step general capture may preempt an unfinished task.
Task routing, gathering, transport and reinforcement remain available. `reserves` and
`avoidTiles` remain hard constraints, including during emergency defense. Preferences are
heuristics. Completed intents retain their constraints until replacement, clearing or expiry.

`agent.allowTaskReinforcement` and `agent.persistTaskTransport` are independent booleans,
both defaulting to `true`; restart the World after changing them. The first permits extra
donor transport to the main force during capture-city or attack-general tasks. Disabling it
retains route pickups and explicit gather/defend tasks. The second gives an existing supply
transport priority until delivery; disabling it re-evaluates attack and supply on every new
observation after confirming the preceding step. It can choose the same supply again.
Persistence still yields to emergency preemption, hard constraints and invalidated routes.
When reinforcement is disabled, persistence has no effect. Neither option changes the
Harris vendor policy, search limits or legacy backend. `agent_status` and `strategy_brief`
report both values in `taskExecution`, including before the first decision.

Arbitrary exact transfers, parallel force commands
and prescribed routes are outside this interface. The fixed backend search limits are
documented in its [source contract](../src/agent/city-half/README.md);
`decisionBudgetMs` and `maxSearchNodes` apply only to legacy. `pythonTimeoutMs` is a process
request deadline, including initialization; it does not tune search quality. A reply based on
an older map or intent is discarded. Slow computation can therefore skip moves.

Stop, pause notifications, result, disconnect and a new game terminate the Python instance.
Restarting delegation creates a fresh instance. Exceptions, malformed replies and timeouts
revoke autonomous control and request queue clearing; no backend switch occurs. Without the
optional host pause integration, global pause still leaves S1 running. Use `generals_stop_agent`
or disable the World when that integration is absent.

Supported by `city-half-1`: standard and City-State 1v1/FFA, rectangular maps, basic land,
cities, generals, mountains, fog, Lookout/Observatory terrain as impassable obstacles, Swamp
army drain, Desert land-growth exclusion, and one of Leapfrog or Defection when selected alone. Lookout/Observatory, Swamp and Desert are accepted
only without a modifier; special terrain with a modifier is rejected. Swamp and Desert metadata
are carried through the Python bridge. Lookout/Observatory vision is consumed only when the
server's actual observation frame exposes it; the policy does not add a vision contest or
vision-value strategy. Leapfrog reconciles the Harris general pointer only when a valid
authoritative general index moves; a fog `-1` does not erase prior state. Defection affects only
the pending source-army upper bound for a departing general; it does not pre-credit a route.
Desert is passable and does not receive the 50-tick land growth; city/general production remains.
Torus, teams, tunnels, strongholds, chess clocks, city regeneration and other modifiers are
rejected. Legacy remains standard/City-State only. Calculation tools (`generals_simulate_moves`
and planning) retain their stricter standard/City-State model.

## Configuration migration

To preserve the pre-rc.4 backend when upgrading a config with no backend field, run the
shipped migration without a backend flag. It records `legacy` for that case and preserves
existing explicit selections. To select city-half-1 explicitly:

```sh
node compat/migrate-city-half.mjs /path/to/config.json --city-half-1
node compat/migrate-city-half.mjs /path/to/config.json --city-half-1 --write
```

The first command is a dry run. `--write` creates a sibling `.bak` and atomically replaces
the config. Other settings and account identifiers are retained. Omit `--city-half-1` to
record the pre-rc.4 legacy default for missing backend fields while preserving explicit selections.
Use `--legacy` to select legacy explicitly. Both backend flags together are rejected.

## 中文

rc.4 默认使用 `city-half-1`；显式配置的 legacy 保留。重启 World 后使用原有
`generals_start_agent` 委托。宿主进程需要能运行 Python 3.10+；Windows 可将
`pythonExecutable` 写成 `C:\\Python312\\python.exe` 这样的完整路径。无需安装 pip 依赖。
旧配置未指定 backend 时也使用新默认值；若需保留旧策略，在升级前运行不带后端标记的迁移命令，
将旧默认值写为显式 legacy；`--legacy` 可显式切回旧后端。

S2 使用六种具体目标，拒绝 `auto`。默认无任务、完成、清除或到期后等待新任务。开启 `worlds.generals.agent.autonomousWithoutTask` 并重启 World 后，这些情况下由 Harris 自主行动。已完成任务的禁行和留守约束仍有效，直到替换、清除或到期。受阻任务继续重试。开启 `worlds.generals.agent.autonomousWhenBlocked` 后，S1 可在受阻回合使用未分配给任务的兵力，遵守原留守和禁行约束。这个开关与无任务自主独立，默认开启，重启 World 生效。`blocked_autonomous` 表示本回合选择了这种动作。开关启用后可用 `agent.blockedAutonomyPercent` 调整频率（整数 0–100，默认 25）。25 代表每四个符合条件的受阻回合放行一次。当回合没有合法动作时，不保留这次机会。`generals_agent_status.blockedAutonomy` 按控制轮次记录机会、尝试和实际发送步数。
紧急防守可抢占任务，但不能静默违反留守和禁行约束。进程出错或超时会停止 S1 并报告错误。
搜索预算配置只影响 legacy；`pythonTimeoutMs` 是请求超时，不是搜索强度。停止、换局、断线和
宿主提供的暂停通知都会结束当前 Python 实例。未接入暂停联动时，全局暂停仍不会停止 S1。

配置页的“允许任务内补兵”（`agent.allowTaskReinforcement`）和“保持补兵运输至送达”
（`agent.persistTaskTransport`）默认均开启，重启 World 生效。前者关闭时，攻城、攻将受阻
不额外向主力运兵；沿路合兵、明确集结/防守任务保留。后者关闭时，每个新观测先确认上一步，
再重新判断进攻或补兵，仍可能选择同一运输路线。开启时也可因紧急抢占、硬约束或路线失效
中断运输。补兵关闭时，持续运输开关无作用。两项不改变 legacy 或搜索预算，S2 可从摘要的
`taskExecution` 核对实际值。

本次 city-half-1 支持常规及 City-State 的 1v1/FFA、基础地形、Lookout/Observatory 作为不可通行
障碍、Swamp 扣兵、Desert 不获土地增兵，以及单独选择的 Leapfrog 或 Defection。Lookout/Observatory、Swamp 与 Desert 仅在没有 modifier 时
接受，特殊地形与 modifier 组合拒绝。Swamp、Desert 元数据经 Python 桥接；视野只消费服务器实际
观测帧暴露的内容，不主动争夺视野。Leapfrog 只在有效的权威王城索引变化时校准 Harris 指针；雾中的
`-1` 不会抹除历史。Defection 只放宽离开王城的 pending 来源上界，不预支路线返兵。Desert 可通行、
可占领，城/将仍每 2 tick 产兵，但不获 50 tick 土地增兵。Torus、队伍、隧道、要塞、时钟、城市恢复
和其他修改器仍拒绝；legacy 仍仅支持常规/City-State。`generals_simulate_moves` 与规划工具仍只按
常规/City-State 模型计算。
