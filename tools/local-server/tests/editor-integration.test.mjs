import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { WebSocket } from 'ws';
import { launch, pair, observation, assertObservation } from './support/harness.mjs';
import { mountEditorHost } from '../public/editor-host.mjs';
import { normalizeScenario, presetScenario, scenarioSummary } from '../scenarios.mjs';
import { Referee } from '../referee-adapter.mjs';
import { cell, click, flush, pointer, setInput, setSelect } from './support/editor-harness.mjs';

const ROOM_SEQUENCE = { value: 0 };

async function until(predicate, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function visible(page, id) {
  return !page.document.getElementById(id).classList.contains('hidden');
}

async function createPage(harness, room, name, { join = true, viewer = false } = {}) {
  const roomName = encodeURIComponent(room);
  const url = viewer ? `${harness.address.url}viewer/${roomName}` : `${harness.address.url}games/${roomName}`;
  const [html, app] = await Promise.all([
    fetch(url).then((response) => response.text()),
    fetch(`${harness.address.url}public/app.js`).then((response) => response.text()),
  ]);
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const sockets = [];
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  window.WebSocket = class extends WebSocket {
    constructor(...args) { super(...args); sockets.push(this); }
  };
  window.fetch = (input, init) => fetch(new URL(input, window.location.href), init);
  window.URL.createObjectURL = () => 'blob:editor-integration';
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function click() { this.dataset.downloadClicked = 'true'; };
  const errors = [];
  window.addEventListener('error', (event) => errors.push(String(event.message)));
  window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)));
  window.eval(app);
  const page = {
    dom, window, document: window.document, sockets, errors,
    privateId: window.localStorage.getItem('generals.local.privateId'),
    host: null,
  };
  if (join) {
    window.document.getElementById('name-input').value = name;
    window.document.getElementById('join-button').click();
    await until(() => visible(page, 'lobby-panel'), 'lobby panel');
  }
  return page;
}

function mountHost(page, fetchImpl = page.window.fetch) {
  const host = mountEditorHost(page.document, { fetch: fetchImpl });
  page.host = host;
  return host;
}

async function cleanup(context) {
  for (const page of context.pages) {
    try { page.host?.dispose(); } catch { /* already disposed */ }
    for (const socket of page.sockets) {
      try { socket.terminate(); } catch { try { socket.close(); } catch { /* closed */ } }
    }
    try { page.window.close(); } catch { /* already closed */ }
  }
  for (const companion of context.companions) await companion.close().catch(() => {});
  await context.harness.stop().catch(() => {});
}

