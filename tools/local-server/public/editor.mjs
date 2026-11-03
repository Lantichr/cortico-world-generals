/**
 * Standalone map editor panel.
 *
 * `mountEditor(container, options)` builds a dark panel that edits an
 * `EditorModel` draft and never reaches the room or a live game. The host owns
 * the room permission check: `onApply(scenario)` is called only after local
 * validation passes and must reject (or throw) when the server rejects it.
 *
 * Mount contract:
 *   const editor = mountEditor(element, {
 *     scenario,        // optional version-1 scenario (use scenario/export for
 *                      // the room's current layout; the lobby descriptor has no map)
 *     players, width, height, mode, id, title, // new-draft defaults
 *     onApply: async (scenario) => { ... POST /api/rooms/<room>/scenario ... },
 *     onClose: ({ applied, scenario, model }) => { editor.dispose(); panel.hidden = true; },
 *     closeOnApply: true, // false keeps the panel open and shows 已应用
 *     injectStyles: true, // false when the host already links editor.css
 *   });
 *
 * `onApply` resolves on success (the editor then marks the draft applied and,
 * by default, closes) and rejects with an Error on host/server failure (the
 * message stays in the panel). Applying disables edits, the close button and
 * repeat applies. The close button calls `onClose({ applied: false })` and
 * leaves the draft readable. `dispose()` removes listeners silently; a late
 * host response after dispose updates nothing and calls no callback. Every seat
 * is its own team; no team editing is offered.
 */

import {
  EditorChangeError, MAX_CITY_ARMIES, MAX_INITIAL_ARMIES, MAX_MAP_SIZE, MAX_PLAYERS,
  MAX_SCENARIO_BYTES, MIN_EDIT_SIZE, MIN_MAP_SIZE,
  MODE_LABELS, RULE_MODES, TERRAIN_TOOLS, createEditorModel,
  describeRemoval, ownerColor, playerLabel,
} from './editor-model.mjs';

const ACTIVE = new WeakMap();
const GLYPHS = { general: '♛', city: '城', mountain: '山', lookout: '塔', observatory: '台' };
const GROUND_GLYPHS = { swamp: '沼', desert: '沙' };
const TOOLS = [{ id: 'select', label: '选择' }, ...TERRAIN_TOOLS];

function ensureStyles(doc) {
  if (!doc?.head || doc.querySelector('link[data-editor-style]')) return;
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.dataset.editorStyle = '';
  try {
    link.href = new URL('./editor.css', import.meta.url).href;
  } catch {
    link.href = './editor.css';
  }
  doc.head.append(link);
}

export function mountEditor(container, options = {}) {
  if (!container || typeof container.appendChild !== 'function')
    throw new Error('mountEditor 需要一个 DOM 容器');
  if (options.onApply != null && typeof options.onApply !== 'function')
    throw new Error('onApply 必须是函数');
  if (options.onClose != null && typeof options.onClose !== 'function')
    throw new Error('onClose 必须是函数');
  const previous = ACTIVE.get(container);
  if (previous) previous.dispose();
  const editor = new EditorView(container, options);
  ACTIVE.set(container, editor);
  return editor;
}

class EditorView {
  #listeners = [];
  #boardSignature = '';
  #legendSignature = '';
  #playerSignature = '';
  #seatSignature = '';
  #ownerSignature = '';
  #painting = null;
  #suppressClick = false;

  constructor(container, options) {
    this.container = container;
    this.doc = container.ownerDocument;
    this.win = this.doc.defaultView;
    this.onApply = typeof options.onApply === 'function' ? options.onApply : null;
    this.onClose = typeof options.onClose === 'function' ? options.onClose : null;
    this.closeOnApply = options.closeOnApply !== false;
    this.label = typeof options.label === 'string' && options.label.trim() ? options.label.trim() : '地图编辑器';
    this.applying = false;
    this.disposed = false;
    this.applyEpoch = 0;
    this.confirm = null;
    this.message = '';
    this.messageKind = '';
    this.applyError = '';
    this.validation = null;
    this.tool = 'select';
    this.seat = 0;
    this.minSize = options.scenario ? MIN_MAP_SIZE : MIN_EDIT_SIZE;

    this.model = createEditorModel({
      scenario: options.scenario ?? null,
      players: options.players ?? 2,
      width: options.width ?? 15,
      height: options.height ?? 15,
      mode: options.mode ?? 'standard',
      id: options.id ?? 'custom-map',
      title: options.title ?? '自定义地图',
    });
    this.selectedIndex = this.#clampSelection(this.#firstGeneral());

    if (options.injectStyles !== false) ensureStyles(this.doc);
    this.#build();    this.#bind();
    this.#renderAll();
  }

  // Public contract --------------------------------------------------------

  getDraft() { return this.model.getDraft(); }
  get draft() { return this.model.getDraft(); }
  getScenario() { return this.model.toScenario(); }
  exportJson() { return this.model.exportJSON(); }
  isDirty() { return this.model.dirty; }
  isApplying() { return this.applying; }
  get element() { return this.root; }

  importJSON(text) {
    if (this.disposed) return false;
    if (this.applying) {
      this.#setMessage('正在应用，暂不能导入。', 'error');
      this.#renderMessages();
      return false;
    }
    try {
      let value;
      try {
        value = JSON.parse(text);
      } catch (error) {
        throw new Error(`JSON 解析失败：${error.message}`);
      }
      this.model.replaceScenario(value);
      this.minSize = MIN_MAP_SIZE;
      this.selectedIndex = this.#clampSelection(this.#firstGeneral());
      this.tool = 'select';
      this.confirm = null;
      this.applyError = '';
      this.els.export.value = '';
      this.#boardSignature = '';
      this.#setMessage('已导入草稿；尚未应用。', 'ok');
      this.#syncSettings({ force: true });
      this.#renderAll();
      return true;
    } catch (error) {
      this.els.export.value = '';
      this.#setMessage(`导入失败：${error?.message ?? error}`, 'error');
      this.#renderMessages();
      return false;
    }
  }

