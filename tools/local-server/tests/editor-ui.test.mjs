import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScenario } from '../scenarios.mjs';
import {
  cell, click, createEditorHarness, flush, keydown, mockBoardRect, pointer,
  scenarioForPlayers, setInput, setSelect, waitFor,
} from './support/editor-harness.mjs';

function twoSeatScenario({ width = 5, height = 5, id = 'ui-map', title = 'UI 地图', mountains = [], lookouts = [], cities = [], initialTiles = [] } = {}) {
  return {
    version: 1, id, title,
    map: {
      width, height, generals: [0, width * height - 1], mountains, cities, initialTiles,
      mode: 'standard', ...(lookouts.length ? { lookouts } : {}),
    },
  };
}

test('a new draft requires every seat, paints capitals with the seat picker and applies only after local validation', async (t) => {
  const applied = [];
  let closed = null;
  const h = createEditorHarness({
    players: 2, width: 8, height: 8,
    onApply: (scenario) => { applied.push(scenario); },
    onClose: (info) => { closed = info; },
  });
  t.after(() => h.dispose());
  const { editor, window, container } = h;
  assert.equal(editor.els.board.querySelectorAll('.editor-cell').length, 64);
  assert.equal(editor.els.apply.disabled, true);
  assert.match(editor.els.errors.textContent, /王城未放置：玩家 1/);
  assert.match(editor.els.errors.textContent, /王城未放置：玩家 2/);
  assert.match(editor.els.state.textContent, /未应用/);
  assert.match(editor.els.status.textContent, /草稿未应用/);
  assert.match(editor.els.format.textContent, /1v1/);
  assert.equal(await editor.apply(), false, 'an incomplete draft cannot reach the host');
  assert.equal(applied.length, 0);
  assert.match(editor.els.message.textContent, /错误/);

  click(window, editor.els.tools.querySelector('[data-tool="general"]'));
  setSelect(window, editor.els.seat, '0');
  pointer(window, editor, 'pointerdown', 10);
  assert.equal(editor.model.getDraft().map.generals[0], 10);
  assert.equal(editor.els.apply.disabled, true);
  setSelect(window, editor.els.seat, '1');
  pointer(window, editor, 'pointerdown', 60);
  assert.deepEqual(editor.model.getDraft().map.generals, [10, 60]);
  assert.equal(editor.els.apply.disabled, false);
  assert.equal(applied.length, 0, 'editing alone must not call the host');

  await editor.apply();
  assert.equal(applied.length, 1);
  assert.doesNotThrow(() => normalizeScenario(applied[0]));
  assert.deepEqual(applied[0].map.generals, [10, 60]);
  assert.equal(closed?.applied, true);
  assert.equal(closed?.scenario.map.generals[1], 60);
  assert.equal(container.querySelector('.editor'), null, 'successful apply closes the panel');
  assert.equal(editor.isDirty(), false);
});