async function setupRoom(t, { players = 2, seed = 4242 } = {}) {
  const harness = await launch({ defaultPlayers: players });
  const room = `editor-${players}-${process.pid}-${++ROOM_SEQUENCE.value}`;
  const pages = [];
  const companions = [];
  const context = { harness, room, pages, companions, hostPage: null, privateId: null };
  t.after(() => cleanup(context));
  const hostPage = await createPage(harness, room, '房主');
  pages.push(hostPage);
  context.hostPage = hostPage;
  context.privateId = hostPage.privateId;
  const options = { privateId: hostPage.privateId, seed };
  if (players === 2) { options.width = 9; options.height = 9; }
  const configured = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/options`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options),
  });
  assert.equal(configured.status, 200);
  for (let index = 1; index < players; index++) {
    const companion = await harness.connect(`companion-${index}`);
    await companion.joinAndName(room, `private-companion-${index}`, `玩家 ${index + 1}`);
    companions.push(companion);
  }
  await until(() => (hostPage.document.getElementById('lobby-summary').textContent || '').includes(`${players}/${players}`), 'full lobby');
  await until(() => !hostPage.document.getElementById('open-editor').disabled, 'editor button enabled');
  return context;
}

async function openEditor(page, host) {
  const button = page.document.getElementById('open-editor');
  await until(() => !button.disabled, 'editor button');
  click(page.window, button);
  await until(() => host.editor, 'mounted editor');
  assert.equal(host.panel.classList.contains('hidden'), false);
  assert.equal(button.disabled, true, 'reopening is disabled while the editor is open');
  return host.editor;
}

function freeCells(editor) {
  const map = editor.model.getDraft().map;
  const used = new Set([
    ...map.generals.filter(Number.isInteger), ...map.mountains, ...map.lookouts,
    ...map.observatories, ...map.swamps, ...map.deserts,
    ...map.cities.map((city) => city.index), ...map.initialTiles.map((tile) => tile.index),
  ]);
  return Array.from({ length: map.width * map.height }, (_, index) => index).filter((index) => !used.has(index));
}

function paint(page, editor, tool, index) {
  click(page.window, editor.els.tools.querySelector(`[data-tool="${tool}"]`));
  pointer(page.window, editor, 'pointerdown', index);
  pointer(page.window, editor, 'pointerup', index);
}

async function addMountainWithUndo(page, editor, used) {
  for (const index of freeCells(editor)) {
    if (used.has(index)) continue;
    paint(page, editor, 'mountain', index);
    await flush();
    if (!editor.model.getDraft().map.mountains.includes(index)) continue;
    if (!editor.model.validate().ok) { click(page.window, editor.els.undo); continue; }
    click(page.window, editor.els.undo);
    assert.equal(editor.model.getDraft().map.mountains.includes(index), false, 'undo removes the painted mountain');
    paint(page, editor, 'mountain', index);
    await flush();
    assert.equal(editor.model.getDraft().map.mountains.includes(index), true);
    used.add(index);
    return index;
  }
  throw new Error('no mountain cell kept the map reachable');
}

async function addCityWithArmies(page, editor, used) {
  for (const index of freeCells(editor)) {
    if (used.has(index)) continue;
    paint(page, editor, 'city', index);
    await flush();
    if (!editor.model.getDraft().map.cities.some((city) => city.index === index)) continue;
    if (!editor.model.validate().ok) { click(page.window, editor.els.undo); continue; }
    click(page.window, editor.els.tools.querySelector('[data-tool="select"]'));
    click(page.window, cell(editor, index));
    setInput(page.window, editor.els.cityArmy, '25');
    setSelect(page.window, editor.els.owner, '0');
    setInput(page.window, editor.els.initialArmy, '7');
    const info = editor.model.getCell(index);
    assert.equal(info.cityArmies, 25);
    assert.equal(info.owner, 0);
    assert.equal(info.initialArmies, 7);
    used.add(index);
    return index;
  }
  throw new Error('no city cell kept the map valid');
}

async function addOwnedArmyCell(page, editor, used) {
  for (const index of freeCells(editor)) {
    if (used.has(index)) continue;
    click(page.window, editor.els.tools.querySelector('[data-tool="select"]'));
    click(page.window, cell(editor, index));
    setSelect(page.window, editor.els.owner, '0');
    setInput(page.window, editor.els.initialArmy, '12');
    const info = editor.model.getCell(index);
    if (info.owner !== 0 || info.initialArmies !== 12) continue;
    if (!editor.model.validate().ok) continue;
    used.add(index);
    return index;
  }
  throw new Error('no owned army cell was valid');
}

async function moveSecondGeneral(page, editor, used) {
  for (const index of freeCells(editor)) {
    if (used.has(index)) continue;
    click(page.window, editor.els.tools.querySelector('[data-tool="general"]'));
    setSelect(page.window, editor.els.seat, '1');
    pointer(page.window, editor, 'pointerdown', index);
    pointer(page.window, editor, 'pointerup', index);
    await flush();
    if (editor.model.getDraft().map.generals[1] !== index) { click(page.window, editor.els.undo); continue; }
    if (!editor.model.validate().ok) { click(page.window, editor.els.undo); continue; }
    used.add(index);
    return index;
  }
  throw new Error('no general destination kept the map valid');
}

async function exportAndImport(page, editor) {
  click(page.window, editor.els.exportButton);
  const exported = JSON.parse(editor.els.export.value);
  assert.doesNotThrow(() => normalizeScenario(exported));
  const imported = { ...exported, title: '导入后的地图' };
  editor.els.importText.value = JSON.stringify(imported);
  click(page.window, editor.els.importTextButton);
  await until(() => editor.model.title === '导入后的地图', 'import text applied');
  return imported;
}

async function clickApply(page, editor) {
  await until(() => !editor.els.apply.disabled, 'apply enabled');
  click(page.window, editor.els.apply);
}

async function exportRoom(harness, room, privateId) {
  const response = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/scenario/export`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId }),
  });
  const body = await response.json().catch(() => ({}));
  return { response, body };
}

