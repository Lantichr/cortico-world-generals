import crypto from 'node:crypto';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { readSnapshot } from '../engine-snapshots.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = readSnapshot('31.4.3');
export const engineSha256 = crypto.createHash('sha256').update(source).digest('hex');
if (engineSha256 !== '01b18b3879edab11c1464ac58d1888050a1d48336f855f2e5682d17b94e5bbc7') throw Error('Official snapshot changed');
const ast = ts.createSourceFile('snapshot.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const wanted = new Set([9071, 5124, 7155, 3067]);
const modules = new Map();
function visit(node) {
  if (ts.isPropertyAssignment(node) && ts.isNumericLiteral(node.name) && wanted.has(Number(node.name.text))) {
    if (modules.has(Number(node.name.text))) throw Error('Duplicate module');
    modules.set(Number(node.name.text), node.initializer.getText(ast));
  }
  ts.forEachChild(node, visit);
}
visit(ast);
if (modules.size !== wanted.size) throw Error('Missing official module');
const cache = new Map();
const context = vm.createContext({ console: { log() {}, warn() {}, error() {} } });
function load(id) {
  if (cache.has(id)) return cache.get(id).exports;
  if (!wanted.has(id)) throw Error(`Unreviewed engine dependency ${id}`);
  const module = { exports: {} };
  cache.set(id, module);
  const factory = vm.runInContext(`(${modules.get(id)})`, context, { timeout: 1000 });
  factory(module, module.exports, load);
  return module.exports;
}
export const OfficialEngine = load(3067);
export const OfficialMap = load(5124);
export const OfficialMoveResolver = load(7155);
export function sourceModules() { return new Map(modules); }
