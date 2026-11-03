#!/usr/bin/env node
/** One isolated policy per process; compatible with the local tournament JSONL protocol. */
import readline from 'node:readline';
import { createPolicy } from './profiles.mjs';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--profile') throw new Error('Usage: node practice/rpc-agent.mjs --profile <city-half-1|naive|easy|medium|hard>');
let policy;
try {
  for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let req;
    try {
      req = JSON.parse(line);
      let response;
      if (req.kind === 'close') { await policy?.close(); policy = null; response = { closed: true }; }
      else if (req.kind === 'init') {
        await policy?.close(); policy = null;
        policy = await createPolicy(args[1], req, req);
        response = { ready: true, ...policy.metadata };
      } else if (req.kind === 'step') {
        if (!policy) throw new Error('Initialize the policy first');
        response = await policy.step(req.observation);
      } else throw new Error('Unknown RPC request');
      process.stdout.write(JSON.stringify({ id: req.id, ...response }) + '\n');
      if (req.kind === 'close') break;
    } catch (error) { process.stdout.write(JSON.stringify({ id: req?.id ?? null, error: String(error.message) }) + '\n'); }
  }
} finally { await policy?.close(); }
