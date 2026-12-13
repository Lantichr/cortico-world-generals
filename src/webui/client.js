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
  const backendLabels = {
    'not-required': '自主对局（legacy）', unchecked: '等待检查', checking: '正在检查 Python',
    ready: '模型指挥（Python 已就绪）', failed: 'Python 后端未能启动',
  };
  for (const [key, label] of Object.entries({ connection: '连接', account: '账号', backendCheck: '后端', phaseLabel: '对局', execution: '执行' })) {
    const term = doc.createElement('dt');
    term.textContent = label;
    const value = doc.createElement('dd');
    values[key] = value;
    states.append(term, value);
  }
  const nextStep = doc.createElement('p');
  nextStep.setAttribute('role', 'status');
  const modelHint = doc.createElement('p');
  const pythonHint = doc.createElement('p');
  pythonHint.textContent = '默认后端需要 Python 3.10+，扩展市场只安装 World。请自行安装 Python，或在启动检查失败后切换到无需 Python 的 legacy。';
  const accountForm = doc.createElement('form');
  const accountLabel = doc.createElement('label');
  accountLabel.textContent = '已有账号的私有 Bot ID';
  const accountInput = doc.createElement('input');
  accountInput.name = 'bot-id';
  accountInput.type = 'password';
  accountInput.autocomplete = 'off';
  accountInput.required = true;
  accountLabel.append(accountInput);
  const saveAccount = doc.createElement('button');
  saveAccount.type = 'submit';
  saveAccount.textContent = '保存已有 Bot ID';
  const createAccount = doc.createElement('button');
  createAccount.type = 'button';
  createAccount.textContent = '生成新 Bot ID';
  accountForm.append(accountLabel, saveAccount, createAccount);
  const nameForm = doc.createElement('form');
  const nameLabel = doc.createElement('label');
  nameLabel.textContent = '新账号的公开用户名';
  const nameInput = doc.createElement('input');
  nameInput.name = 'username';
  nameInput.required = true;
  nameInput.placeholder = '[Bot] YourName';
  nameLabel.append(nameInput);
  const register = doc.createElement('button');
  register.type = 'submit';
  register.textContent = '注册用户名';
  nameForm.append(nameLabel, register);
  const chatHint = doc.createElement('p');
  chatHint.textContent = '也可以在对话里说「帮我把 Generals 的公开用户名设为 MyName」。';
  const backendActions = doc.createElement('div');
  backendActions.className = 'generals-room-actions';
  const installPython = doc.createElement('a');
  installPython.href = 'https://www.python.org/downloads/';
  installPython.target = '_blank';
  installPython.rel = 'noopener noreferrer';
  installPython.textContent = '下载 Python';
  const retryBackend = doc.createElement('button');
  retryBackend.type = 'button';
  retryBackend.textContent = '重新检查 Python';
  const useLegacy = doc.createElement('button');
  useLegacy.type = 'button';
  useLegacy.textContent = '切换为自主模式并重启 World';
  backendActions.append(installPython, retryBackend, useLegacy);
  const error = doc.createElement('p');
  error.className = 'generals-room-error';
  error.setAttribute('role', 'alert');
  const roomGuide = doc.createElement('div');
  const playerStep = doc.createElement('p');
  const playerSite = doc.createElement('a');
  playerSite.target = '_blank';
  playerSite.rel = 'noopener noreferrer';
  const playerStepNote = doc.createTextNode('');
  playerStep.append('首次玩？先到 ', playerSite, playerStepNote);
  const templateStep = doc.createElement('p');
  const roomTemplate = doc.createElement('code');
  templateStep.append('房间链接模板 ', roomTemplate, '。填一个房间名，或在对话里请 Coo 生成链接。');
  roomGuide.append(playerStep, templateStep);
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
  container.append(states, nextStep, accountForm, nameForm, chatHint, pythonHint, backendActions, modelHint, roomGuide, form, actions, error);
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
      for (const key of Object.keys(values)) values[key].textContent = key === 'backendCheck' ? backendLabels[state.backendCheck]
        : String(state[/** @type {keyof GeneralsOnboardingState} */ (key)]);
      modelHint.hidden = state.backendCheck === 'not-required';
      const speedHint = '对局不会等待模型回复。建议选择响应快的模型。';
      modelHint.textContent = state.modelName ? '当前模型：' + state.modelName + '。' + speedHint
        : state.modelName === null && state.backendCheck === 'ready'
          ? '请在宿主设置中选择响应快的模型。对局不会等待模型回复。' : speedHint;
      nextStep.textContent = state.nextStep;
      input.placeholder = state.roomPlaceholder;
      for (const [link, href] of /** @type {Array<[HTMLAnchorElement, string | null]>} */ ([[roomLink, state.roomUrl], [viewerLink, state.viewerUrl]])) {
        link.hidden = !href;
        if (href) link.href = href;
        else link.removeAttribute('href');
      }
    }
    const guide = state?.roomGuide;
    roomGuide.hidden = !guide;
    if (guide) {
      playerSite.href = guide.playerSiteUrl;
      playerSite.textContent = new URL(guide.playerSiteUrl).host;
      playerStepNote.textContent = playerSite.textContent === 'bot.generals.io'
        ? ' 按新手引导设置你自己的玩家名。' : ' 查看该服务器如何设置玩家名和入房。';
      roomTemplate.textContent = guide.roomUrlTemplate;
    }
    accountForm.hidden = !state?.canSaveAccount;
    nameForm.hidden = chatHint.hidden = !state?.canSetUsername;
    pythonHint.hidden = !state || state.backendCheck === 'ready' || state.backendCheck === 'not-required';
    backendActions.hidden = state?.backendCheck !== 'failed';
    useLegacy.hidden = !state?.canUseLegacy;
    accountInput.disabled = saveAccount.disabled = createAccount.disabled = busy || !state?.canSaveAccount;
    nameInput.disabled = register.disabled = busy || !state?.canSetUsername;
    retryBackend.disabled = useLegacy.disabled = busy || backendActions.hidden;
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
  /** @param {'join' | 'vote' | 'register_username' | 'save_account' | 'create_account' | 'retry_backend' | 'use_legacy'} method @param {unknown[]} args */
  async function act(method, args) {
    if (busy || ctx.signal.aborted) return;
    busy = true;
    generation++;
    localError = '';
    render();
    try {
      const result = await ctx.invoke(method, args);
      if (!ctx.signal.aborted) {
        if (result === null) {
          state = null;
          await ctx.refresh();
        } else state = /** @type {GeneralsOnboardingState} */ (result);
      }
    } catch (err) {
      if (!ctx.signal.aborted) localError = String(err);
    } finally {
      busy = false;
      render();
      void refresh();
    }
  }
  accountForm.addEventListener('submit', event => {
    event.preventDefault();
    const id = accountInput.value.trim();
    if (!busy && state?.canSaveAccount && id) {
      accountInput.value = '';
      void act('save_account', [id]);
    }
  }, { signal: ctx.signal });
  createAccount.addEventListener('click', () => {
    if (state?.canSaveAccount) {
      accountInput.value = '';
      void act('create_account', []);
    }
  }, { signal: ctx.signal });
  nameForm.addEventListener('submit', event => {
    event.preventDefault();
    if (state?.canSetUsername && nameInput.value.trim()) void act('register_username', [nameInput.value.trim()]);
  }, { signal: ctx.signal });
  retryBackend.addEventListener('click', () => { void act('retry_backend', []); }, { signal: ctx.signal });
  useLegacy.addEventListener('click', () => {
    if (state?.canUseLegacy) void act('use_legacy', []);
  }, { signal: ctx.signal });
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
