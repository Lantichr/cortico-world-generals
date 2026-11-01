/** Minimal RPC game agent for exercising real process, transport and adjudication boundaries. */
import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.kind === 'init') { process.stdout.write(JSON.stringify({ id: req.id, ready: true }) + '\n'); continue; }
  if (req.kind === 'close') { process.stdout.write(JSON.stringify({ id: req.id, closed: true }) + '\n'); break; }
  if (process.argv.includes('--missing-move')) { process.stdout.write(JSON.stringify({ id: req.id }) + '\n'); continue; }
  if (process.argv.includes('--slow')) await new Promise((resolve) => setTimeout(resolve, 30));
  if (process.argv.includes('--hang')) await new Promise((resolve) => setTimeout(resolve, 2000));
  const o = req.observation;
  const owned = o.terrain.flatMap((owner, index) => owner === o.playerIndex && o.armies[index] > 1 ? [index] : [])
    .sort((a, b) => o.armies[b] - o.armies[a]);
  let move = null;
  if (owned.length) {
    const from = owned[0], queue = [{ index: from, first: null }], seen = new Set([from]);
    for (const step of queue) {
      if (step.index !== from && o.terrain[step.index] !== o.playerIndex) { move = { from, to: step.first, half: false }; break; }
      const i = step.index, w = o.width;
      const neighbors = [i % w < w - 1 ? i + 1 : -1, i + w < w * o.height ? i + w : -1, i % w ? i - 1 : -1, i >= w ? i - w : -1];
      for (const next of neighbors) if (next >= 0 && !seen.has(next) && ![-2, -4].includes(o.terrain[next])) {
        seen.add(next); queue.push({ index: next, first: step.first ?? next });
      }
    }
  }
  process.stdout.write(JSON.stringify({ id: req.id, move, computeMs: 0 }) + '\n');
}
