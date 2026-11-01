import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './support/harness.mjs';

test('the human page exposes lobby, board, move, queue, result and replay controls', async (t) => {
  const harness = await launch();
  t.after(() => harness.stop());
  const page = await fetch(`${harness.address.url}games/ui-room`).then((response) => response.text());
  for (const id of [
    'join-panel', 'name-input', 'join-button', 'lobby-panel', 'players-select', 'seed-input', 'tick-input', 'width-input', 'height-input', 'map-size-auto',
    'ready-button', 'leave-lobby', 'game-panel', 'board', 'arrows', 'half-button', 'path-button',
    'submit-path', 'clear-queue', 'leave-game', 'result-panel', 'replay-panel', 'replay-board',
  ]) {
    assert.match(page, new RegExp(`id="${id}"`), `missing ${id}`);
  }
  assert.equal(/<script(?![^>]*src=)[^>]*>/.test(page), false, 'page must not use inline scripts');
  const app = await fetch(`${harness.address.url}public/app.js`).then((response) => response.text());
  for (const token of [
    'new WebSocket', 'set_username', 'join_private', 'set_force_start', 'attack', 'clear_moves',
    'arrowup', 'arrowdown', 'arrowleft', 'arrowright', "case 'game_won'", "case 'game_lost'",
    "case 'game_aborted'", "case 'queue_update'", "case 'room_reset'", 'pending', 'selected', 'half', 'pathMode',
    '/api/replays/', 'reset', 'lobbyIndex', 'numForce',
  ]) {
    assert.equal(app.includes(token), true, `app.js is missing ${token}`);
  }
  const css = await fetch(`${harness.address.url}public/styles.css`).then((response) => response.text());
  assert.match(css, /\.tile\.selected\s*\{[^}]*outline:\s*3px solid #fff/s);
  const landing = await fetch(harness.address.url).then((response) => response.text());
  assert.match(landing, /id="room-input"/);
});