async function applyRoom(harness, room, privateId, scenario, expectedToken) {
  const body = { privateId, scenario };
  if (expectedToken !== undefined) body.expectedToken = expectedToken;
  const response = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/scenario`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { response, body: data };
}

async function startAll(clients, room) {
  const starts = clients.map((client) => client.waitFor('game_start'));
  for (const client of clients) client.send('set_force_start', room, true);
  await Promise.all(starts);
}

async function startGame(page, context, companions) {
  const starts = companions.map((companion) => companion.waitFor('game_start'));
  const updates = companions.map((companion) => companion.waitFor('game_update'));
  for (const companion of companions) companion.send('set_force_start', context.room, true);
  const readyButton = page.document.getElementById('ready-button');
  await until(() => !readyButton.disabled, 'host ready button');
  click(page.window, readyButton);
  const results = await Promise.all([...starts, ...updates]);
  await until(() => visible(page, 'game-panel'), 'host game panel');
  return { starts: results.slice(0, companions.length), updates: results.slice(companions.length) };
}

function assertGameLayout(context, scenario, updates) {
  assert.deepEqual(context.harness.server.state.rooms.get(context.room).game.mapSpec, scenario.map);
  const reference = new Referee(scenario.map);
  for (let index = 0; index < updates.length; index++)
    assertObservation(observation(updates[index].args[0]), reference.observe(index + 1));
}

test('host opens the current random map, edits terrain/army/general, undo/import/export keep the room untouched, then applies and starts a real Referee game', async (t) => {
  const context = await setupRoom(t, { players: 2 });
  const page = context.hostPage;
  let failApply = false;
  const hostFetch = (input, init) => {
    const url = String(input);
    if (failApply && url.endsWith('/scenario') && init?.method === 'POST') return Promise.reject(new Error('网络断开'));
    return page.window.fetch(input, init);
  };
  const host = mountHost(page, hostFetch);
  const editor = await openEditor(page, host);
  const serverRoom = context.harness.server.state.rooms.get(context.room);
  assert.equal(serverRoom.scenario, null);
  assert.equal(serverRoom.phase, 'lobby');

  const used = new Set();
  const mountain = await addMountainWithUndo(page, editor, used);
  const city = await addCityWithArmies(page, editor, used);
  const army = await addOwnedArmyCell(page, editor, used);
  const general = await moveSecondGeneral(page, editor, used);
  const imported = await exportAndImport(page, editor);
  const draftBeforeApply = editor.model.toScenario();
  assert.equal(imported.title, '导入后的地图');
  assert.equal(serverRoom.scenario, null, 'local edits and import/export must not touch the room');
  assert.equal(serverRoom.phase, 'lobby');

  // A failed network apply reports in the panel and keeps the exact draft.
  failApply = true;
  await clickApply(page, editor);
  await until(() => editor.els.message.textContent.includes('网络断开') && !editor.isApplying(), 'network apply error');
  assert.equal(host.editor, editor, 'a failed apply leaves the editor open');
  assert.equal(serverRoom.scenario, null);
  assert.deepEqual(editor.model.toScenario(), draftBeforeApply, 'failed apply keeps the draft');

  // Set a ready vote; a successful apply must clear it.
  context.companions[0].send('set_force_start', context.room, true);
  await until(() => serverRoom.players[1].ready, 'companion ready before apply');
  failApply = false;
  await clickApply(page, editor);
  await until(() => serverRoom.scenario, 'room scenario applied');
  await until(() => host.editor === null, 'editor closed after apply');
  assert.equal(host.panel.classList.contains('hidden'), true);
  assert.equal(serverRoom.players.every((player) => !player.ready), true, 'apply clears ready votes');
  assert.equal(serverRoom.scenario.map.generals[1], general);
  assert.equal(serverRoom.scenario.map.cities.some((entry) => entry.index === city && entry.armies === 25), true);
  assert.equal(serverRoom.scenario.map.initialTiles.some((tile) => tile.index === city && tile.owner === 0 && tile.armies === 7), true);
  assert.equal(serverRoom.scenario.map.initialTiles.some((tile) => tile.index === army && tile.owner === 0 && tile.armies === 12), true);
  assert.equal(serverRoom.scenario.map.mountains.includes(mountain), true);
  assert.equal(serverRoom.scenario.title, '导入后的地图');
  await until(() => (page.document.getElementById('scenario-label').textContent || '').includes('导入后的地图'), 'lobby scenario label');

  const game = await startGame(page, context, context.companions);
  assert.equal(page.document.getElementById('open-editor').disabled, true, 'playing disables the lobby editor button');
  assert.equal(page.document.getElementById('open-editor').dataset.canEdit, 'false');
  assertGameLayout(context, serverRoom.scenario, game.updates);
  const gameRoom = context.harness.server.state.rooms.get(context.room);
  assert.equal(gameRoom.game.mapSpec.mountains.includes(mountain), true);
  assert.equal(gameRoom.game.mapSpec.generals[1], general);
  assert.equal(gameRoom.game.mapSpec.cities.find((entry) => entry.index === city).armies, 25);
  assert.equal(gameRoom.game.mapSpec.initialTiles.find((tile) => tile.index === city).armies, 7);
  assert.equal(gameRoom.game.mapSpec.initialTiles.find((tile) => tile.index === army).armies, 12);

  const rejected = await fetch(`${context.harness.address.url}api/rooms/${encodeURIComponent(context.room)}/scenario`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: context.privateId, scenario: draftBeforeApply }),
  });
  assert.equal(rejected.status, 403, 'the scenario endpoint rejects a playing room');
  assert.deepEqual(page.errors, []);
});

test('three- and five-player rooms can open their own current map, apply it and start real games', async (t) => {
  for (const players of [3, 5]) {
    const context = await setupRoom(t, { players });
    const page = context.hostPage;
    const host = mountHost(page);
    const editor = await openEditor(page, host);
    assert.equal(editor.model.players, players);
    assert.equal(editor.model.matchKind, players === 2 ? 'duel' : 'ffa');
    const used = new Set();
    await addMountainWithUndo(page, editor, used);
    const draft = editor.model.toScenario();
    assert.equal(draft.map.generals.length, players);
    await clickApply(page, editor);
    await until(() => context.harness.server.state.rooms.get(context.room).scenario, `applied ${players}p`);
    await until(() => host.editor === null, `closed ${players}p`);
    const game = await startGame(page, context, context.companions);
    const room = context.harness.server.state.rooms.get(context.room);
    assert.equal(room.scenario.map.generals.length, players);
    assert.equal(room.game.mapSpec.generals.length, players);
    assertGameLayout(context, room.scenario, game.updates);
    assert.deepEqual(page.errors, []);
  }
});

test('server-side scenario validation keeps the three-player editor draft and the room unchanged', async (t) => {
  const context = await setupRoom(t, { players: 3 });
  const page = context.hostPage;
  const host = mountHost(page);
  const editor = await openEditor(page, host);
  const twoSeat = normalizeScenario({
    version: 1, id: 'two-seat', title: '两座',
    map: { width: 9, height: 9, generals: [0, 80], mountains: [], cities: [], mode: 'standard' },
  });
  editor.els.importText.value = JSON.stringify(twoSeat);
  click(page.window, editor.els.importTextButton);
  await until(() => editor.model.players === 2, 'two-seat import');
  assert.equal(host.editor, editor);
  await clickApply(page, editor);
  await until(() => editor.els.message.textContent.includes('场景人数少于当前房间人数') && !editor.isApplying(), 'server validation error');
  assert.equal(context.harness.server.state.rooms.get(context.room).scenario, null);
  assert.equal(host.editor, editor);
  assert.equal(editor.model.players, 2);
  assert.equal(host.panel.classList.contains('hidden'), false);
});

test('cancelling a fixed-scenario edit leaves the old room map untouched and leaving closes an open editor', async (t) => {
  const context = await setupRoom(t, { players: 2 });
  const page = context.hostPage;
  const host = mountHost(page);
  const room = context.harness.server.state.rooms.get(context.room);
  const preset = presetScenario('city-general-return');
  const selected = await fetch(`${context.harness.address.url}api/rooms/${encodeURIComponent(context.room)}/scenario`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: context.privateId, preset: 'city-general-return' }),
  });
  assert.equal(selected.status, 200);
  await until(() => room.scenario, 'preset scenario');
  const before = scenarioSummary(room.scenario).hash;
  await until(() => (page.document.getElementById('scenario-label').textContent || '').includes('王城与相邻城市'), 'fixed scenario label');

  const editor = await openEditor(page, host);
  const used = new Set();
  await addMountainWithUndo(page, editor, used);
  click(page.window, editor.els.close);
  await until(() => host.editor === null, 'editor closed by cancel');
  assert.equal(host.panel.classList.contains('hidden'), true);
  assert.equal(scenarioSummary(room.scenario).hash, before, 'cancel must not change the room scenario');
  await until(() => page.document.getElementById('lobby-message').textContent.includes('房间没有修改'), 'cancel message');

  const reopened = await openEditor(page, host);
  assert.equal(reopened.model.getDraft().map.width, preset.map.width);
  click(page.window, page.document.getElementById('leave-lobby'));
  await until(() => host.editor === null, 'editor closed by leave');
  assert.equal(host.panel.classList.contains('hidden'), true);
});

test('non-host pages and viewer pages cannot open the editor and the owner-only export HTTP route rejects them', async (t) => {
  const harness = await launch({ defaultPlayers: 2 });
  const room = `editor-permission-${process.pid}-${++ROOM_SEQUENCE.value}`;
  const pages = [];
  const context = { harness, room, pages, companions: [] };
  t.after(() => cleanup(context));
  const hostPage = await createPage(harness, room, '房主');
  pages.push(hostPage);
  const companionPage = await createPage(harness, room, '非房主');
  pages.push(companionPage);
  await until(() => (hostPage.document.getElementById('lobby-summary').textContent || '').includes('2/2'), 'two lobby pages');
  const host = mountHost(hostPage);
  const companionHost = mountHost(companionPage);
  await until(() => !hostPage.document.getElementById('open-editor').disabled, 'host editor button');
  assert.equal(host.editor, null);
  assert.equal(companionPage.document.getElementById('open-editor').disabled, true, 'non-host button is disabled');
  assert.equal(hostPage.document.getElementById('open-editor').dataset.canEdit, 'true');
  assert.equal(companionPage.document.getElementById('open-editor').dataset.canEdit, 'false');

  const rejected = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/scenario/export`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: companionPage.privateId }),
  });
  assert.equal(rejected.status, 403);

  companionPage.document.dispatchEvent(new companionPage.window.CustomEvent('generals:editor-request', {
    detail: { room, privateId: companionPage.privateId },
  }));
  await flush();
  assert.equal(companionHost.editor, null);
  assert.equal(companionHost.panel.classList.contains('hidden'), true);
  await until(() => (companionPage.document.getElementById('lobby-message').textContent || '').includes('只有房主'), 'non-host error message');

  const viewerPage = await createPage(harness, room, 'viewer', { join: false, viewer: true });
  pages.push(viewerPage);
  const viewerHost = mountHost(viewerPage);
  assert.equal(viewerPage.document.getElementById('open-editor').classList.contains('hidden'), true);
  assert.equal(viewerPage.document.getElementById('open-editor').disabled, true);
  viewerPage.document.dispatchEvent(new viewerPage.window.CustomEvent('generals:editor-request', {
    detail: { room, privateId: hostPage.privateId },
  }));
  await flush();
  assert.equal(viewerHost.editor, null);
  assert.equal(viewerHost.panel.classList.contains('hidden'), true);
});

