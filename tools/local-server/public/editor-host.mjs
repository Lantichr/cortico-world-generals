/**
 * Lobby bridge for the standalone map editor.
 *
 * This module is loaded as a normal same-origin ESM script by the room page.
 * It imports `mountEditor` and owns the only server calls:
 *   POST /api/rooms/<room>/scenario/export  (read the current initial map)
 *   POST /api/rooms/<room>/scenario         (apply after editor validation)
 *
 * `app.js` has no static import here. It only emits DOM events and listens for
 * results:
 *   generals:editor-request   { room, privateId }
 *   generals:editor-permission { allowed }
 *   generals:editor-invalidate { reason }
 * and listens for:
 *   generals:editor-applied   { room, roomName, scenario }  (publicRoom)
 *   generals:editor-closed    { reason }
 *   generals:editor-error     { message, kind }
 *   generals:editor-notice    { message }
 *
 * `mountEditorHost(document, { fetch, AbortController })` mounts this module
 * against an explicit Document; the bottom of the module auto-mounts in a
 * normal browser.
 *
 * The server remains the authority: a non-owner export/apply is rejected by the
 * existing scenario endpoints, and no new full-map endpoint is added.
 */

import { mountEditor } from './editor.mjs';

export const EDITOR_EVENTS = Object.freeze({
  request: 'generals:editor-request',
  permission: 'generals:editor-permission',
  invalidate: 'generals:editor-invalidate',
  applied: 'generals:editor-applied',
  closed: 'generals:editor-closed',
  error: 'generals:editor-error',
  notice: 'generals:editor-notice',
});

const HOSTS = new WeakMap();
const REQUEST_TIMEOUT_MS = 15_000;

function pageRoom(win) {
  const match = /^\/(?:games|viewer)\/([^/]+)$/.exec(win?.location?.pathname ?? '');
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}

function errorText(error) {
  return error?.message ? String(error.message) : String(error ?? '未知错误');
}

function ensurePanel(doc) {
  let panel = doc.getElementById('map-editor-panel');
  if (panel) return panel;
  panel = doc.createElement('section');
  panel.id = 'map-editor-panel';
  panel.className = 'editor-panel hidden';
  panel.setAttribute('aria-live', 'polite');
  (doc.querySelector('main') ?? doc.body).append(panel);
  return panel;
}

