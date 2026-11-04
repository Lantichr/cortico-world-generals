/** Official 31.4.5 settlement and vision for supported special rules. */
import vm from 'node:vm';
import { readSnapshot } from './engine-snapshots.mjs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = readSnapshot('31.4.5');
export const rulesEngineSha256 = createHash('sha256').update(source).digest('hex');
if (rulesEngineSha256 !== '777be342300996f23a97e540248fa9765ab7f59534b0a7b2bc80f738ea325e8f') throw Error('Special-rule snapshot changed');
const ast = ts.createSourceFile('official.js', source, ts.ScriptTarget.Latest, true);
const wanted = new Set([9071, 5124, 7155, 3067, 1093, 9365, 7185, 6905, 2153, 1173, 6055, 6518, 5171]);
const modules = new Map(), cache = new Map();
function visit(node) {
  if (ts.isPropertyAssignment(node) && ts.isNumericLiteral(node.name) && wanted.has(Number(node.name.text)))
    modules.set(Number(node.name.text), node.initializer.getText(ast));
  ts.forEachChild(node, visit);
}
visit(ast);
const context = vm.createContext({ console: { log() {}, warn() {}, error() {} } });
function load(id) {
  if (cache.has(id)) return cache.get(id).exports;
  if (!modules.has(id)) throw Error(`Unreviewed special-rule dependency ${id}`);
  const module = { exports: {} }; cache.set(id, module);
  vm.runInContext(`(${modules.get(id)})`, context, { timeout: 1000 })(module, module.exports, load);
  return module.exports;
}
export const RulesEngine = load(3067);
export const VisionMap = load(9365);
export const ruleModes = ['standard', 'city-state', 'leapfrog', 'defection'];
export const terrainKinds = ['lookouts', 'observatories', 'swamps', 'deserts'];
export const modeModifiers = (mode) => mode === 'standard' ? [] : [{ 'leapfrog': 0, 'city-state': 1, 'defection': 9 }[mode]];
export function replayForRules(spec) {
  const players = spec.generals.map((_, index) => index);
  return { version: 19, mapWidth: spec.width, mapHeight: spec.height,
    generals: [...spec.generals], mountains: spec.mountains ?? [],
    cities: (spec.cities ?? []).map(c => c.index), cityArmies: (spec.cities ?? []).map(c => c.armies),
    ...Object.fromEntries(terrainKinds.map(key => [key, spec[key] ?? []])),
    neutrals: [], neutralArmies: [], tunnels: [], strongholds: [], lights: [],
    modifiers: modeModifiers(spec.mode ?? 'standard'), usernames: players.map(i => `Player ${i}`),
    stars: [], playerColors: players, teams: spec.teams ?? players, moves: [], afks: [], chats: [], generalTrades: [] };
}