test('a pending apply is aborted when the room enters playing, and the playing server rejects scenario writes', async (t) => {
  const context = await setupRoom(t, { players: 2 });
  const page = context.hostPage;
  let pendingApply = null;
  let aborted = false;
  const hostFetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/scenario') && init?.method === 'POST') {
      return new Promise((resolve, reject) => {
        const signal = init.signal;
        const onAbort = () => {
          aborted = true;
          signal?.removeEventListener('abort', onAbort);
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        };
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        pendingApply = () => {
          signal?.removeEventListener('abort', onAbort);
          page.window.fetch(input, init).then(resolve, reject);
        };
      });
    }
    return page.window.fetch(input, init);
  };
  const host = mountHost(page, hostFetch);
  const editor = await openEditor(page, host);
  const draft = editor.model.toScenario();
  await clickApply(page, editor);
  await until(() => pendingApply && editor.isApplying(), 'pending apply');
  assert.equal(editor.els.close.disabled, true, 'close is disabled while applying');
  const start = context.companions[0].waitFor('game_start');
  context.companions[0].send('set_force_start', context.room, true);
  click(page.window, page.document.getElementById('ready-button'));
  await start;
  await until(() => aborted, 'pending apply aborted by phase change');
  await until(() => host.editor === null, 'editor disposed on playing');
  assert.equal(host.panel.classList.contains('hidden'), true);
  assert.equal(page.document.getElementById('open-editor').disabled, true, 'playing disables the editor button');
  assert.equal(context.harness.server.state.rooms.get(context.room).scenario, null, 'late apply did not reach the room');
  assert.equal(context.harness.server.state.rooms.get(context.room).phase, 'playing');
  const rejected = await fetch(`${context.harness.address.url}api/rooms/${encodeURIComponent(context.room)}/scenario`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: context.privateId, scenario: draft }),
  });
  assert.equal(rejected.status, 403);
});