test('pointer drag paints one undoable stroke and undo/redo buttons restore it', async (t) => {
  const h = createEditorHarness({ scenario: twoSeatScenario() });
  t.after(() => h.dispose());
  const { editor, window } = h;
  mockBoardRect(editor);
  click(window, editor.els.tools.querySelector('[data-tool="mountain"]'));
  pointer(window, editor, 'pointerdown', 1);
  pointer(window, editor, 'pointermove', 2);
  pointer(window, editor, 'pointermove', 3);
  pointer(window, editor, 'pointerup', 3);
  await flush();
  assert.deepEqual(editor.model.getDraft().map.mountains, [1, 2, 3]);
  assert.match(editor.els.selection.textContent, /#3/);
  click(window, editor.els.undo);
  assert.deepEqual(editor.model.getDraft().map.mountains, []);
  click(window, editor.els.redo);
  assert.deepEqual(editor.model.getDraft().map.mountains, [1, 2, 3]);
});

test('import accepts pasted JSON; inspector edits preserve city garrison and initial army through export', async (t) => {
  const h = createEditorHarness({ scenario: twoSeatScenario() });
  t.after(() => h.dispose());
  const { editor, window, downloads } = h;
  const imported = {
    version: 1, id: 'pasted-map', title: '粘贴地图',
    map: { width: 5, height: 5, generals: [0, 24], mountains: [12], cities: [], mode: 'standard' },
  };
  editor.els.importText.value = JSON.stringify(imported);
  click(window, editor.els.importTextButton);
  assert.equal(editor.model.width, 5);
  assert.equal(editor.model.id, 'pasted-map');
  assert.match(editor.els.message.textContent, /已导入草稿/);
  assert.match(editor.els.state.textContent, /未应用/);
  assert.equal(editor.els.board.querySelectorAll('.editor-cell').length, 25);

  click(window, editor.els.tools.querySelector('[data-tool="city"]'));
  pointer(window, editor, 'pointerdown', 7);
  pointer(window, editor, 'pointerup', 7);
  await flush();
  assert.equal(editor.model.getCell(7).surface, 'city');
  assert.equal(editor.model.getCell(7).cityArmies, 0, 'standard city garrison defaults to 0');
  click(window, editor.els.tools.querySelector('[data-tool="select"]'));
  click(window, cell(editor, 7));
  setInput(window, editor.els.cityArmy, '25');
  assert.equal(editor.model.getCell(7).cityArmies, 25);
  setSelect(window, editor.els.owner, '0');
  assert.equal(editor.model.getCell(7).owner, 0);
  assert.equal(editor.model.getCell(7).initialArmies, 25);
  setInput(window, editor.els.initialArmy, '30');
  assert.equal(editor.model.getCell(7).cityArmies, 25, 'city garrison is independent');
  assert.equal(editor.model.getCell(7).initialArmies, 30, 'initial tile army is independent');

  click(window, editor.els.exportButton);
  const exported = JSON.parse(editor.els.export.value);
  assert.equal(exported.id, 'pasted-map');
  assert.deepEqual(exported.map.cities, [{ index: 7, armies: 25 }]);
  assert.deepEqual(exported.map.initialTiles, [{ index: 7, owner: 0, armies: 30 }]);
  assert.doesNotThrow(() => normalizeScenario(exported));
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].download, 'pasted-map.json');
});

test('shrinking the map lists every out-of-bounds object and refuses until confirmed', async (t) => {
  const h = createEditorHarness({ scenario: twoSeatScenario({ cities: [{ index: 6, armies: 3 }], initialTiles: [{ index: 6, owner: 0, armies: 9 }] }) });
  t.after(() => h.dispose());
  const { editor, window } = h;
  setInput(window, editor.els.width, '3');
  setInput(window, editor.els.height, '3', 'input');
  click(window, editor.els.resize);
  assert.equal(editor.model.width, 5, 'refused resize leaves the draft untouched');
  assert.equal(editor.els.confirm.classList.contains('hidden'), false);
  assert.match(editor.els.confirmText.textContent, /王城/);
  assert.match(editor.els.confirmList.textContent, /玩家 2/);
  assert.match(editor.els.message.textContent, /需要移除/);

  click(window, editor.els.confirmCancel);
  assert.equal(editor.model.width, 5);
  assert.equal(editor.els.confirm.classList.contains('hidden'), true);
  assert.equal(editor.els.width.value, '5');

  setInput(window, editor.els.width, '3');
  setInput(window, editor.els.height, '3', 'input');
  click(window, editor.els.resize);
  click(window, editor.els.confirmOk);
  assert.equal(editor.model.width, 3);
  assert.equal(editor.model.height, 3);
  assert.deepEqual(editor.model.getDraft().map.generals, [0, null]);
  assert.deepEqual(editor.model.getDraft().map.cities, [{ index: 4, armies: 3 }]);
  assert.deepEqual(editor.model.getDraft().map.initialTiles, [{ index: 4, owner: 0, armies: 9 }]);
  assert.match(editor.els.message.textContent, /移除 1 个对象/);
});

test('reducing seats explains and then removes retired generals only after confirmation', async (t) => {
  const h = createEditorHarness({ scenario: scenarioForPlayers(4, { width: 8, height: 8 }) });
  t.after(() => h.dispose());
  const { editor, window } = h;
  setSelect(window, editor.els.players, '2');
  assert.equal(editor.model.players, 4);
  assert.equal(editor.els.confirm.classList.contains('hidden'), false);
  assert.match(editor.els.confirmText.textContent, /减少到 2 人/);
  assert.match(editor.els.confirmList.textContent, /玩家 3/);
  assert.match(editor.els.confirmList.textContent, /玩家 4/);
  assert.equal(editor.els.players.value, '4');
  click(window, editor.els.confirmOk);
  assert.equal(editor.model.players, 2);
  assert.deepEqual(editor.model.getDraft().map.generals, [0, 3]);
  assert.equal(editor.els.legend.querySelectorAll('[data-owner]').length, 2);
  assert.equal(editor.els.apply.disabled, false);
});

