Owner: `engine-snapshots.mjs`, `scripts/prepare-engines.mjs`, `referee/engine-loader.mjs` and `rules-engine.mjs`.

# Engine sources

The server loads selected replay-engine modules from two Generals.io browser bundles:

| Use | Version | SHA256 |
| --- | --- | --- |
| Standard settlement | [31.4.3](https://generals.io/generals-main-prod-v31.4.3-485dbf55.js) | `01b18b3879edab11c1464ac58d1888050a1d48336f855f2e5682d17b94e5bbc7` |
| Special settlement and vision | [31.4.5](https://generals.io/generals-main-prod-v31.4.5-e5c53eb3.js) | `777be342300996f23a97e540248fa9765ab7f59534b0a7b2bc80f738ea325e8f` |

These bundles are external dependencies. No redistribution license has been identified for them;
the repository's MIT license does not cover them. Neither bundle nor extracted module source is
included in Git or the npm extension. The operator prepares a local cache explicitly, by download
or by importing their archived copies. No package install hook downloads or executes a bundle.

Loaders verify the complete source hash, select a fixed module allowlist and reject additional
dependencies. They provide no Node APIs to the VM. This pins the tested rules; it does not turn
the VM into a security sandbox for arbitrary scripts. Unpinned snapshots require code review
and a new compatibility test run.

`referee/` contains the project's own adapter, map generator, JSONL RPC transport, schedule and
standings code, promoted from its offline benchmark. These files are covered by the repository
license. The UI assets in `public/` are repository source; they do not copy the official website's
page bundle or images.

## 中文

官方客户端快照不纳入本仓 MIT 授权，也不随 Git/npm 分发。操作者通过准备命令下载或从已有存档导入，
缓存默认留在 `.cache/engines/`；运行时核对完整哈希，只加载已列出的模块。替换引擎版本需重新验收规则。