test('scenario export token rotates on options/scenario/start/reset but not on ready or member updates', async (t) => {
  const harness = await launch({ defaultPlayers: 3 });
  const room = `token-rotation-${process.pid}-${++ROOM_SEQUENCE.value}`;
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await harness.stop();
  });
  const join = async (label, privateId, name) => {
    const client = await harness.connect(label);
    await client.joinAndName(room, privateId, name);
    clients.push(client);
    return client;
  };
  const a = await join('token-a', 'private-a', 'A');
  const b = await join('token-b', 'private-b', 'B');
  const first = await exportRoom(harness, room, 'private-a');
  assert.equal(first.response.status, 200);
  assert.equal(typeof first.body.token, 'string');
  assert.notEqual(first.body.token, 'private-a');
  assert.equal(first.body.token.includes('private-a'), false, 'the token does not contain identity');
  const publicRoom = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}`).then((response) => response.json());
  assert.equal(Object.hasOwn(publicRoom, 'token'), false);
  assert.equal(JSON.stringify(publicRoom).includes(first.body.token), false);

  const c = await join('token-c', 'private-c', 'C');
  const afterJoin = await exportRoom(harness, room, 'private-a');
  assert.equal(afterJoin.body.token, first.body.token, 'joining does not rotate the token');
  b.send('set_force_start', room, true);
  await until(() => harness.server.state.rooms.get(room).players[1].ready, 'ready vote');
  const afterReady = await exportRoom(harness, room, 'private-a');
  assert.equal(afterReady.body.token, first.body.token, 'ready does not rotate the token');

  const options = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/options`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-a', seed: 7_654_321 }),
  });
  assert.equal(options.status, 200);
  const afterOptions = await exportRoom(harness, room, 'private-a');
  assert.notEqual(afterOptions.body.token, afterReady.body.token, 'options change rotates the token');

  const changedScenario = { ...first.body.scenario, title: 'token rotation' };
  const scenarioImport = await applyRoom(harness, room, 'private-a', changedScenario);
  assert.equal(scenarioImport.response.status, 200);
  const afterScenario = await exportRoom(harness, room, 'private-a');
  assert.notEqual(afterScenario.body.token, afterOptions.body.token, 'scenario change rotates the token');

  await startAll(clients, room);
  const roomState = harness.server.state.rooms.get(room);
  await until(() => roomState.phase === 'playing', 'playing');
  const playingExport = await exportRoom(harness, room, 'private-a');
  assert.equal(playingExport.response.status, 403);
  const abort = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/control`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-a', action: 'abort', reason: 'operator' }),
  });
  assert.equal(abort.status, 200);
  await until(() => roomState.phase === 'ended', 'ended');
  const afterStart = await exportRoom(harness, room, 'private-a');
  assert.equal(afterStart.response.status, 200);
  assert.notEqual(afterStart.body.token, afterScenario.body.token, 'beginGame rotates the token');

  const reset = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/reset`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-a' }),
  });
  assert.equal(reset.status, 200);
  await until(() => roomState.phase === 'lobby', 'reset lobby');
  const afterReset = await exportRoom(harness, room, 'private-a');
  assert.equal(afterReset.response.status, 200);
  assert.notEqual(afterReset.body.token, afterStart.body.token, 'reset rotates the token');
  assert.equal(afterReset.body.token, roomState.editToken);
});