  async apply() {
    if (this.disposed || this.applying) return false;
    const validation = this.model.validate();
    this.validation = validation;
    if (!validation.ok) {
      this.#setMessage(`有 ${validation.errors.length} 个错误，修正后才能应用。`, 'error');
      this.#renderAll();
      return false;
    }
    let scenario;
    try {
      scenario = this.model.toScenario();
    } catch (error) {
      this.#setMessage(String(error?.message ?? error), 'error');
      this.#renderAll();
      return false;
    }
    const epoch = ++this.applyEpoch;
    this.applying = true;
    this.applyError = '';
    this.confirm = null;
    this.#setMessage('');
    this.#renderAll();
    try {
      if (this.onApply) await this.onApply(scenario);
      if (this.disposed || epoch !== this.applyEpoch) return false;
      this.model.markApplied();
      if (this.closeOnApply) {
        this.applying = false;
        this.close({ applied: true, scenario });
        return true;
      }
      this.applying = false;
      this.#setMessage('已应用；宿主已接收当前草稿。', 'ok');
      this.#renderAll();
      return true;
    } catch (error) {
      if (this.disposed || epoch !== this.applyEpoch) return false;
      this.applying = false;
      this.applyError = `应用失败：${error?.message ?? error}`;
      this.#setMessage(this.applyError, 'error');
      this.#renderAll();
      return false;
    }
  }

