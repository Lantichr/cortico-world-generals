#!/usr/bin/env node
/** Command-line entry for the loopback Generals-compatible server. */



function usage() {
  console.log(`用法: node cli.mjs [选项]

  --port <n>      监听端口，默认 3090；0 表示自动分配
  --tick-ms <n>   默认每回合毫秒数，默认 500
  --players <n>   新房间默认人数，2-32，默认 2
  --replay-dir <目录>  复盘目录，默认 ./data/replays
  --reconnect-grace-ms <n>  断线保留席位毫秒数，默认 30000
  --help          显示这段说明

服务器只绑定 127.0.0.1。打开 http://127.0.0.1:<port>/ 进入房间。`);
}

function integer(value, name, min, max) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} 必须是 ${min}-${max} 的整数`);
  return parsed;
}

const options = { port: 3090, tickMs: 500, players: 2, replayDir: './data/replays', reconnectGraceMs: 30000 };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--replay-dir') {
    options.replayDir = argv[++i];
    if (!options.replayDir) throw new Error('--replay-dir requires a directory');
    continue;
  }
  if (arg === '--reconnect-grace-ms') {
    options.reconnectGraceMs = integer(argv[++i], '--reconnect-grace-ms', 0, 300_000);
    continue;
  }
  if (arg.startsWith('--reconnect-grace-ms=')) {
    options.reconnectGraceMs = integer(arg.slice('--reconnect-grace-ms='.length), '--reconnect-grace-ms', 0, 300_000);
    continue;
  }
  if (arg === '--help' || arg === '-h') {
    usage();
    process.exit(0);
  }
  if (arg === '--port') {
    options.port = integer(argv[++i], '--port', 0, 65_535);
    continue;
  }
  if (arg.startsWith('--port=')) {
    options.port = integer(arg.slice('--port='.length), '--port', 0, 65_535);
    continue;
  }
  if (arg === '--tick-ms') {
    options.tickMs = integer(argv[++i], '--tick-ms', 50, 10_000);
    continue;
  }
  if (arg.startsWith('--tick-ms=')) {
    options.tickMs = integer(arg.slice('--tick-ms='.length), '--tick-ms', 50, 10_000);
    continue;
  }
  if (arg === '--players') {
    options.players = integer(argv[++i], '--players', 2, 32);
    continue;
  }
  if (arg.startsWith('--players=')) {
    options.players = integer(arg.slice('--players='.length), '--players', 2, 32);
    continue;
  }
  console.error(`未知参数: ${arg}`);
  usage();
  process.exit(2);
}

let server;
try {
  const { startLocalServer } = await import('./server.mjs');
  server = await startLocalServer({ ...options, defaultPlayers: options.players, logger: console });
} catch (error) {
  console.error(`启动失败: ${String(error?.message ?? error)}`);
  process.exit(1);
}
const address = server.address();
console.log(`Generals 本机服务器已启动: ${address.url}`);
console.log(`房间入口: ${server.urlFor('local-1')}`);
console.log('按 Ctrl+C 停止。');

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await server.stop();
  console.log('Generals 本机服务器已停止。');
  process.exit(0);
}

process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