test('switching to a rule modifier keeps incompatible terrain and blocks apply with a specific error', async (t) => {
  const h = createEditorHarness({ scenario: twoSeatScenario({ lookouts: [10] }) });
  t.after(() => h.dispose());
  const { editor, window } = h;
  setSelect(window, editor.els.mode, 'leapfrog');
  assert.deepEqual(editor.model.getDraft().map.lookouts, [10], 'mode switch must not delete terrain');
  assert.match(editor.els.errors.textContent, /特殊地形/);
  assert.match(editor.els.errors.textContent, /瞭望塔 1/);
  assert.equal(editor.els.apply.disabled, true);
  assert.equal(editor.els.tools.querySelector('[data-tool="lookout"]').disabled, true);
  setSelect(window, editor.els.mode, 'standard');
  assert.equal(editor.els.apply.disabled, false);
  assert.equal(editor.els.tools.querySelector('[data-tool="lookout"]').disabled, false);
  assert.deepEqual(editor.model.getDraft().map.lookouts, [10]);
});

test('repeated apply is rejected while the host promise is pending and a late result after dispose is ignored', async (t) => {
  let resolveApply;
  let calls = 0;
  let closeCount = 0;
  let closed = null;
  const h = createEditorHarness({
    scenario: twoSeatScenario(),
    onApply: () => { calls++; return new Promise((resolve) => { resolveApply = resolve; }); },
    onClose: (info) => { closeCount++; closed = info; },
  });
  t.after(() => h.dispose());
  const { editor, window, container } = h;
  const pending = editor.apply();
  await flush();
  assert.equal(editor.isApplying(), true);
  assert.equal(editor.els.apply.disabled, true);
  assert.equal(await editor.apply(), false);
  assert.equal(calls, 1, 'a second click cannot start another host call');
  resolveApply();
  assert.equal(await pending, true);
  assert.equal(closeCount, 1);
  assert.equal(closed?.applied, true);
  assert.equal(container.querySelector('.editor'), null);

  let resolveLate;
  const late = createEditorHarness({
    scenario: twoSeatScenario({ id: 'late-map' }),
    onApply: () => new Promise((resolve) => { resolveLate = resolve; }),
    onClose: () => { closeCount++; },
  });
  const lateEditor = late.editor;
  const latePromise = lateEditor.apply();
  await flush();
  const messageBefore = lateEditor.els.message.textContent;
  lateEditor.dispose();
  assert.equal(late.container.querySelector('.editor'), null);
  const selectionBefore = lateEditor.selectedIndex;
  keydown(late.window, lateEditor.root, 'ArrowRight');
  assert.equal(lateEditor.selectedIndex, selectionBefore, 'disposed editor ignores keyboard');
  resolveLate();
  assert.equal(await latePromise, false);
  assert.equal(lateEditor.els.message.textContent, messageBefore, 'late host result does not update the removed panel');
  assert.equal(closeCount, 1, 'late host result calls no onClose');
  late.dispose();
});

test('host rejection stays in the panel, then a successful apply marks the draft applied when closeOnApply is false', async (t) => {
  let fail = true;
  let calls = 0;
  const h = createEditorHarness({
    scenario: twoSeatScenario(),
    closeOnApply: false,
    onApply: async () => { calls++; if (fail) throw new Error('房主权限不足'); },
  });
  t.after(() => h.dispose());
  const { editor } = h;
  assert.equal(await editor.apply(), false);
  assert.equal(calls, 1);
  assert.match(editor.els.message.textContent, /应用失败：房主权限不足/);
  assert.equal(editor.els.message.classList.contains('error'), true);
  assert.equal(editor.els.apply.disabled, false, 'a rejected apply can be retried');
  assert.match(editor.els.state.textContent, /未应用/);
  fail = false;
  assert.equal(await editor.apply(), true);
  assert.equal(calls, 2);
  assert.match(editor.els.state.textContent, /已应用/);
  assert.match(editor.els.message.textContent, /已应用/);
  assert.equal(editor.isDirty(), false);
  assert.equal(editor.els.apply.disabled, false);
});