  close({ applied = false, scenario = null } = {}) {
    if (this.disposed) return;
    const onClose = this.onClose;
    const model = this.model;
    this.dispose();
    if (onClose) {
      try {
        onClose({ applied, scenario, model });
      } catch (error) {
        this.win?.console?.error?.(error);
      }
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.applying = false;
    this.applyEpoch++;
    for (const [target, type, handler, options] of this.#listeners)
      target.removeEventListener(type, handler, options);
    this.#listeners = [];
    this.#painting = null;
    this.cells = [];
    this.root?.remove();
    if (ACTIVE.get(this.container) === this) ACTIVE.delete(this.container);
  }

  focus() {
    const cell = this.cells?.[this.selectedIndex];
    (cell ?? this.root)?.focus?.({ preventScroll: true });
  }

  // Construction -----------------------------------------------------------

  #build() {
    const root = this.doc.createElement('div');
    root.className = 'editor';
    root.dataset.editorRoot = '';
    root.tabIndex = -1;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', this.label);
    root.innerHTML = `
      <div class="editor-head">
        <div class="editor-heading"><h2>${escapeHtml(this.label)}</h2><span class="editor-state"></span><span class="editor-format"></span></div>
        <button type="button" class="editor-close">关闭</button>
      </div>
      <div class="editor-settings">
        <label>宽 <input class="editor-width" type="number" step="1"></label>
        <label>高 <input class="editor-height" type="number" step="1"></label>
        <button type="button" class="editor-resize">调整尺寸</button>
        <label>人数 <select class="editor-players"></select></label>
        <label>规则 <select class="editor-mode"></select></label>
        <label class="editor-name-field">名称 <input class="editor-title" type="text" maxlength="120"></label>
        <label>ID <input class="editor-id" type="text" maxlength="64"></label>
      </div>
      <div class="editor-toolbar">
        <div class="editor-tools" role="toolbar" aria-label="地形工具"></div>
        <label class="editor-seat-field">王城座位 <select class="editor-seat"></select></label>
        <div class="editor-history"><button type="button" class="editor-undo">撤销</button><button type="button" class="editor-redo">重做</button></div>
      </div>
      <div class="editor-main">
        <div class="editor-board-viewport"><div class="editor-board" role="grid" aria-label="地图格子"></div></div>
        <aside class="editor-side">
          <section class="editor-inspector">
            <h3>格子</h3>
            <p class="editor-selection"></p>
            <label>归属 <select class="editor-owner"></select></label>
            <label>初始兵力 <input class="editor-initial-army" type="number" step="1" min="0" max="1000000"></label>
            <label class="editor-city-field">城市守军 <input class="editor-city-army" type="number" step="1" min="0" max="10000"></label>
          </section>
          <section class="editor-legend-wrap"><h3>图例</h3><div class="editor-legend"></div></section>
          <details class="editor-io">
            <summary>导入 / 导出 JSON</summary>
            <div class="editor-io-actions"><button type="button" class="editor-import-file-button">导入文件</button><input class="editor-import-file" type="file" accept=".json,application/json" hidden></div>
            <label>粘贴 JSON <textarea class="editor-import-text" rows="4" spellcheck="false"></textarea></label>
            <button type="button" class="editor-import-text-button">导入文本</button>
            <label>导出 JSON <textarea class="editor-export" rows="6" readonly spellcheck="false"></textarea></label>
            <button type="button" class="editor-export-button">导出 JSON</button>
          </details>
        </aside>
      </div>
      <div class="editor-confirm hidden">
        <p class="editor-confirm-text"></p>
        <ul class="editor-confirm-list"></ul>
        <div class="editor-confirm-actions"><button type="button" class="editor-confirm-ok">确认移除并继续</button><button type="button" class="editor-confirm-cancel">取消</button></div>
      </div>
      <p class="editor-message" aria-live="polite"></p>
      <ul class="editor-errors" aria-live="polite"></ul>
      <ul class="editor-warnings"></ul>
      <div class="editor-foot">
        <span class="editor-status"></span>
        <div><button type="button" class="editor-apply primary">应用地图</button></div>
      </div>`;
    this.root = root;
    this.container.append(root);
    const $ = (selector) => root.querySelector(selector);
    this.els = {
      state: $('.editor-state'), format: $('.editor-format'), close: $('.editor-close'), width: $('.editor-width'), height: $('.editor-height'),
      resize: $('.editor-resize'), players: $('.editor-players'), mode: $('.editor-mode'),
      title: $('.editor-title'), id: $('.editor-id'), tools: $('.editor-tools'), seat: $('.editor-seat'),
      undo: $('.editor-undo'), redo: $('.editor-redo'), boardViewport: $('.editor-board-viewport'),
      board: $('.editor-board'), selection: $('.editor-selection'), owner: $('.editor-owner'),
      initialArmy: $('.editor-initial-army'), cityField: $('.editor-city-field'), cityArmy: $('.editor-city-army'),
      legend: $('.editor-legend'), io: $('.editor-io'), importFileButton: $('.editor-import-file-button'),
      importFile: $('.editor-import-file'), importText: $('.editor-import-text'),
      importTextButton: $('.editor-import-text-button'), export: $('.editor-export'), exportButton: $('.editor-export-button'),
      confirm: $('.editor-confirm'), confirmText: $('.editor-confirm-text'), confirmList: $('.editor-confirm-list'),
      confirmOk: $('.editor-confirm-ok'), confirmCancel: $('.editor-confirm-cancel'),
      message: $('.editor-message'), errors: $('.editor-errors'), warnings: $('.editor-warnings'),
      status: $('.editor-status'), apply: $('.editor-apply'),
    };
    for (const mode of RULE_MODES) {
      const option = this.doc.createElement('option');
      option.value = mode;
      option.textContent = MODE_LABELS[mode] ?? mode;
      this.els.mode.append(option);
    }
    for (const tool of TOOLS) {
      const button = this.doc.createElement('button');
      button.type = 'button';
      button.className = 'editor-tool';
      button.dataset.tool = tool.id;
      button.textContent = tool.label;
      this.els.tools.append(button);
    }
  }

  #bind() {
    const on = (target, type, handler, options) => {
      target.addEventListener(type, handler, options);
      this.#listeners.push([target, type, handler, options]);
    };
    on(this.els.close, 'click', () => this.close());
    on(this.els.tools, 'click', (event) => {
      const button = event.target.closest?.('.editor-tool');
      if (button) this.#onToolClick(button.dataset.tool);
    });
    on(this.els.resize, 'click', () => this.#onResize());
    on(this.els.players, 'change', () => this.#onPlayersChange());
    on(this.els.mode, 'change', () => this.#onModeChange());
    on(this.els.title, 'change', () => this.#onTitleChange());
    on(this.els.id, 'change', () => this.#onIdChange());
    on(this.els.seat, 'change', () => { this.seat = Number(this.els.seat.value) || 0; });
    on(this.els.owner, 'change', () => this.#onOwnerChange());
    on(this.els.initialArmy, 'change', () => this.#onInitialArmyChange());
    on(this.els.cityArmy, 'change', () => this.#onCityArmyChange());
    on(this.els.undo, 'click', () => this.#undo());
    on(this.els.redo, 'click', () => this.#redo());
    on(this.els.importFileButton, 'click', () => this.els.importFile.click());
    on(this.els.importFile, 'change', () => { void this.#onFileChange(); });
    on(this.els.importTextButton, 'click', () => {
      if (this.importJSON(this.els.importText.value)) this.els.importText.value = '';
    });
    on(this.els.exportButton, 'click', () => this.#export());
    on(this.els.apply, 'click', () => { void this.apply(); });
    on(this.els.confirmOk, 'click', () => this.#confirmRun());
    on(this.els.confirmCancel, 'click', () => this.#confirmCancel());
    on(this.els.board, 'pointerdown', (event) => this.#onPointerDown(event));
    on(this.els.board, 'click', (event) => this.#onBoardClick(event));
    on(this.els.board, 'contextmenu', (event) => event.preventDefault());
    on(this.els.board, 'lostpointercapture', () => this.#endPaint());
    on(this.doc, 'pointermove', (event) => this.#onPointerMove(event));
    on(this.doc, 'pointerup', (event) => this.#onPointerUp(event));
    on(this.doc, 'pointercancel', () => this.#endPaint());
    on(this.root, 'keydown', (event) => this.#onKeyDown(event));
  }

  // Settings / mode / size -------------------------------------------------

  #onTitleChange() {
    this.#run(() => this.model.setTitle(this.els.title.value), '名称已更新。');
  }

  #onIdChange() {
    this.#run(() => this.model.setId(this.els.id.value), '场景 ID 已更新。');
  }

  #onModeChange() {
    if (this.applying || this.disposed) return;
    const mode = this.els.mode.value;
    this.confirm = null;
    this.applyError = '';
    try {
      this.model.setMode(mode);
      if (mode !== 'standard' && ['lookout', 'observatory', 'swamp', 'desert'].includes(this.tool)) this.tool = 'select';
      const hasTerrain = ['lookouts', 'observatories', 'swamps', 'deserts'].some((key) => this.model.getDraft().map[key].length);
      this.#setMessage(mode !== 'standard' && hasTerrain
        ? '规则已切换。特殊地形仍保留；应用前需切回标准或清除这些地形。'
        : '规则已切换。', mode !== 'standard' && hasTerrain ? 'error' : 'ok');
    } catch (error) {
      this.#setMessage(String(error?.message ?? error), 'error');
    }
    this.#renderAll();
  }

  #onResize() {
    if (this.applying || this.disposed) return;
    const width = Number(this.els.width.value);
    const height = Number(this.els.height.value);
    const minimum = this.minSize;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
      || width < minimum || height < minimum || width > MAX_MAP_SIZE || height > MAX_MAP_SIZE) {
      this.#setMessage(`宽高必须是 ${minimum}-${MAX_MAP_SIZE} 的整数。`, 'error');
      this.#syncSettings({ force: true });
      this.#renderMessages();
      return;
    }
    this.confirm = null;
    this.applyError = '';
    try {
      const result = this.model.resize(width, height);
      this.selectedIndex = this.#clampSelection(this.selectedIndex);
      this.#setMessage(result.removed.length ? `已调整尺寸并移除 ${result.removed.length} 个对象。` : `地图已调整为 ${width}×${height}。`, 'ok');
      this.#syncSettings({ force: true });
      this.#boardSignature = '';
      this.#renderAll();
    } catch (error) {
      if (error instanceof EditorChangeError && error.details?.removals?.length) {
        this.confirm = {
          kind: 'resize',
          label: '调整尺寸',
          message: error.message,
          removals: error.details.removals,
          run: () => {
            const result = this.model.resize(width, height, { force: true });
            this.selectedIndex = this.#clampSelection(this.selectedIndex);
            this.#boardSignature = '';
            this.#syncSettings({ force: true });
            return result.removed.length;
          },
        };
        this.#setMessage(`调整尺寸需要移除 ${error.details.removals.length} 个越界对象，请确认。`, 'error');
      } else {
        this.#setMessage(String(error?.message ?? error), 'error');
      }
      this.#syncSettings({ force: true });
      this.#renderAll();
    }
  }

  #onPlayersChange() {
    if (this.applying || this.disposed) return;
    const players = Number(this.els.players.value);
    if (!Number.isSafeInteger(players) || players < 2 || players > MAX_PLAYERS) {
      this.#setMessage(`人数必须是 2-${MAX_PLAYERS} 的整数。`, 'error');
      this.#syncSettings({ force: true });
      this.#renderMessages();
      return;
    }
    this.confirm = null;
    this.applyError = '';
    try {
      const result = this.model.setPlayers(players);
      this.seat = Math.min(this.seat, players - 1);
      this.selectedIndex = this.#clampSelection(this.selectedIndex);
      this.#setMessage(result.removed.length ? `已调整人数并移除 ${result.removed.length} 个对象。` : `人数已设为 ${players}。`, 'ok');
      this.#syncSettings({ force: true });
      this.#renderAll();
    } catch (error) {
      if (error instanceof EditorChangeError && error.details?.removals?.length) {
        this.confirm = {
          kind: 'players',
          label: '减少人数',
          message: error.message,
          removals: error.details.removals,
          run: () => {
            const result = this.model.setPlayers(players, { force: true });
            this.seat = Math.min(this.seat, players - 1);
            this.selectedIndex = this.#clampSelection(this.selectedIndex);
            this.#syncSettings({ force: true });
            return result.removed.length;
          },
        };
        this.#setMessage(`减少人数需要移除 ${error.details.removals.length} 个对象，请确认。`, 'error');
      } else {
        this.#setMessage(String(error?.message ?? error), 'error');
      }
      this.#syncSettings({ force: true });
      this.#renderAll();
    }
  }

  #confirmRun() {
    if (!this.confirm) return;
    const pending = this.confirm;
    this.confirm = null;
    this.applyError = '';
    try {
      const removed = pending.run();
      this.#setMessage(`${pending.label}已完成，移除 ${removed} 个对象。`, 'ok');
    } catch (error) {
      this.#setMessage(String(error?.message ?? error), 'error');
    }
    this.#renderAll();
  }

  #confirmCancel() {
    this.confirm = null;
    this.#setMessage('已取消调整。');
    this.#syncSettings({ force: true });
    this.#renderAll();
  }

  // Tools / painting -------------------------------------------------------

  #onToolClick(toolId) {
    if (this.applying || this.disposed) return;
    const button = this.root.querySelector(`.editor-tool[data-tool="${toolId}"]`);
    if (button?.disabled) return;
    this.tool = toolId;
    this.#setMessage('');
    this.#renderTools();
    this.#renderMessages();
  }

  #onBoardClick(event) {
    if (this.#suppressClick) { this.#suppressClick = false; return; }
    const cell = event.target.closest?.('.editor-cell');
    if (!cell || !this.els.board.contains(cell)) return;
    this.#select(Number(cell.dataset.index), { render: true });
  }

  #onPointerDown(event) {
    if (this.disposed || this.applying) return;
    if (event.button != null && event.button > 0) return;
    const cell = event.target.closest?.('.editor-cell');
    if (!cell || !this.els.board.contains(cell)) return;
    event.preventDefault?.();
    const index = Number(cell.dataset.index);
    this.#select(index, { render: false });
    cell.focus?.({ preventScroll: true });
    this.#suppressClick = false;
    if (this.tool === 'select') {
      this.#renderBoard();
      this.#renderInspector();
      this.#renderStateOnly();
      return;
    }
    this.model.beginStroke();
    this.confirm = null;
    this.applyError = '';
    this.#painting = { pointerId: typeof event.pointerId === 'number' ? event.pointerId : null, last: index };
    const ok = this.#applyTool(index);
    if (!ok || this.tool === 'general') {
      this.#endPaint();
      this.#renderAll();
      return;
    }
    this.#suppressClick = false;
    if (typeof event.pointerId === 'number' && typeof this.els.board.setPointerCapture === 'function') {
      try { this.els.board.setPointerCapture(event.pointerId); } catch { /* capture is an optimization */ }
    }
    this.#renderAfterPaint();
  }

  #onPointerMove(event) {
    if (!this.#painting || this.disposed || this.applying) return;
    if (this.#painting.pointerId !== null && typeof event.pointerId === 'number'
      && event.pointerId !== this.#painting.pointerId) return;
    const index = this.#indexAtEvent(event);
    if (index === null || index === this.#painting.last) return;
    this.#suppressClick = true;
    this.#painting.last = index;
    this.#select(index, { render: false });
    if (this.tool === 'general') return;
    event.preventDefault?.();
    this.#applyTool(index);
    this.#renderAfterPaint();
  }

  #onPointerUp(event) {
    if (!this.#painting) return;
    if (typeof event.pointerId === 'number' && this.#painting.pointerId !== null
      && event.pointerId !== this.#painting.pointerId) return;
    this.#endPaint();
    this.#renderAll();
    this.win.setTimeout?.(() => { this.#suppressClick = false; }, 0);
  }

  #endPaint() {
    if (!this.#painting) return;
    const pointerId = this.#painting.pointerId;
    this.#painting = null;
    this.model.endStroke();
    if (typeof pointerId === 'number' && typeof this.els.board.releasePointerCapture === 'function') {
      try { this.els.board.releasePointerCapture(pointerId); } catch { /* already released */ }
    }
  }

  #indexAtEvent(event) {
    const direct = event.target?.closest?.('.editor-cell');
    if (direct && this.els.board.contains(direct)) return Number(direct.dataset.index);
    const rect = this.els.board.getBoundingClientRect?.();
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
    const cellWidth = rect.width / this.model.width;
    const cellHeight = rect.height / this.model.height;
    const x = Math.floor((event.clientX - rect.left) / cellWidth);
    const y = Math.floor((event.clientY - rect.top) / cellHeight);
    if (x < 0 || y < 0 || x >= this.model.width || y >= this.model.height) return null;
    return y * this.model.width + x;
  }

  #applyTool(index) {
    if (this.tool === 'select') return true;
    try {
      if (this.tool === 'general') this.model.setTerrain(index, 'general', { seat: this.seat });
      else this.model.setTerrain(index, this.tool);
      this.confirm = null;
      this.applyError = '';
      return true;
    } catch (error) {
      this.#setMessage(String(error?.message ?? error), 'error');
      return false;
    }
  }

  #select(index, { render = true } = {}) {
    if (!Number.isInteger(index)) return;
    const size = this.model.width * this.model.height;
    if (index < 0 || index >= size) return;
    this.selectedIndex = index;
    if (render) {
      this.#renderBoard();
      this.#renderInspector();
      this.#renderStateOnly();
    }
  }

  // Keyboard ---------------------------------------------------------------

  #onKeyDown(event) {
    if (this.disposed) return;
    // The editor is the keyboard focus owner: do not let game shortcuts see
    // these keys while focus is inside the panel.
    event.stopPropagation();
    const target = event.target;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
    if (this.applying) return;
    const key = typeof event.key === 'string' ? event.key : '';
    const lower = key.toLowerCase();
    const mod = event.ctrlKey || event.metaKey;
    if (mod && lower === 'z') {
      event.preventDefault();
      if (event.shiftKey) this.#redo(); else this.#undo();
      return;
    }
    if (mod && lower === 'y') {
      event.preventDefault();
      this.#redo();
      return;
    }
    const directions = {
      arrowup: [0, -1], w: [0, -1], arrowdown: [0, 1], s: [0, 1],
      arrowleft: [-1, 0], a: [-1, 0], arrowright: [1, 0], d: [1, 0],
    };
    const direction = directions[lower];
    if (direction) {
      event.preventDefault();
      this.#moveSelection(direction[0], direction[1]);
      return;
    }
    if (key === ' ' || key === 'Enter') {
      if (tag === 'BUTTON') return;
      event.preventDefault();
      if (!event.repeat && Number.isInteger(this.selectedIndex) && this.tool !== 'select') {
        this.model.beginStroke();
        const ok = this.#applyTool(this.selectedIndex);
        this.model.endStroke();
        if (ok) this.#setMessage('已对选中格应用当前工具。', 'ok');
        this.#renderAll();
      }
      return;
    }
    if (key === 'Delete' || key === 'Backspace') {
      event.preventDefault();
      if (Number.isInteger(this.selectedIndex)) {
        this.#run(() => this.model.setTerrain(this.selectedIndex, 'erase'), '已擦除选中格。');
      }
    }
  }

  #moveSelection(dx, dy) {
    const width = this.model.width;
    const height = this.model.height;
    const current = Number.isInteger(this.selectedIndex) ? this.selectedIndex : 0;
    const x = Math.min(width - 1, Math.max(0, (current % width) + dx));
    const y = Math.min(height - 1, Math.max(0, Math.floor(current / width) + dy));
    this.selectedIndex = y * width + x;
    this.#renderBoard();
    this.#renderInspector();
    this.#renderStateOnly();
    const cell = this.cells[this.selectedIndex];
    cell?.focus?.({ preventScroll: true });
    cell?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  #undo() {
    if (this.applying || this.disposed) return;
    this.confirm = null;
    this.applyError = '';
    if (!this.model.undo()) {
      this.#setMessage('没有可撤销的操作。', 'error');
      this.#renderMessages();
      return;
    }
    this.selectedIndex = this.#clampSelection(this.selectedIndex);
    this.#setMessage('已撤销。', 'ok');
    this.#renderAll();
  }

  #redo() {
    if (this.applying || this.disposed) return;
    this.confirm = null;
    this.applyError = '';
    if (!this.model.redo()) {
      this.#setMessage('没有可重做的操作。', 'error');
      this.#renderMessages();
      return;
    }
    this.selectedIndex = this.#clampSelection(this.selectedIndex);
    this.#setMessage('已重做。', 'ok');
    this.#renderAll();
  }

  // Owner / armies ---------------------------------------------------------

  #onOwnerChange() {
    if (!Number.isInteger(this.selectedIndex)) return;
    const value = this.els.owner.value;
    const owner = value === '' ? null : Number(value);
    this.#run(() => this.model.setOwner(this.selectedIndex, owner), '归属已更新。');
  }

  #onInitialArmyChange() {
    if (!Number.isInteger(this.selectedIndex)) return;
    const raw = this.els.initialArmy.value.trim();
    if (raw === '') { this.#renderInspector(); return; }
    this.#run(() => this.model.setInitialArmies(this.selectedIndex, Number(raw)), '初始兵力已更新。');
  }

  #onCityArmyChange() {
    if (!Number.isInteger(this.selectedIndex)) return;
    const raw = this.els.cityArmy.value.trim();
    if (raw === '') { this.#renderInspector(); return; }
    this.#run(() => this.model.setCityArmies(this.selectedIndex, Number(raw)), '城市守军已更新。');
  }

  // Import / export --------------------------------------------------------

  async #onFileChange() {
    const file = this.els.importFile.files?.[0];
    this.els.importFile.value = '';
    if (!file || this.disposed) return;
    if (file.size > MAX_SCENARIO_BYTES) {
      this.#setMessage('场景文件不能超过 512 KiB。', 'error');
      this.#renderMessages();
      return;
    }
    try {
      const text = await readFile(file, this.win);
      if (this.disposed) return;
      this.importJSON(text);
    } catch (error) {
      if (this.disposed) return;
      this.#setMessage(`读取文件失败：${error?.message ?? error}`, 'error');
      this.#renderMessages();
    }
  }

  #export() {
    if (this.disposed) return;
    try {
      const json = this.model.exportJSON();
      this.els.export.value = json;
      this.els.io.open = true;
      const blob = new this.win.Blob([json], { type: 'application/json' });
      const url = this.win.URL?.createObjectURL?.(blob);
      if (typeof url === 'string') {
        const link = this.doc.createElement('a');
        link.href = url;
        link.download = `${this.model.id}.json`;
        this.doc.body.append(link);
        link.click();
        link.remove();
        this.win.setTimeout?.(() => this.win.URL.revokeObjectURL?.(url), 1000);
      }
      this.#setMessage('已生成可导入的 JSON；服务器仍会按房主权限和 normalizeScenario 再校验。', 'ok');
    } catch (error) {
      this.els.export.value = '';
      this.#setMessage(`导出失败：${error?.message ?? error}`, 'error');
    }
    this.#renderAll();
  }

  // Rendering --------------------------------------------------------------

  #firstGeneral() {
    const index = this.model.getDraft().map.generals.find((value) => Number.isInteger(value));
    return Number.isInteger(index) ? index : 0;
  }

  #clampSelection(index) {
    const size = this.model.width * this.model.height;
    if (!Number.isInteger(index) || index < 0 || index >= size) return 0;
    return index;
  }

  #syncSettings({ force = false } = {}) {
    this.els.width.min = String(this.minSize);
    this.els.height.min = String(this.minSize);
    this.els.width.max = String(MAX_MAP_SIZE);
    this.els.height.max = String(MAX_MAP_SIZE);
    this.els.initialArmy.max = String(MAX_INITIAL_ARMIES);
    this.els.cityArmy.max = String(MAX_CITY_ARMIES);
    this.#setValue(this.els.width, this.model.width, force);
    this.#setValue(this.els.height, this.model.height, force);
    this.#syncPlayerOptions();
    this.#setValue(this.els.players, this.model.players, force);
    this.#setValue(this.els.mode, this.model.mode, force);
    this.#setValue(this.els.title, this.model.title, force);
    this.#setValue(this.els.id, this.model.id, force);
    this.#syncSeatOptions();
    this.seat = Math.min(this.seat, this.model.players - 1);
    this.#setValue(this.els.seat, this.seat, force);
  }

  #syncPlayerOptions() {
    const signature = String(this.model.players);
    if (signature === this.#playerSignature) return;
    this.#playerSignature = signature;
    this.els.players.replaceChildren();
    for (let players = 2; players <= MAX_PLAYERS; players++) {
      const option = this.doc.createElement('option');
      option.value = String(players);
      option.textContent = `${players} 人 · ${players === 2 ? '1v1' : 'FFA'}`;
      this.els.players.append(option);
    }
    this.els.players.value = String(this.model.players);
  }

  #syncSeatOptions() {
    const signature = String(this.model.players);
    if (signature === this.#seatSignature) return;
    this.#seatSignature = signature;
    this.els.seat.replaceChildren();
    for (let seat = 0; seat < this.model.players; seat++) {
      const option = this.doc.createElement('option');
      option.value = String(seat);
      option.textContent = `玩家 ${seat + 1}`;
      this.els.seat.append(option);
    }
  }

  #renderAll() {
    if (this.disposed) return;
    this.validation = this.model.validate();
    this.#syncSettings();
    this.#renderTools();
    this.#renderBoard();
    this.#renderInspector();
    this.#renderLegend();
    this.#renderConfirm();
    this.#renderMessages();
    this.#renderControls();
  }

  #renderTools() {
    const frozen = this.applying;
    this.root.classList.toggle('is-selecting', this.tool === 'select');
    for (const button of this.els.tools.querySelectorAll('.editor-tool')) {
      const tool = button.dataset.tool;
      const special = ['lookout', 'observatory', 'swamp', 'desert'].includes(tool);
      button.classList.toggle('is-active', tool === this.tool);
      button.disabled = frozen || (special && this.model.mode !== 'standard');
      button.setAttribute('aria-pressed', tool === this.tool ? 'true' : 'false');
      if (special && this.model.mode !== 'standard') button.title = '特殊地形仅标准规则可用';
      else button.removeAttribute('title');
    }
  }

  #renderBoard() {
    const width = this.model.width;
    const height = this.model.height;
    const signature = `${width}x${height}`;
    if (signature !== this.#boardSignature || this.cells.length !== width * height) {
      this.#boardSignature = signature;
      this.els.board.replaceChildren();
      this.els.board.style.gridTemplateColumns = `repeat(${width}, var(--editor-cell))`;
      this.els.board.style.gridTemplateRows = `repeat(${height}, var(--editor-cell))`;
      this.els.board.dataset.dimensions = signature;
      const fragment = this.doc.createDocumentFragment();
      this.cells = [];
      for (let index = 0; index < width * height; index++) {
        const cell = this.doc.createElement('div');
        cell.className = 'editor-cell';
        cell.dataset.index = String(index);
        cell.setAttribute('role', 'gridcell');
        const number = this.doc.createElement('span');
        number.className = 'editor-cell-index';
        number.textContent = String(index);
        const mark = this.doc.createElement('span');
        mark.className = 'editor-cell-mark';
        const army = this.doc.createElement('span');
        army.className = 'editor-cell-army';
        const ground = this.doc.createElement('span');
        ground.className = 'editor-cell-ground';
        cell.append(number, mark, army, ground);
        fragment.append(cell);
        this.cells.push(cell);
      }
      this.els.board.append(fragment);
    }
    const selected = this.selectedIndex;
    for (let index = 0; index < this.cells.length; index++) {
      const cell = this.cells[index];
      const info = this.model.getCell(index);
      const owner = info.owner;
      cell.className = `editor-cell editor-cell--${info.surface}${info.ground ? ` editor-cell--ground-${info.ground}` : ''}${index === selected ? ' is-selected' : ''}`;
      cell.style.backgroundColor = owner !== null ? ownerColor(owner) : '';
      cell.dataset.kind = info.surface;
      cell.dataset.ground = info.ground ?? '';
      cell.dataset.owner = owner === null ? '' : String(owner);
      cell.dataset.armies = info.initialArmies ?? info.cityArmies ?? '';
      cell.dataset.cityArmies = info.cityArmies ?? '';
      cell.tabIndex = index === selected ? 0 : -1;
      cell.setAttribute('aria-selected', index === selected ? 'true' : 'false');
      const [number, mark, army, ground] = cell.children;
      number.textContent = String(index);
      mark.textContent = GLYPHS[info.surface] ?? '';
      ground.textContent = info.ground ? GROUND_GLYPHS[info.ground] : '';
      let armyText = '';
      if (info.cityArmies === -1) armyText = '免费';
      else if (info.initialArmies !== null) armyText = String(info.initialArmies);
      else if (info.cityArmies !== null) armyText = String(info.cityArmies);
      army.textContent = armyText;
      army.classList.toggle('is-long', armyText.length > 4);
      const ownerText = owner === null ? '' : ` · ${playerLabel(owner)}`;
      const armySuffix = info.initialArmies !== null ? ` · 初始兵力 ${info.initialArmies}` : info.cityArmies !== null ? ` · 城军 ${info.cityArmies}` : '';
      const title = `#${index} 行 ${info.row} 列 ${info.col} · ${info.label}${ownerText}${armySuffix}`;
      cell.title = title;
      cell.setAttribute('aria-label', title);
    }
  }

  #renderInspector() {
    const index = this.selectedIndex;
    const info = Number.isInteger(index) ? this.model.getCell(index) : null;
    if (!info) {
      this.els.selection.textContent = '未选中格子';
      this.els.owner.disabled = true;
      this.els.initialArmy.disabled = true;
      this.els.cityField.classList.add('hidden');
      return;
    }
    this.els.selection.textContent = `#${info.index} · 行 ${info.row} · 列 ${info.col} · ${info.label} · ${playerLabel(info.owner)}`;
    this.#renderOwnerOptions(info.owner);
    this.els.owner.disabled = this.applying || info.blocker || info.surface === 'general';
    if (info.surface === 'general') this.els.owner.title = '王城归属由座位决定';
    else if (info.blocker) this.els.owner.title = '阻挡物不能有玩家归属';
    else this.els.owner.removeAttribute('title');
    this.els.initialArmy.value = info.initialArmies === null ? '' : String(info.initialArmies);
    this.els.initialArmy.disabled = this.applying || info.blocker || info.owner === null;
    this.els.cityField.classList.toggle('hidden', info.surface !== 'city');
    if (info.surface === 'city') {
      this.els.cityArmy.min = this.model.mode === 'city-state' ? '-1' : '0';
      this.els.cityArmy.value = info.cityArmies === null ? '' : String(info.cityArmies);
      this.els.cityArmy.disabled = this.applying;
    }
  }

