/** @import { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts' */
/** @import { GeneralsOnboardingState } from '../onboarding.ts' */

/** @param {WebUiPanelContext} ctx */
async function mount(ctx) {
  const doc = ctx.root.ownerDocument;
  const container = doc.createElement('div');
  container.className = 'generals-room';
  const states = doc.createElement('dl');
  /** @type {Record<string, HTMLElement>} */
  const values = {};
  for (const [key, label] of Object.entries({ connection: '连接', account: '账号', phaseLabel: '对局', execution: '执行' })) {
    const term = doc.createElement('dt');
    term.textContent = label;
    const value = doc.createElement('dd');
    values[key] = value;
    states.append(term, value);
  }
  const nextStep = doc.createElement('p');
  nextStep.setAttribute('role', 'status');
  const modelHint = doc.createElement('p');
  modelHint.textContent = '用模型指挥时，建议选择响应快的模型。等待模型下达任务时，对局仍在继续。';
  const error = doc.createElement('p');
  error.className = 'generals-room-error';
  error.setAttribute('role', 'alert');
  const form = doc.createElement('form');
  const label = doc.createElement('label');
  label.textContent = '房间名或房间链接';
  const input = doc.createElement('input');
  input.name = 'room';
  input.type = 'text';
  input.required = true;
  input.autocomplete = 'off';
  label.append(input);
  const join = doc.createElement('button');
  join.type = 'submit';
  join.textContent = '加入并委托 S1';
  form.append(label, join);
  const actions = doc.createElement('div');
  actions.className = 'generals-room-actions';
  const vote = doc.createElement('button');
  vote.type = 'button';
  vote.textContent = '投开始票';
  const copy = doc.createElement('button');
  copy.type = 'button';
  copy.textContent = '复制房间链接';
  const roomLink = doc.createElement('a');
  roomLink.textContent = '真人加入房间';
  const viewerLink = doc.createElement('a');
  viewerLink.textContent = '对局画面';
  for (const link of [roomLink, viewerLink]) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.hidden = true;
  }
  actions.append(vote, copy, roomLink, viewerLink);
  container.append(states, nextStep, form, modelHint, actions, error);
  ctx.root.append(container);
  /** @type {GeneralsOnboardingState | null} */
  let state = null;
  let busy = false;
  let polling = false;
  let localError = '';
  let refreshError = '';
  let generation = 0;
  function render() {
    if (ctx.signal.aborted) return;
    if (state) {
      for (const key of Object.keys(values)) values[key].textContent = String(state[/** @type {keyof GeneralsOnboardingState} */ (key)]);
      nextStep.textContent = state.nextStep;
      input.placeholder = state.roomPlaceholder;
      for (const [link, href] of /** @type {Array<[HTMLAnchorElement, string | null]>} */ ([[roomLink, state.roomUrl], [viewerLink, state.viewerUrl]])) {
        link.hidden = !href;
        if (href) link.href = href;
        else link.removeAttribute('href');
      }
    }
    join.disabled = busy || !state?.canJoin;
    input.disabled = busy || !state?.canJoin;
    vote.disabled = busy || !state?.canVote;
    copy.disabled = busy || !state?.roomUrl;
    error.textContent = localError || refreshError || state?.error || '';
    error.hidden = !error.textContent;
  }
  async function refresh() {
    if (ctx.signal.aborted || busy || polling) return;
    polling = true;
    const requestedGeneration = generation;
    try {
      const result = /** @type {GeneralsOnboardingState} */ (await ctx.invoke('status'));
      if (!ctx.signal.aborted && requestedGeneration === generation) {
        state = result;
        refreshError = '';
      }
    } catch (err) {
      if (!ctx.signal.aborted && requestedGeneration === generation) {
        state = null;
        refreshError = String(err);
      }
    } finally {
      polling = false;
      render();
    }
  }
  /** @param {'join' | 'vote'} method @param {unknown[]} args */
  async function act(method, args) {
    if (busy || ctx.signal.aborted) return;
    busy = true;
    generation++;
    localError = '';
    render();
    try {
      const result = /** @type {GeneralsOnboardingState} */ (await ctx.invoke(method, args));
      if (!ctx.signal.aborted) state = result;
    } catch (err) {
      if (!ctx.signal.aborted) localError = String(err);
    } finally {
      busy = false;
      render();
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (state?.canJoin && input.value.trim()) void act('join', [input.value.trim()]);
  }, { signal: ctx.signal });
  vote.addEventListener('click', () => {
    if (state?.canVote) void act('vote', []);
  }, { signal: ctx.signal });
  copy.addEventListener('click', async () => {
    if (!state?.roomUrl) return;
    try {
      if (!doc.defaultView?.navigator.clipboard) throw new Error('Clipboard unavailable');
      await doc.defaultView.navigator.clipboard.writeText(state.roomUrl);
      if (ctx.signal.aborted) return;
      copy.textContent = '已复制';
      ctx.timeout(() => { copy.textContent = '复制房间链接'; }, 2000);
    } catch {
      localError = '复制失败，请从房间链接复制地址。';
      render();
    }
  }, { signal: ctx.signal });
  render();
  await refresh();
  if (!ctx.signal.aborted) ctx.interval(() => { void refresh(); }, 1000);
}

export default { panels: { room: { mount } } };
