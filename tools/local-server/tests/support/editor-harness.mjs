/** Shared jsdom harness for the standalone map editor UI tests. */

import { JSDOM } from 'jsdom';
import { mountEditor } from '../../public/editor.mjs';

export const CELL = 32;

export function createEditorHarness(options = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="editor-host"></div></body></html>', {
    url: 'http://127.0.0.1/games/editor-test',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const document = window.document;
  const downloads = [];
  window.URL.createObjectURL = () => 'blob:editor-test';
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function click() {
    downloads.push({ href: this.href, download: this.download });
  };
  const container = document.getElementById('editor-host');
  const editor = mountEditor(container, options);
  return {
    dom, window, document, container, editor, downloads,
    dispose() {
      editor.dispose();
      window.close();
    },
  };
}

export function boardRect(editor) {
  const width = editor.model.width * CELL;
  const height = editor.model.height * CELL;
  return { left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON() {} };
}

export function mockBoardRect(editor) {
  editor.els.board.getBoundingClientRect = () => boardRect(editor);
}

export function pointFor(index, editor) {
  const x = index % editor.model.width;
  const y = Math.floor(index / editor.model.width);
  return { clientX: x * CELL + CELL / 2, clientY: y * CELL + CELL / 2 };
}

export function cell(editor, index) {
  return editor.els.board.querySelector(`.editor-cell[data-index="${index}"]`);
}

export function click(window, element) {
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}

export function pointer(window, editor, type, index, { pointerId = 1, button = 0 } = {}) {
  const target = type === 'pointerdown' ? cell(editor, index) : editor.els.board;
  if (!target) throw new Error(`missing cell ${index}`);
  const { clientX, clientY } = pointFor(index, editor);
  const event = new window.MouseEvent(type, {
    bubbles: true, cancelable: true, clientX, clientY, button, buttons: type === 'pointerup' ? 0 : 1,
  });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  target.dispatchEvent(event);
  return event;
}

export function drag(window, editor, from, to, options = {}) {
  pointer(window, editor, 'pointerdown', from, options);
  pointer(window, editor, 'pointermove', to, options);
  pointer(window, editor, 'pointerup', to, options);
}

export function keydown(window, target, key, options = {}) {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event;
}

export function setInput(window, element, value, type = 'change') {
  element.value = value;
  element.dispatchEvent(new window.Event(type, { bubbles: true }));
}

export function setSelect(window, element, value) {
  element.value = value;
  element.dispatchEvent(new window.Event('change', { bubbles: true }));
}

export function waitFor(predicate, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      let value;
      try { value = predicate(); } catch (error) { reject(error); return; }
      if (value) { resolve(value); return; }
      if (Date.now() > deadline) { reject(new Error(`timed out waiting for ${label}`)); return; }
      setTimeout(poll, 5);
    };
    poll();
  });
}

export function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function scenarioForPlayers(players, { width = 10, height = 8, id = 'editor-many', title = '多人地图' } = {}) {
  const generals = Array.from({ length: players }, (_, index) => index * 3);
  if (generals.at(-1) >= width * height) throw new Error('map too small for fixture');
  return { version: 1, id, title, map: { width, height, generals, mountains: [], cities: [], mode: 'standard' } };
}