  #renderOwnerOptions(owner) {
    const players = this.model.players;
    const invalid = Number.isInteger(owner) && (owner < 0 || owner >= players) ? owner : null;
    const signature = `${players}:${invalid}`;
    if (this.doc.activeElement !== this.els.owner || signature !== this.#ownerSignature) {
      this.#ownerSignature = signature;
      this.els.owner.replaceChildren();
      const neutral = this.doc.createElement('option');
      neutral.value = '';
      neutral.textContent = '中立';
      this.els.owner.append(neutral);
      for (let seat = 0; seat < players; seat++) {
        const option = this.doc.createElement('option');
        option.value = String(seat);
        option.textContent = `玩家 ${seat + 1}`;
        this.els.owner.append(option);
      }
      if (invalid !== null) {
        const option = this.doc.createElement('option');
        option.value = String(invalid);
        option.textContent = `无效属主 ${invalid}`;
        this.els.owner.append(option);
      }
    }
    this.els.owner.value = owner === null || owner === undefined ? '' : String(owner);
  }

  #renderLegend() {
    const signature = `${this.model.players}:${this.model.mode}`;
    if (signature === this.#legendSignature) return;
    this.#legendSignature = signature;
    this.els.legend.replaceChildren();
    for (let owner = 0; owner < this.model.players; owner++) {
      const item = this.doc.createElement('span');
      item.className = 'editor-legend-item';
      item.dataset.owner = String(owner);
      const swatch = this.doc.createElement('i');
      swatch.style.backgroundColor = ownerColor(owner);
      item.append(swatch, this.doc.createTextNode(`玩家 ${owner + 1}`));
      this.els.legend.append(item);
    }
    const neutral = this.doc.createElement('span');
    neutral.className = 'editor-legend-item';
    const neutralSwatch = this.doc.createElement('i');
    neutralSwatch.style.backgroundColor = ownerColor(null);
    neutral.append(neutralSwatch, this.doc.createTextNode('中立'));
    this.els.legend.prepend(neutral);
    const terrains = [
      ['general', '♛ 王城'], ['city', '城 城市'], ['mountain', '山 山地'],
      ['lookout', '塔 瞭望塔'], ['observatory', '台 天文台'], ['swamp', '沼 沼泽纹'], ['desert', '沙 沙漠纹'],
    ];
    for (const [kind, label] of terrains) {
      const item = this.doc.createElement('span');
      item.className = 'editor-legend-item editor-legend-terrain';
      item.dataset.terrain = kind;
      item.textContent = label;
      this.els.legend.append(item);
    }
  }

  #renderConfirm() {
    if (!this.confirm) {
      this.els.confirm.classList.add('hidden');
      this.els.confirmList.replaceChildren();
      return;
    }
    this.els.confirm.classList.remove('hidden');
    const count = this.confirm.removals.length;
    this.els.confirmText.textContent = this.confirm.message;
    this.els.confirmList.replaceChildren();
    for (const removal of this.confirm.removals.slice(0, 12)) {
      const item = this.doc.createElement('li');
      item.textContent = describeRemoval(removal);
      this.els.confirmList.append(item);
    }
    if (count > 12) {
      const item = this.doc.createElement('li');
      item.textContent = `…另有 ${count - 12} 个对象`;
      this.els.confirmList.append(item);
    }
    this.els.confirmOk.textContent = `确认移除并继续（${count}）`;
  }

  #renderMessages() {
    const validation = this.validation ?? this.model.validate();
    const dirty = this.model.dirty;
    this.els.state.textContent = this.applying ? '应用中…' : dirty ? '未应用' : '已应用';
    this.els.state.classList.toggle('is-applied', !dirty && !this.applying);
    this.els.state.classList.toggle('is-busy', this.applying);
    this.els.format.textContent = `${this.model.players} 人 · ${this.model.matchKind === 'duel' ? '1v1（duel）' : 'FFA'}`;
    this.els.status.textContent = this.applying
      ? '正在提交给宿主；此期间禁止编辑和重复应用。'
      : dirty ? '草稿未应用；编辑只在本地，应用后宿主仍会校验房主权限。' : '已应用；继续编辑会重新变为未应用。';
    this.els.message.textContent = this.message || '';
    this.els.message.className = `editor-message ${this.messageKind}`.trim();
    this.els.errors.replaceChildren();
    if (this.applyError) {
      const item = this.doc.createElement('li');
      item.className = 'is-apply-error';
      item.textContent = this.applyError;
      this.els.errors.append(item);
    }
    for (const error of validation.errors) {
      const item = this.doc.createElement('li');
      item.dataset.code = error.code;
      item.textContent = error.message;
      this.els.errors.append(item);
    }
    this.els.warnings.replaceChildren();
    for (const warning of validation.warnings) {
      const item = this.doc.createElement('li');
      item.dataset.code = warning.code;
      item.textContent = `警告：${warning.message}`;
      this.els.warnings.append(item);
    }
  }

  #renderControls() {
    const frozen = this.applying || this.disposed;
    const valid = this.validation?.ok === true;
    this.els.apply.disabled = frozen || !valid;
    this.els.apply.textContent = this.applying ? '应用中…' : '应用地图';
    this.els.apply.title = valid ? '' : '修正下方错误后才能应用';
    this.els.resize.disabled = frozen;
    for (const element of [this.els.width, this.els.height, this.els.players, this.els.mode, this.els.title, this.els.id])
      element.disabled = frozen;
    this.els.undo.disabled = frozen || !this.model.canUndo;
    this.els.redo.disabled = frozen || !this.model.canRedo;
    this.els.importFileButton.disabled = frozen;
    this.els.importTextButton.disabled = frozen;
    this.els.exportButton.disabled = frozen;
    this.els.seat.disabled = frozen;
    this.els.close.disabled = this.applying;
    this.root.classList.toggle('is-applying', this.applying);
  }

  #renderStateOnly() {
    this.els.state.textContent = this.applying ? '应用中…' : this.model.dirty ? '未应用' : '已应用';
    this.els.state.classList.toggle('is-applied', !this.model.dirty && !this.applying);
    this.els.format.textContent = `${this.model.players} 人 · ${this.model.matchKind === 'duel' ? '1v1（duel）' : 'FFA'}`;
    this.els.status.textContent = this.applying
      ? '正在提交给宿主；此期间禁止编辑和重复应用。'
      : this.model.dirty ? '草稿未应用；编辑只在本地，应用后宿主仍会校验房主权限。' : '已应用；继续编辑会重新变为未应用。';
  }

  #renderAfterPaint() {
    this.#renderStateOnly();
    this.#renderBoard();
    this.#renderInspector();
  }

  #setValue(element, value, force = false) {
    if (!force && this.doc.activeElement === element) return;
    element.value = String(value);
  }

  #setMessage(text, kind = '') {
    this.message = text || '';
    this.messageKind = kind;
  }

  #run(action, successMessage = '') {
    if (this.disposed) return;
    if (this.applying) {
      this.#setMessage('正在应用，暂不能编辑。', 'error');
      this.#renderMessages();
      return;
    }
    this.confirm = null;
    this.applyError = '';
    try {
      action();
      if (successMessage) this.#setMessage(successMessage, 'ok');
    } catch (error) {
      this.#setMessage(String(error?.message ?? error), 'error');
    }
    this.#renderAll();
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function readFile(file, window) {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const Reader = window?.FileReader ?? FileReader;
    const reader = new Reader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}
