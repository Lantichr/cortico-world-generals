/** Special-rule derivative of a verified snapshot. Only two analysis functions are replaced.
 * Modules are compiled in memory with per-instance caches; ordinary imports and snapshot files are untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { ruleKnownWall, ruleProduction } from './rules.mjs';

const factories = new Map();
function compile(file, analysis) {
  if (factories.has(file)) return factories.get(file);
  const replacements = new Map([['production', 'ruleProduction'], ['knownWall', 'ruleKnownWall']]);
  const replaced = new Set();
  const transform = context => source => ts.visitNode(source, function visit(node) {
    if (ts.isFunctionDeclaration(node) && replacements.has(node.name?.text)) {
      replaced.add(node.name.text);
      const call = ts.factory.createCallExpression(ts.factory.createIdentifier(replacements.get(node.name.text)), undefined,
        node.parameters.map(parameter => parameter.name));
      return ts.factory.updateFunctionDeclaration(node, node.modifiers, node.asteriskToken, node.name,
        node.typeParameters, node.parameters, node.type,
        ts.factory.createBlock([ts.factory.createReturnStatement(call)], true));
    }
    return ts.visitEachChild(node, visit, context);
  });
  const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), { fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    transformers: analysis ? { before: [transform] } : undefined });
  if (analysis && replaced.size !== replacements.size) throw new Error('Snapshot rule analysis contract changed');
  const factory = new Function('require', 'module', 'exports', 'ruleProduction', 'ruleKnownWall', output.outputText);
  factories.set(file, factory); return factory;
}

export function loadRulePolicy(frozen) {
  const root = path.dirname(path.dirname(fileURLToPath(frozen.entry))), cache = new Map();
  function load(relative) {
    relative = relative.replaceAll('\\', '/');
    if (!Object.hasOwn(frozen.manifest.files, relative)) throw new Error(`Module outside verified snapshot: ${relative}`);
    if (cache.has(relative)) return cache.get(relative).exports;
    const module = { exports: {} }; cache.set(relative, module);
    const localRequire = request => load(path.posix.normalize(path.posix.join(path.posix.dirname(relative), request)));
    compile(path.join(root, relative), relative === 'agent/analysis.ts')(
      localRequire, module, module.exports, ruleProduction, ruleKnownWall);
    return module.exports;
  }
  return { GeneralsAgent: load(frozen.manifest.entry).GeneralsAgent, analysis: load('agent/analysis.ts') };
}
