import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dryMountWorld, fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { EXTENSION_API_VERSIONS, parseExtensionManifest } from 'cortico/extensions/manifest.ts';
import { checkDescribe } from 'cortico/extensions/describe-export.ts';
import definition from '../src/index.ts';
import { GENERALS } from '../src/definition.ts';
import { GENERALS_DEFAULTS } from '../src/config.ts';
import { GeneralsWorld } from '../src/world.ts';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
let scratchDir: string;

beforeEach(() => { scratchDir = mkdtempSync(join(tmpdir(), 'generals-definition-')); });
afterEach(() => { rmSync(scratchDir, { recursive: true, force: true }); });

describe('Generals extension contract', () => {
  it('declares independent task execution switches in the World configuration', () => {
    const cfg = definition.defaults();
    const group = new GeneralsWorld(cfg, '', 'UTC').webUi().config!
      .find((item) => item.id === 'world:generals:city-half-1')!;
    for (const key of ['allowTaskReinforcement', 'persistTaskTransport'] as const) {
      expect(cfg.agent[key]).toBe(GENERALS_DEFAULTS.agent[key]);
      expect(group.schema.properties[`worlds.generals.agent.${key}`])
        .toMatchObject({ type: 'boolean', 'x-hot': false });
    }
  });

  it('rejects coerced task execution switches at the World configuration boundary', () => {
    const cfg = definition.defaults();
    for (const key of ['allowTaskReinforcement', 'persistTaskTransport'] as const) {
      expect(() => new GeneralsWorld({ ...cfg, agent: { ...cfg.agent, [key]: 'false' } }, '', 'UTC'))
        .toThrow(`Invalid agent configuration: ${key}`);
    }
  });

  it('publishes an ESM World entry accepted by the installed SDK manifest parser', () => {
    expect(definition).toBe(GENERALS);
    expect(parseExtensionManifest(packageJson)).toMatchObject({
      ok: true, manifest: { kind: 'world', api: EXTENSION_API_VERSIONS.world },
    });
    expect(packageJson.keywords).toContain('cortico-world');
  });

  it('passes SDK dry mounting with default configuration and no account secret', async () => {
    const report = await dryMountWorld(definition, { scratchDir, packageDir, hasWebUiClient: Boolean(packageJson.cortico.webUiClient) });
    expect(report.failures).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('publishes a self-description matching live tools and the environment prompt', async () => {
    const report = await checkDescribe('world', definition, packageJson.cortico.describe, { scratchDir, packageDir });
    expect(report.failures).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(packageJson.files).toContain(packageJson.cortico.describe);
  });

  it('ships a self-contained room-panel client and declares its server methods', () => {
    const client = readFileSync(new URL('../' + packageJson.cortico.webUiClient, import.meta.url), 'utf8');
    expect(client).toContain('export default { panels: { room: { mount } } }');
    expect(readFileSync(new URL('../' + packageJson.cortico.webUiStyle, import.meta.url), 'utf8')).toContain('.generals-room');
    const world = new GeneralsWorld(definition.defaults(), '', 'UTC');
    expect(world.webUi().panels).toContainEqual({ id: 'room', title: '加入房间' });
    expect(world.webUi().invoke).toBeTypeOf('function');
  });

  it('returns independent nested configuration objects for each deployment', () => {
    const first = definition.defaults();
    const second = definition.defaults();
    first.agent.maxSearchNodes++;
    first.viewer.port++;
    expect(second).toEqual(GENERALS_DEFAULTS);
    expect(definition.defaults()).toEqual(GENERALS_DEFAULTS);
  });

  it('resolves the environment prompt and child entry inside the package', () => {
    const world = definition.create(fakeWorldContext(definition, { scratchDir, packageDir }));
    const prompt = world.webUi!().promptDocs!.find((doc) => doc.role === 'envPrompt')!;
    expect(readFileSync(prompt.path, 'utf8').trim().length).toBeGreaterThan(0);
    expect(fileURLToPath(new URL('../src/ENV_PROMPT.md', import.meta.url))).toBe(prompt.path);
    expect(readFileSync(new URL('../src/engine-child.ts', import.meta.url), 'utf8').length).toBeGreaterThan(0);
  });
});
