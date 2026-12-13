Owner: `package.json`, `src/agent/city-half/`, `src/client.ts` and `src/world.ts`.

# Changelog

## 0.1.0-rc.5

- Include four screenshots of the Bot Server and a match with Coo in the market listing and READMEs.
- Update the market introduction and add play conversation guidance, optional player name matching, and a post-game report for reviewing blocked autonomy.

- Add the extra setup tag and bilingual market descriptions for username and Python setup.
- Show first-use guidance in the room panel and support asking the model to register a public username.
- After username registration, offer the player site, the room URL template and a suggested room link.

## 0.1.0-rc.4

- Add `agent.blockedAutonomyPercent` to pace blocked-turn attempts and report sent moves.
- Group World settings by purpose. Enable `agent.autonomousWhenBlocked` by default and allow attempts on 25% of eligible blocked turns.
- Add an opt-in `agent.autonomousWithoutTask` setting for Harris to take over between S2 tasks.
- Default to city-half-1 and the S2-goal/S1-execution workflow; Python 3.10+ is required. Explicit legacy selections remain valid; use the shipped migration to preserve the old default for omitted backend fields.

- Confirm Lookout, Observatory, Leapfrog and Defection actions against current observations.
- Account for Desert growth without changing ordinary-map decisions.
- Build room links from the configured server URL, including local servers.
- S1 runs on Cortico 0.2.3 without a host patch. Global pause reaches S1 only when the optional pause hook is installed.

city-half-1 增加特殊地形与规则的动作确认、沙漠产兵核算；房间链接使用配置中的服务器地址。
普通地图决策保持回归对照。宿主暂停补丁仍为可选能力，未安装时全局暂停不会停止 S1。

## 0.1.0-rc.3

- Ship the optional city-half-1 S1 backend, its Python runtime sources and Harris MIT notice.
- Validate both backends and S2 intents from the packed extension.
