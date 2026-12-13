Owner: [`src/definition.ts`](src/definition.ts), [`src/config.ts`](src/config.ts) and [`src/proxy.ts`](src/proxy.ts).

# cortico-world-generals

[中文](README_zh.md)

A [Cortico](https://github.com/Pal-AI-Lab/Cortico) World for the generals.io Bot Server. It provides game observations, manual movement tools, a local board viewer, and the city-half-1 S1 backend. The default workflow gives the model the S2 role: select structured strategic goals while S1 executes moves.

This release candidate targets **World API 6**, tested with Cortico SDK 0.2.3. Manual tools, the viewer and autonomous S1 work with the unmodified host. [Operator-pause integration](docs/host-compatibility.md) is optional. The package uses the Bot Server, with human players joining at `bot.generals.io`.

For a compatible local server, set `worlds.generals.serverUrl` to its Engine.IO 4 WebSocket endpoint, such as `ws://127.0.0.1:3090/socket.io/?EIO=4&transport=websocket`, and restart the World. Room receipts use the server's HTTP origin for local addresses. Supported rules and server admission still require verification on that server; an established connection alone does not confirm admission.

## Screenshots

| Bot Server home | Turn 163 |
| --- | --- |
| ![Bot Server home](assets/screenshots/bot-server.png) | ![Turn 163](assets/screenshots/turn-163.png) |

| Turn 440 with Coo | Game over |
| --- | --- |
| ![Turn 440 with Coo](assets/screenshots/turn-440.png) | ![Game over](assets/screenshots/game-over.png) |

## Requirements

- A Cortico host supporting World API 6, with Node.js 22.15 or later.
- A private Bot Server account identifier and network access to `botws.generals.io`.
- For S1: a standard or City-State 1v1 or free-for-all room.
- For the default city-half-1 backend: Python 3.10+; no pip dependencies.

The World id is `generals`. The host must not contain an in-tree registration with the same id; setting that World's `enabled=false` does not remove the registration. Hosts using World API 5 must upgrade to an API 6 host before installing this package. See [host compatibility](docs/host-compatibility.md) for migration; retain `worlds.generals`, the deployment `.env` and Memory.

## Install

After the release is published, use Cortico's extension page to install `cortico-world-generals@next`, or run this **inside the Cortico host's extension directory** (`extensions/`, or the path set by `CORTICO_EXTENSIONS_DIR`):

```sh
corepack pnpm add --ignore-workspace cortico-world-generals@next
```

Before publication, clone this repository, run `pnpm install`, and select its directory in the host's extension installer. Restart the host after installation.

## First game

The market installs the World and its Python backend source. Install Python 3.10+ separately for the default backend, or switch to legacy from the room panel after a failed check. After generating or saving a Bot ID, you can ask in chat to register your Generals public username.

Choose a fast-response model for S2. The game keeps running while the model decides what to do, and frequent reports can increase token use.

1. Enable Generals in the host and open **加入房间** on its World page. Save an existing private Bot ID or generate one for a new account. The host stores it as CORTICO_GENERALS_USER_ID and restarts the enabled World. Keep the ID private.

2. If the Bot ID is new, use **注册用户名** to register a unique public name. The form adds the [Bot] prefix. After server confirmation, Coo and the room panel show the player site and room URL template. First-time human players can set their own name through the Bot Server tutorial, then choose a room name or ask Coo for a room link. Existing accounts can join directly.

3. Wait for the game server connection and Python initialization checks. If Python fails, install Python 3.10+ or set the Python executable in World settings and restart. You can retry after installing Python, or explicitly switch to legacy autonomous play without Python or S2.

4. Enter `your-room` or `https://bot.generals.io/games/your-room` and select **加入并委托 S1**. Wait for confirmed lobby admission, then copy or open the human room link. Start with standard 1v1.

5. Once the human has joined, select **投开始票**. The page distinguishes a sent vote from server confirmation. Alternatively, ask the model to call `generals_start_agent({"room":"your-room","forceStart":false})`, then `generals_set_force_start({"enabled":true})` when ready. Both join tools accept full room links for the configured server. A link for another site is rejected with the expected server address.

6. Once playing, ask the model to read `generals_strategy_brief` and submit goals with `generals_set_intent`. The default city-half-1 backend waits without an unfinished task. Enable `agent.autonomousWithoutTask` in the World settings and restart to let S1 take over during that time. Blocked tasks retain their goal. By default S1 may attempt an autonomous move on 25% of eligible blocked turns. See [the control contract](docs/contracts.md#control-and-strategic-intents) for task submission and replacement.

7. Open **对局画面** to watch. Use `generals_stop_agent` to stop S1. After a result, call `generals_leave`, join the next room and delegate again. For explicit manual play, use `generals_join_private`, then read the map and issue movement tools after game start.

For example, tell the model “Join `https://bot.generals.io/games/your-room`, do not vote yet, and give me the human room link.” Once ready, say “Vote to start and play standard 1v1 after the game begins.”

Tool examples show names and argument objects, not a separate command-line interface. The host exposes the tools to its Persona.

For headless deployments, set the account ID in the deployment's .env:

```dotenv
CORTICO_GENERALS_USER_ID=replace-with-your-private-account-id
```

Reuse an existing account's identifier. Anyone with this value can access that account; do not commit it.

Enable the World in the deployment configuration:

```json
{ "worlds": { "generals": { "enabled": true } } }
```

Restart the host. In a headless setup, register a new username with `generals_set_username` and wait for the server reply.

## Viewer and configuration

The default S1 backend is `city-half-1`, using packaged Harris routing and the S2 task executor. It requires explicit tasks; auto and autonomous fallback are unavailable.
An explicit `worlds.generals.agent.backend="legacy"` retains the previous backend.
Upgrading a config without a backend now selects city-half-1 and requires Python 3.10+.
See [backend setup and migration](docs/city-half.md) for Python configuration, S2 execution
reports and limits. The same delegation and intent tools work with either backend.

The read-only viewer listens on `127.0.0.1`. It shows the current fog view, player colors, armies, the local move cursor, submitted arrows and S1 plans. The white border follows the latest submitted destination; the Bot API supplies no selected-tile state. A processed action index does not prove a successful move or capture.

`viewer.port=0` allocates a port and reuses it across World restarts within the same host process. Set `worlds.generals.viewer.port` to a fixed unused port for a URL that survives host restarts. The World page exposes the current link. See [operations](docs/operations.md) for configuration defaults, OBS and recovery.

## Boundaries

- S1 supports confirmed standard and City-State 1v1 and free-for-all rules. Legacy also accepts team games with self-owned movement and no allied transfers or allied-general defense. The default city-half-1 backend also accepts Lookout/Observatory, Swamp and Desert without a modifier, plus Leapfrog-only or Defection-only games; teams, modifier combinations, other unsupported rules and tunnels stop its autonomous control.
- Without optional pause integration, the host's global pause leaves S1 running. Use `generals_stop_agent` to revoke delegation and request queue clearing, or deactivate the World. The remote game continues; processed moves cannot be recalled.
- There is no automatic reconnection. Restarting the World creates a fresh connection without restoring the room, start vote, delegation or intent.
- Current observations, last-seen facts and policy estimates have separate meanings. Hidden armies are not refreshed from history.
- Movement receipts confirm transmission. Known-mountain steps are skipped while later steps remain in order; filtering can leave a disconnected route.
- S1 search and simulations use stated assumptions and limited budgets. They do not guarantee a defense or victory.

## Documentation

- [Operations and configuration](docs/operations.md)
- [Tools, observations, intents and feedback](docs/contracts.md)
- [Engine and S1 architecture](docs/architecture.md)
- [Host compatibility](docs/host-compatibility.md)
- [Sources and research references](docs/references.md)
- [Release checks and publication](docs/releasing.md)
- [Standalone LLM evaluation](docs/llm-evaluation.md)
- [Multi-model timing calibration](docs/timing-evaluation.md)
- [Conversation during play](src/ENV_PROMPT.md#对局交流)

The default [environment prompt](src/ENV_PROMPT.md) describes game mechanics and tool use. It does not prescribe a persona or require commentary. A package or deployment file at `worlds/generals/ENV_PROMPT.md` can override it; see [operations](docs/operations.md#environment-prompt).

## Development

Use Node.js 24.15+ or 22.22.2+ for development with the pinned pnpm version.

```sh
corepack pnpm install
pnpm test
pnpm typecheck
pnpm typecheck:web
pnpm check:package
pnpm check:host-patch
```

Tests use local WebSocket/HTTP servers, an engine child process and a deterministic arena. They require no account, real bot or external network. The arena uses scripted opponents; its results do not measure strength against human players.

The npm package ships TypeScript source and local viewer assets. Version `0.1.0-rc.5` is intended for the `next` dist-tag. Publishing is performed separately from local checks.

The Git repository also contains an independent [loopback game server](tools/local-server/README.md)
with a player UI, viewer, replay journals, fixed scenarios and RPC tournaments. Install and prepare
its pinned engine cache separately. It is excluded from the World npm package.

## License

[MIT](LICENSE). This is an independent integration with generals.io; game names and the remote service belong to their respective owners.