test('a stale apply token delayed until after start-abort-reset is rejected and the new lobby is unchanged', async (t) => {
  const harness = await launch({ defaultPlayers: 2 });
  const room = `token-delay-${process.pid}-${++ROOM_SEQUENCE.value}`;
  const [a, b] = await pair(harness, room);
  t.after(async () => {
    await Promise.allSettled([a.close(), b.close()]);
    await harness.stop();
  });
  const exported = await exportRoom(harness, room, 'private-a');
  assert.equal(exported.response.status, 200);
  const oldScenario = exported.body.scenario;
  const oldToken = exported.body.token;
  await startAll([a, b], room);
  const roomState = harness.server.state.rooms.get(room);
  await until(() => roomState.phase === 'playing', 'source playing');
  const abort = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/control`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-a', action: 'abort', reason: 'operator' }),
  });
  assert.equal(abort.status, 200);
  await until(() => roomState.phase === 'ended', 'source ended');
  const reset = await fetch(`${harness.address.url}api/rooms/${encodeURIComponent(room)}/reset`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: 'private-a' }),
  });
  assert.equal(reset.status, 200);
  await until(() => roomState.phase === 'lobby', 'source reset');
  const afterReset = await exportRoom(harness, room, 'private-a');
  assert.notEqual(afterReset.body.token, oldToken);
  const before = {
    scenario: roomState.scenario, seed: roomState.seed, width: roomState.width,
    height: roomState.height, phase: roomState.phase, token: roomState.editToken,
  };
  const lobbyScenario = afterReset.body.scenario;

  const stale = await applyRoom(harness, room, 'private-a', oldScenario, oldToken);
  assert.equal(stale.response.status, 409);
  assert.match(stale.body.error, /重新读取/);
  assert.equal(roomState.scenario, before.scenario, 'stale apply leaves the new lobby scenario unchanged');
  assert.equal(roomState.seed, before.seed);
  assert.equal(roomState.width, before.width);
  assert.equal(roomState.height, before.height);
  assert.equal(roomState.phase, before.phase);
  assert.equal(roomState.editToken, before.token, 'a rejected apply does not rotate the token');
  const lobbyAfter = await exportRoom(harness, room, 'private-a');
  assert.deepEqual(lobbyAfter.body.scenario, lobbyScenario, 'the generated new-lobby map is unchanged');

  const fresh = await applyRoom(harness, room, 'private-a', oldScenario, afterReset.body.token);
  assert.equal(fresh.response.status, 200);
  assert.equal(roomState.scenario !== null, true);
});

test('a token from another user or a deleted room instance cannot apply', async (t) => {
  const harness = await launch({ defaultPlayers: 2 });
  const room = `token-instance-${process.pid}-${++ROOM_SEQUENCE.value}`;
  const [a, b] = await pair(harness, room);
  const extra = [];
  t.after(async () => {
    await Promise.allSettled([a.close(), b.close(), ...extra.map((client) => client.close())]);
    await harness.stop();
  });
  const first = await exportRoom(harness, room, 'private-a');
  assert.equal(first.response.status, 200);
  const oldScenario = first.body.scenario;
  const oldToken = first.body.token;
  const nonOwner = await applyRoom(harness, room, 'private-b', oldScenario, oldToken);
  assert.equal(nonOwner.response.status, 403, 'the owner check precedes the token check');
  assert.equal(harness.server.state.rooms.get(room).scenario, null);

  const leftA = a.waitFor('queue_left');
  a.send('leave_game');
  await leftA;
  const leftB = b.waitFor('queue_left');
  b.send('leave_game');
  await leftB;
  await until(() => !harness.server.state.rooms.has(room), 'old room instance deleted');

  const a2 = await harness.connect('token-a2');
  await a2.joinAndName(room, 'private-a', 'A2');
  const b2 = await harness.connect('token-b2');
  await b2.joinAndName(room, 'private-b', 'B2');
  extra.push(a2, b2);
  const second = await exportRoom(harness, room, 'private-a');
  assert.equal(second.response.status, 200);
  assert.notEqual(second.body.token, oldToken, 'a new room instance gets a new token');
  const stale = await applyRoom(harness, room, 'private-a', oldScenario, oldToken);
  assert.equal(stale.response.status, 409);
  const newRoom = harness.server.state.rooms.get(room);
  assert.equal(newRoom.scenario, null);
  assert.equal(newRoom.editToken, second.body.token);

  const legacy = await applyRoom(harness, room, 'private-a', oldScenario);
  assert.equal(legacy.response.status, 200, 'the old no-token import interface stays compatible');
  assert.equal(newRoom.scenario !== null, true);
});

test('a host apply with a stale export token keeps the editor draft and asks to reread', async (t) => {
  const context = await setupRoom(t, { players: 2 });
  const page = context.hostPage;
  const host = mountHost(page);
  const editor = await openEditor(page, host);
  const draft = editor.model.toScenario();
  const roomState = context.harness.server.state.rooms.get(context.room);
  const options = await fetch(`${context.harness.address.url}api/rooms/${encodeURIComponent(context.room)}/options`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privateId: context.privateId, seed: 987654 }),
  });
  assert.equal(options.status, 200);
  await until(() => roomState.seed === 987654, 'external room settings changed');
  await until(() => host.editor === editor, 'editor stays open on an external settings change');
  await clickApply(page, editor);
  await until(() => editor.els.message.textContent.includes('重新打开') && !editor.isApplying(), 'token conflict message');
  assert.equal(host.editor, editor);
  assert.equal(host.panel.classList.contains('hidden'), false);
  assert.equal(roomState.scenario, null);
  assert.deepEqual(editor.model.toScenario(), draft, 'token conflict keeps the draft');
});

test('a socket loss closes an open editor before reconnect', async (t) => {
  const context = await setupRoom(t, { players: 2 });
  const page = context.hostPage;
  const host = mountHost(page);
  await openEditor(page, host);
  assert.ok(host.editor);
  const connection = [...context.harness.server.state.sockets].find((conn) => conn.roomId === context.room && conn.identity === context.privateId);
  assert.ok(connection, 'host connection is bound to the room and identity');
  connection.ws.terminate();
  await until(() => host.editor === null, 'editor closed on socket loss');
  assert.equal(host.panel.classList.contains('hidden'), true);
  assert.match(page.document.getElementById('connection-label').textContent, /断开|恢复/);
});

test('a lobby scenario change while editing invalidates the open editor instead of applying the stale draft', async (t) => {
  const context = await setupRoom(t, { players: 2 });
  const page = context.hostPage;
  const host = mountHost(page);
  const editor = await openEditor(page, host);
  const used = new Set();
  const mountain = await addMountainWithUndo(page, editor, used);
  assert.equal(context.harness.server.state.rooms.get(context.room).scenario, null);
  await until(() => page.document.getElementById('scenario-select').options.length > 1, 'scenario presets');
  setSelect(page.window, page.document.getElementById('scenario-select'), 'city-general-return');
  click(page.window, page.document.getElementById('load-scenario'));
  await until(() => context.harness.server.state.rooms.get(context.room).scenario, 'preset applied from lobby');
  await until(() => host.editor === null, 'editor invalidated by lobby change');
  assert.equal(host.panel.classList.contains('hidden'), true);
  const room = context.harness.server.state.rooms.get(context.room);
  assert.equal(room.scenario.map.mountains.includes(mountain), false, 'the stale editor draft never reached the room');
  assert.equal(room.scenario.id, 'city-general-return');
});

test('an export-network failure is shown in the lobby, leaves no editor and re-enables the button', async (t) => {
  const context = await setupRoom(t, { players: 2 });
  const page = context.hostPage;
  const host = mountHost(page, (input, init) => {
    const url = String(input);
    if (url.endsWith('/scenario/export')) return Promise.reject(new Error('读取网络失败'));
    return page.window.fetch(input, init);
  });
  const button = page.document.getElementById('open-editor');
  await until(() => !button.disabled, 'editor button');
  click(page.window, button);
  await until(() => (page.document.getElementById('lobby-message').textContent || '').includes('读取网络失败'), 'export error message');
  assert.equal(host.editor, null);
  assert.equal(host.panel.classList.contains('hidden'), true);
  assert.equal(context.harness.server.state.rooms.get(context.room).scenario, null);
  assert.equal(button.disabled, false, 'the failed open re-enables the button');
});

test('all editor assets are same-origin, whitelisted with correct MIME and loaded without unsafe CSP', async (t) => {
  const harness = await launch();
  t.after(() => harness.stop());
  const assets = [
    ['editor-model.mjs', /^text\/javascript; charset=utf-8$/],
    ['editor.mjs', /^text\/javascript; charset=utf-8$/],
    ['editor-host.mjs', /^text\/javascript; charset=utf-8$/],
    ['editor.css', /^text\/css; charset=utf-8$/],
  ];
  for (const [name, mime] of assets) {
    const response = await fetch(`${harness.address.url}public/${name}`);
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-type') || '', mime, name);
    const csp = response.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
  }
  const hostSource = await fetch(`${harness.address.url}public/editor-host.mjs`).then((response) => response.text());
  assert.match(hostSource, /import \{ mountEditor \} from '\.\/editor\.mjs'/);
  assert.match(hostSource, /mountEditorHost\(document/);
  const pageResponse = await fetch(`${harness.address.url}games/csp-room`);
  const pageCsp = pageResponse.headers.get('content-security-policy') || '';
  assert.match(pageCsp, /script-src 'self'/);
  assert.doesNotMatch(pageCsp, /unsafe-inline|unsafe-eval/);
  const page = await pageResponse.text();
  assert.match(page, /<script type="module" src="\/public\/app\.js"><\/script>/);
  assert.match(page, /<script type="module" src="\/public\/editor-host\.mjs"><\/script>/);
  assert.doesNotMatch(page, /(?:src|href)="https?:\/\//);
  assert.equal(/<script(?![^>]*src=)[^>]*>/.test(page), false, 'no inline scripts');
  const missing = await fetch(`${harness.address.url}public/not-editor.mjs`);
  assert.equal(missing.status, 404);
});