test('keyboard moves and edits only while focus is inside the editor and does not reach game shortcuts', async (t) => {
  const h = createEditorHarness({ scenario: twoSeatScenario() });
  t.after(() => h.dispose());
  const { editor, window } = h;
  mockBoardRect(editor);
  let gameKeys = 0;
  const spy = () => { gameKeys++; };
  window.addEventListener('keydown', spy);
  t.after(() => window.removeEventListener('keydown', spy));
  editor.focus();
  keydown(window, editor.cells[0], 'ArrowRight');
  assert.equal(editor.selectedIndex, 1);
  assert.equal(gameKeys, 0, 'editor-handled keys do not reach the game window listener');
  keydown(window, window.document.body, 'ArrowRight');
  assert.equal(gameKeys, 1, 'keys outside the editor still reach the window');
  assert.equal(editor.selectedIndex, 1);

  click(window, editor.els.tools.querySelector('[data-tool="mountain"]'));
  keydown(window, editor.cells[1], ' ');
  assert.deepEqual(editor.model.getDraft().map.mountains, [1]);
  keydown(window, editor.cells[1], 'Delete');
  assert.deepEqual(editor.model.getDraft().map.mountains, []);
  keydown(window, editor.cells[1], 'z', { ctrlKey: true });
  assert.deepEqual(editor.model.getDraft().map.mountains, [1]);
  keydown(window, editor.cells[1], 'z', { ctrlKey: true, shiftKey: true });
  assert.deepEqual(editor.model.getDraft().map.mountains, []);
});

test('a JSON file import replaces the draft and keeps the panel in the unapplied state', async (t) => {
  const h = createEditorHarness({ scenario: twoSeatScenario() });
  t.after(() => h.dispose());
  const { editor, window } = h;
  const fileMap = {
    version: 1, id: 'file-map', title: '文件地图',
    map: { width: 4, height: 4, generals: [0, 15], mountains: [5], cities: [], mode: 'standard' },
  };
  const file = new window.File([JSON.stringify(fileMap)], 'file-map.json', { type: 'application/json' });
  Object.defineProperty(editor.els.importFile, 'files', { value: [file], configurable: true });
  editor.els.importFile.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => editor.model.id === 'file-map', 'file import');
  assert.equal(editor.model.width, 4);
  assert.deepEqual(editor.model.getDraft().map.mountains, [5]);
  assert.match(editor.els.state.textContent, /未应用/);
  assert.equal(editor.els.board.querySelectorAll('.editor-cell').length, 16);
});

test('the player legend shows every seat, including more than sixteen distinct colors', async (t) => {
  const scenario = scenarioForPlayers(20, { width: 12, height: 12, id: 'many-seats', title: '20 人地图' });
  const h = createEditorHarness({ scenario });
  t.after(() => h.dispose());
  const { editor } = h;
  assert.equal(editor.model.matchKind, 'ffa');
  assert.match(editor.els.format.textContent, /FFA/);
  const items = [...editor.els.legend.querySelectorAll('[data-owner]')];
  assert.equal(items.length, 20);
  const colors = items.map((item) => item.querySelector('i').style.backgroundColor);
  assert.equal(new Set(colors).size, 20);
  assert.equal(editor.els.apply.disabled, false);
});

test('closing without applying reports applied false, keeps the draft readable and removes the panel', (t) => {
  let closed = null;
  const h = createEditorHarness({
    scenario: twoSeatScenario(),
    onClose: (info) => { closed = info; },
  });
  t.after(() => h.dispose());
  const { editor, window, container } = h;
  editor.model.setTerrain(1, 'mountain');
  click(window, editor.els.close);
  assert.equal(closed?.applied, false);
  assert.equal(closed?.model.getDraft().map.mountains[0], 1);
  assert.equal(container.querySelector('.editor'), null);
  assert.equal(editor.isDirty(), true);
});

test('export refuses an invalid draft with the specific errors shown in the panel', async (t) => {
  const h = createEditorHarness({ players: 2, width: 8, height: 8 });
  t.after(() => h.dispose());
  const { editor, window } = h;
  click(window, editor.els.exportButton);
  assert.equal(editor.els.export.value, '');
  assert.match(editor.els.message.textContent, /导出失败/);
  assert.match(editor.els.errors.textContent, /王城未放置/);
});