export function mountEditorHost(doc = globalThis.document, options = {}) {
  if (!doc || typeof doc.addEventListener !== 'function' || typeof doc.dispatchEvent !== 'function')
    throw new Error('mountEditorHost 需要一个 Document');
  const previous = HOSTS.get(doc);
  if (previous) previous.dispose();

  const win = doc.defaultView ?? options.window ?? null;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : win?.fetch?.bind(win) ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetchImpl !== 'function') throw new Error('mountEditorHost 需要 fetch');
  const AbortCtor = options.AbortController ?? globalThis.AbortController;
  const eventCtor = win?.CustomEvent ?? globalThis.CustomEvent;
  const panel = ensurePanel(doc);
  let session = null;
  let sequence = 0;
  let disposed = false;
  const listeners = [];

  const emit = (name, detail = {}) => {
    if (disposed || typeof eventCtor !== 'function') return;
    try { doc.dispatchEvent(new eventCtor(name, { detail })); } catch { /* host UI must survive */ }
  };
  const button = () => doc.getElementById('open-editor');
  const setOpenState = (open) => {
    const element = button();
    if (!element) return;
    element.dataset.editorOpen = open ? 'true' : 'false';
    element.disabled = open || element.dataset.canEdit !== 'true';
  };
  const showLoading = () => {
    panel.replaceChildren();
    const loading = doc.createElement('div');
    loading.className = 'editor-loading';
    loading.textContent = '正在读取当前初始地图…';
    panel.append(loading);
    panel.classList.remove('hidden');
  };
  const hidePanel = () => {
    panel.classList.add('hidden');
    panel.replaceChildren();
  };
  const abortAll = (target) => {
    for (const controller of target.controllers) {
      try { controller.abort(); } catch { /* already aborted */ }
    }
    target.controllers.clear();
  };
  const clearSession = (target, { hide = true } = {}) => {
    if (session === target) session = null;
    abortAll(target);
    setOpenState(false);
    if (hide) hidePanel();
  };
  const invalidate = (reason) => {
    const target = session;
    if (target) {
      session = null;
      sequence++;
      abortAll(target);
      try { target.editor?.dispose(); } catch { /* editor already gone */ }
    }
    setOpenState(false);
    hidePanel();
    if (target && reason !== 'dispose') {
      if (reason === 'permission') emit(EDITOR_EVENTS.error, { message: '当前状态不能编辑地图。', kind: 'error' });
      else emit(EDITOR_EVENTS.closed, { reason });
    }
  };
  const postJson = async (path, body, target, label) => {
    const controller = AbortCtor ? new AbortCtor() : null;
    if (controller) target.controllers.add(controller);
    const timer = (win?.setTimeout ?? setTimeout)(() => { try { controller?.abort(); } catch { /* ignore */ } }, REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(controller ? { signal: controller.signal } : {}),
      });
      let data = {};
      try { data = await response.json(); } catch { /* non-JSON error body */ }
      if (!response.ok) {
        const error = new Error(data.error || `${label}失败（${response.status}）`);
        error.status = response.status;
        throw error;
      }
      return data;
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error(`${label}超时或已取消；请刷新大厅确认房间状态`);
      throw error;
    } finally {
      (win?.clearTimeout ?? clearTimeout)(timer);
      if (controller) target.controllers.delete(controller);
    }
  };

  const closeSession = (target, applied) => {
    if (session !== target) { hidePanel(); return; }
    clearSession(target);
    if (!applied) emit(EDITOR_EVENTS.closed, { reason: 'cancel' });
  };

  const applyScenario = async (target, scenario) => {
    if (disposed || session !== target || !target.editor) throw new Error('编辑器已失效，请重新打开。');
    const element = button();
    if (!element || element.dataset.canEdit !== 'true')
      throw new Error('当前状态不能应用地图。');
    let data;
    try {
      data = await postJson(
        `/api/rooms/${encodeURIComponent(target.room)}/scenario`,
        {
          privateId: target.privateId,
          scenario,
          ...(target.token ? { expectedToken: target.token } : {}),
        },
        target,
        '应用地图',
      );
    } catch (error) {
      if (error?.status === 409) {
        const conflict = new Error('房间地图已被其他修改更新；当前草稿未应用。请关闭编辑器并重新打开以读取最新地图。');
        conflict.status = 409;
        conflict.code = 'edit-token-conflict';
        throw conflict;
      }
      throw error;
    }
    if (disposed || session !== target || !target.editor) return;
    if (!data.room || typeof data.room !== 'object') return;
    emit(EDITOR_EVENTS.applied, { room: data.room, roomName: target.room, scenario });
  };

  const open = async (event) => {
    if (disposed) return;
    const detail = event?.detail && typeof event.detail === 'object' ? event.detail : {};
    const room = typeof detail.room === 'string' ? detail.room : '';
    const privateId = typeof detail.privateId === 'string' ? detail.privateId : '';
    const element = button();
    const allowed = !win?.location?.pathname?.startsWith('/viewer/')
      && room && room === pageRoom(win) && privateId
      && element?.dataset.canEdit === 'true';
    if (!allowed) {
      emit(EDITOR_EVENTS.error, { message: '只有房主可以在大厅编辑地图。', kind: 'error' });
      return;
    }
    if (session) return;
    const id = ++sequence;
    const target = { id, room, privateId, token: null, editor: null, controllers: new Set() };
    session = target;
    setOpenState(true);
    showLoading();
    emit(EDITOR_EVENTS.notice, { message: '正在读取当前初始地图…' });
    try {
      const data = await postJson(
        `/api/rooms/${encodeURIComponent(room)}/scenario/export`,
        { privateId },
        target,
        '读取当前地图',
      );
      if (disposed || session !== target || id !== sequence) return;
      if (!data.scenario || typeof data.scenario !== 'object')
        throw new Error('服务器没有返回完整初始场景');
      target.token = typeof data.token === 'string' ? data.token : null;
      if (button()?.dataset.canEdit !== 'true')
        throw new Error('当前状态不能编辑地图。');
      panel.replaceChildren();
      const editor = mountEditor(panel, {
        scenario: data.scenario,
        players: data.scenario.map?.generals?.length,
        onApply: (scenario) => applyScenario(target, scenario),
        onClose: ({ applied }) => closeSession(target, applied),
      });
      if (disposed || session !== target || id !== sequence) {
        editor.dispose();
        return;
      }
      target.editor = editor;
      emit(EDITOR_EVENTS.notice, { message: '地图编辑器已打开；应用前不会修改房间。' });
    } catch (error) {
      if (disposed || session !== target || id !== sequence) return;
      clearSession(target);
      emit(EDITOR_EVENTS.error, { message: `打开地图编辑器失败：${errorText(error)}`, kind: 'error' });
    }
  };

  const onRequest = (event) => { void open(event); };
  const onPermission = (event) => {
    if (event?.detail?.allowed === false) invalidate('permission');
  };
  const onInvalidate = (event) => invalidate(event?.detail?.reason ?? 'state');
  const onPageHide = () => invalidate('pagehide');

  doc.addEventListener(EDITOR_EVENTS.request, onRequest);
  doc.addEventListener(EDITOR_EVENTS.permission, onPermission);
  doc.addEventListener(EDITOR_EVENTS.invalidate, onInvalidate);
  win?.addEventListener?.('pagehide', onPageHide);
  listeners.push(() => doc.removeEventListener(EDITOR_EVENTS.request, onRequest));
  listeners.push(() => doc.removeEventListener(EDITOR_EVENTS.permission, onPermission));
  listeners.push(() => doc.removeEventListener(EDITOR_EVENTS.invalidate, onInvalidate));
  listeners.push(() => win?.removeEventListener?.('pagehide', onPageHide));

  setOpenState(false);
  const controller = {
    get editor() { return session?.editor ?? null; },
    get panel() { return panel; },
    get room() { return session?.room ?? null; },
    invalidate(reason = 'host') { invalidate(reason); },
    dispose() {
      if (disposed) return;
      invalidate('dispose');
      disposed = true;
      for (const remove of listeners.splice(0)) remove();
      if (HOSTS.get(doc) === controller) HOSTS.delete(doc);
    },
  };
  HOSTS.set(doc, controller);
  return controller;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.defaultView === window) {
  mountEditorHost(document, { fetch: window.fetch?.bind(window), window });
}
