/** Human game page: lobby, fog board, queued moves, result, and per-player replay. */

const $ = (id) => document.getElementById(id);

const STORAGE_ID = 'generals.local.privateId';
const STORAGE_NAME = 'generals.local.name';
const COLORS = ['#ff0000', '#2792ff', '#008000', '#008080', '#fa8c01', '#f032e6', '#800080', '#9b0101', '#b3ac32', '#9a5e24', '#1031ff', '#594ca5', '#85a91c', '#ff6668', '#b47fca', '#b49971'];
const SPECTATOR = location.pathname.startsWith('/viewer/');
const ROOM = (() => {
  const match = /^\/(?:games|viewer)\/([^/]+)$/.exec(location.pathname);
  if (!match) return '';
  try { return decodeURIComponent(match[1]); } catch { return ''; }
})();

const state = {
  room: ROOM,
  privateId: localStorage.getItem(STORAGE_ID) || newPrivateId(),
  name: localStorage.getItem(STORAGE_NAME) || '',
  phase: 'join', // join | joining | lobby | playing | ended | replay
  socket: null,
  ready: false,
  connecting: false,
  pendingJoin: false,
  awaitingUsername: false,
  reconnecting: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  resumeRequested: false,
  restoring: false,
  usernamePurpose: null,
  pendingName: null,
  usernameTimer: null,
  leaving: false,
  leaveTimer: null,
  myIndex: null,
  matchKind: null,
  ownerIndex: 0,
  roomNumber: null,
  lobby: null,
  settingsDirty: false,
  joinEpoch: 0,
  lobbyRevision: -1,
  resetAppliedVersion: -1,
  width: 0,
  height: 0,
  map: [],
  armies: [],
  terrain: [],
  cities: [],
  generals: [],
  scores: [],
  usernames: [],
  colors: [],
  teams: [],
  turn: 0,
  selected: null,
  half: false,
  pathMode: false,
  path: [],
  pending: [],
  nextAttackIndex: 1,
  serverAttackIndex: 0,
  pendingBranchUrl: null,
  cells: null,
  result: null,
  replayId: null,
  replay: null,
  replayIndex: 0,
  replayCells: null,
  zoom: 1,
  viewGame: null,
  control: { paused: false, tickMs: 500, owner: 0 },
  viewPlayer: Number(new URLSearchParams(location.search).get('player') || 0),
};

localStorage.setItem(STORAGE_ID, state.privateId);
$('name-input').value = state.name;
$('room-code').textContent = ROOM || '(无效房间)';
$('open-viewer').href = `/viewer/${encodeURIComponent(ROOM)}`;
if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(ROOM)) {
  $('join-button').disabled = true;
  setMessage('join-message', '房间名无效。', 'error');
}

function newPrivateId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}

function setMessage(id, text, kind = '') {
  const element = $(id);
  if (!element) return;
  element.textContent = text || '';
  element.className = `message ${kind}`.trim();
}

function dispatchEditorEvent(name, detail = {}) {
  document.dispatchEvent(new CustomEvent(name, { detail }));
}

function invalidateEditor(reason) {
  if (SPECTATOR) return;
  dispatchEditorEvent('generals:editor-invalidate', { reason, room: ROOM });
}

function disableEditorButton() {
  const button = $('open-editor');
  if (!button) return;
  button.dataset.canEdit = 'false';
  button.disabled = true;
}

function setConnection(text, kind = '') {
  for (const id of ['connection-label', 'connection-label-game']) {
    const element = $(id);
    if (!element) continue;
    element.textContent = text;
    element.className = `${id === 'connection-label' ? 'connection' : 'muted'} ${kind}`.trim();
  }
}

function showOnly(panel) {
  for (const id of ['join-panel', 'lobby-panel', 'game-panel', 'result-panel', 'replay-panel', 'archive-panel']) {
    $(id).classList.toggle('hidden', id !== panel);
  }
}

function setBranchLink(url) {
  const link = $('replay-branch-link');
  if (!link) return;
  if (url) {
    link.href = url;
    link.classList.remove('hidden');
  } else {
    link.removeAttribute('href');
    link.classList.add('hidden');
  }
}

function showJoin(text = '', kind = '') {
  invalidateEditor('join');
  showOnly('join-panel');
  disableEditorButton();
  state.joinEpoch++;
  state.phase = 'join';
  $('history-button').disabled = false;
  state.myIndex = null;
  state.ownerIndex = 0;
  state.roomNumber = null;
  state.lobby = null;
  state.settingsDirty = false;
  state.lobbyRevision = -1;
  state.resetAppliedVersion = -1;
  state.pendingJoin = false;
  if (state.usernameTimer) {
    clearTimeout(state.usernameTimer);
    state.usernameTimer = null;
  }
  state.pending = [];
  state.path = [];
  $('name-input').value = state.name;
  $('join-button').disabled = state.leaving;
  setMessage('join-message', text, kind);
  $('join-status').textContent = state.leaving ? '正在离开...' : '';
}

function send(name, ...args) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN || !state.ready) {
    setMessage(state.phase === 'lobby' ? 'lobby-message' : 'join-message', '连接已断开，请重新加入。', 'error');
    return false;
  }
  state.socket.send('42' + JSON.stringify([name, ...args]));
  return true;
}

function connect(reconnect = false) {
  if (state.socket) return;
  state.connecting = true;
  if (reconnect) {
    state.reconnecting = true;
    setConnection('正在恢复连接...');
  } else setConnection('连接中...');
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/socket.io/?EIO=4&transport=websocket`);
  state.socket = socket;
  state.ready = false;
  socket.addEventListener('message', (event) => {
    try {
      handlePacket(socket, String(event.data));
    } catch (error) {
      setMessage('join-message', String(error?.message ?? error), 'error');
    }
  });
  socket.addEventListener('close', () => {
    if (state.socket !== socket) return;
    const was = state.phase;
    state.socket = null;
    state.ready = false;
    state.connecting = false;
    state.awaitingUsername = false;
    if (state.leaving) {
      state.myIndex = null;
      setConnection('已断开', 'error');
      finishLeave('已离开对局，可以重新加入。');
      return;
    }
    if (was === 'playing' || was === 'lobby') {
      state.pending = [];
      state.path = [];
      state.selected = null;
      state.reconnecting = true;
      invalidateEditor('disconnect');
      disableEditorButton();
      if (state.phase === 'playing') renderAll();
      setConnection('连接断开，正在恢复...', 'error');
      scheduleReconnect();
      return;
    }
    state.myIndex = null;
    setConnection('已断开', 'error');
    if (was === 'joining') showJoin('连接已断开。请重新加入。', 'error');
    else if (was === 'ended') showJoin('连接已断开。请重新加入。', 'error');
  });
  socket.addEventListener('error', () => setConnection('连接失败', 'error'));
}

function scheduleReconnect() {
  if (state.reconnectTimer || state.leaving) return;
  const attempt = state.reconnectAttempt++;
  const delay = Math.min(5000, 300 * 2 ** Math.min(attempt, 5)) + Math.floor(Math.random() * 200);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.leaving) return;
    state.resumeRequested = true;
    connect(true);
  }, delay);
}

function handlePacket(socket, text) {
  if (text.startsWith('0')) {
    socket.send('40');
    return;
  }
  if (text === '2') {
    socket.send('3');
    return;
  }
  if (text.startsWith('40')) {
    state.ready = true;
    state.connecting = false;
    state.reconnectAttempt = 0;
    setConnection('已连接', 'ok');
    if (state.resumeRequested) {
      state.resumeRequested = false;
      state.restoring = true;
      state.reconnecting = true;
      setConnection('正在恢复会话...');
      if (!send('join_private', ROOM, state.privateId)) {
        state.restoring = false;
        state.reconnecting = false;
        showJoin('无法恢复连接，请重新加入。', 'error');
      }
      return;
    }
    if (state.pendingJoin) sendJoinSequence();
    return;
  }
  if (text.startsWith('42')) {
    const data = JSON.parse(text.slice(2));
    if (!Array.isArray(data) || typeof data[0] !== 'string') throw new Error('收到无法识别的服务器消息');
    handleEvent(data[0], data.slice(1));
    return;
  }
  if (text === '41' || text === '1' || text.startsWith('44')) {
    setConnection('服务器已断开', 'error');
    socket.close();
  }
}

function join() {
  if (state.leaving) return;
  const name = $('name-input').value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(ROOM)) {
    setMessage('join-message', '房间名无效。', 'error');
    return;
  }
  if (!name) {
    setMessage('join-message', '先填写显示名。', 'error');
    return;
  }
  state.name = name;
  localStorage.setItem(STORAGE_NAME, name);
  state.joinEpoch++;
  state.pendingJoin = true;
  state.usernamePurpose = 'join';
  state.phase = 'joining';
  $('join-button').disabled = true;
  $('join-status').textContent = '加入中...';
  setMessage('join-message', '');
  if (state.socket?.readyState === WebSocket.OPEN && state.ready) {
    sendJoinSequence();
  } else {
    connect();
  }
}

function sendJoinSequence() {
  if (!state.pendingJoin) return;
  state.pendingJoin = false;
  state.usernamePurpose = 'join';
  state.awaitingUsername = true;
  if (!send('set_username', state.privateId, state.name)) {
    state.awaitingUsername = false;
    state.phase = 'join';
    $('join-button').disabled = false;
    return;
  }
  if (state.usernameTimer) clearTimeout(state.usernameTimer);
  state.usernameTimer = setTimeout(() => {
    state.usernameTimer = null;
    if (!state.awaitingUsername) return;
    state.awaitingUsername = false;
    state.phase = 'join';
    $('join-button').disabled = false;
    setMessage('join-message', '服务器没有确认名字，请重试。', 'error');
  }, 4000);
}

function cancelReconnect() {
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.reconnectAttempt = 0;
  state.reconnecting = false;
  state.restoring = false;
  state.resumeRequested = false;
}

function finishLeave(text) {
  if (state.leaveTimer) clearTimeout(state.leaveTimer);
  state.leaveTimer = null;
  state.leaving = false;
  cancelReconnect();
  try { sessionStorage.removeItem('generals.sessionRoom'); } catch { /* storage unavailable */ }
  const pending = state.pendingBranchUrl;
  state.pendingBranchUrl = null;
  if (pending) { location.assign(pending); return; }
  showJoin(text, 'ok');
}

function leaveCurrent() {
  invalidateEditor('leave');
  cancelReconnect();
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
    if (state.pendingBranchUrl) {
      const pending = state.pendingBranchUrl;
      state.pendingBranchUrl = null;
      location.assign(pending);
      return;
    }
    showJoin('已离开，请重新连接。', 'ok');
    return;
  }
  state.leaving = true;
  send('leave_game');
  showJoin('正在离开...', '');
  $('join-button').disabled = true;
  state.leaveTimer = setTimeout(() => {
    if (state.leaving) finishLeave('已离开，可以重新加入。');
  }, 1500);
}

function handleEvent(name, args) {
  const data = args[0];
  switch (name) {
    case 'joined':
      if (state.phase === 'join') break;
      if (data && Number.isInteger(data.playerIndex)) {
        if (Number.isInteger(data.roomNumber) && Number.isInteger(state.roomNumber)
          && data.roomNumber !== state.roomNumber) break;
        if (Number.isInteger(data.lobbyRevision) && data.lobbyRevision < state.lobbyRevision) break;
        if (Number.isInteger(data.lobbyRevision)) state.lobbyRevision = data.lobbyRevision;
        state.myIndex = data.playerIndex;
        state.ownerIndex = Number.isInteger(data.owner) ? data.owner : 0;
        if (Number.isInteger(data.roomNumber)) state.roomNumber = data.roomNumber;
        try { sessionStorage.setItem('generals.sessionRoom', ROOM); } catch { /* storage unavailable */ }
        if (state.phase === 'joining') {
          state.phase = 'lobby';
          showLobby();
        }
      }
      break;
    case 'queue_update':
      if (state.phase === 'join') break;
      if (data && typeof data === 'object') {
        if (Number.isInteger(data.roomNumber) && Number.isInteger(state.roomNumber)
          && data.roomNumber !== state.roomNumber) break;
        if (Number.isInteger(data.lobbyRevision) && data.lobbyRevision < state.lobbyRevision) break;
        if (Number.isInteger(data.lobbyRevision)) state.lobbyRevision = data.lobbyRevision;
        state.lobby = data;
        if (state.restoring) {
          state.restoring = false;
          state.reconnecting = false;
          setConnection('已恢复', 'ok');
        }
        if (Number.isInteger(data.roomNumber)) state.roomNumber = data.roomNumber;
        if (Number.isInteger(data.lobbyIndex)) state.myIndex = data.lobbyIndex;
        if (Number.isInteger(data.owner)) state.ownerIndex = data.owner;
        if (state.leaving) break;
        if (state.phase === 'joining' || state.phase === 'lobby') {
          state.phase = 'lobby';
          showLobby();
        }
      }
      break;
    case 'error_set_username':
      handleUsernameReply(args[0]);
      break;
    case 'game_start':
      if (!state.leaving && state.phase !== 'join' && state.phase !== 'joining') startGame(data);
      break;
    case 'game_update':
      if (state.phase === 'playing') applyUpdate(data);
      break;
    case 'game_control':
      if (data && data.gameId === state.replayId) applyControlState(data);
      break;
    case 'game_won':
      endGame('won', data, true);
      break;
    case 'game_lost':
      endGame('lost', data, data?.finished === true);
      break;
    case 'game_aborted':
      endGame('aborted', data, true);
      break;
    case 'game_over':
      if (data && typeof data === 'object') {
        state.replayId = data.replay_id ?? state.replayId;
        if (Number.isInteger(data.owner)) state.ownerIndex = data.owner;
        if (Number.isInteger(data.turn)) state.turn = data.turn;
        if (state.phase === 'ended' && state.result) {
          state.result.final = true;
          renderResult();
        }
      }
      break;
    case 'room_update':
      if (state.phase === 'join') break;
      if (data && typeof data === 'object') {
        if (Number.isInteger(data.lobbyRevision) && data.lobbyRevision < state.lobbyRevision) break;
        if (Number.isInteger(data.roomNumber) && Number.isInteger(state.roomNumber)
          && data.roomNumber !== state.roomNumber) break;
        if (Number.isInteger(data.lobbyRevision)) state.lobbyRevision = data.lobbyRevision;
        if (Number.isInteger(data.owner)) state.ownerIndex = data.owner;
        if (state.phase === 'ended' && state.result) renderResult();
      }
      break;
    case 'room_reset':
      if (data && typeof data === 'object') {
        if (!data.room || data.room === ROOM) {
          if (data.lobby && typeof data.lobby === 'object') {
            const version = Number.isInteger(data.lobbyVersion)
              ? data.lobbyVersion
              : data.lobby.lobbyRevision;
            applyLobbyReset(data.lobby, version, data.roomNumber);
          }
        }
      }
      break;
    case 'queue_left':
      if (state.leaving) finishLeave('已离开，可以重新加入。');
      else if (state.phase !== 'join' && state.phase !== 'joining') showJoin('已离开房间。', 'ok');
      break;
    case 'gio_error':
      handleError(args[0], args[1]);
      break;
    case 'chat_message':
      break;
    default:
      break;
  }
}

function handleUsernameReply(message) {
  if (state.usernameTimer) {
    clearTimeout(state.usernameTimer);
    state.usernameTimer = null;
  }
  if (message === '') {
    if (state.awaitingUsername && state.usernamePurpose === 'join') {
      state.awaitingUsername = false;
      state.usernamePurpose = null;
      if (!send('join_private', ROOM, state.privateId)) {
        state.phase = 'join';
        $('join-button').disabled = false;
      } else {
        $('join-status').textContent = '等待大厅确认...';
      }
      return;
    }
    state.awaitingUsername = false;
    if (state.usernamePurpose === 'rename') {
      state.usernamePurpose = null;
      if (state.pendingName) {
        state.name = state.pendingName;
        localStorage.setItem(STORAGE_NAME, state.name);
        state.pendingName = null;
        renderLobby();
      }
      setMessage('lobby-message', '名字已更新。', 'ok');
    }
    return;
  }
  state.awaitingUsername = false;
  const purpose = state.usernamePurpose;
  state.usernamePurpose = null;
  state.pendingName = null;
  if (purpose === 'join') {
    state.phase = 'join';
    state.pendingJoin = false;
    $('join-button').disabled = false;
    setMessage('join-message', message, 'error');
  } else {
    setMessage('lobby-message', message, 'error');
  }
}

function handleError(message, detail) {
  const text = typeof message === 'string' ? message : String(message ?? '未知错误');
  if (detail && typeof detail.reason === 'string' && detail.reason.startsWith('reconnect')) {
    state.restoring = false;
    state.reconnecting = false;
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
    showJoin(`无法恢复对局：${text}`, 'error');
    return;
  }
  if (detail && Number.isInteger(detail.attackIndex)) {
    const rejected = state.pending.find((move) => move.attackIndex === detail.attackIndex);
    if (rejected) {
      const root = state.pending.find((move) => state.terrain[move.from] === state.myIndex)?.from ?? null;
      send('clear_moves');
      state.pending = [];
      state.path = [];
      state.selected = root;
    }
    renderAll();
  }
  if (state.phase === 'joining' || state.phase === 'join') {
    state.pendingJoin = false;
    state.awaitingUsername = false;
    state.phase = 'join';
    $('join-button').disabled = state.leaving;
    setMessage('join-message', text, 'error');
    return;
  }
  if (state.phase === 'lobby') setMessage('lobby-message', text, 'error');
  else if (state.phase === 'playing') setMessage('game-message', text, 'error');
  else if (state.phase === 'ended') setMessage('result-message', text, 'error');
}

function showLobby() {
  showOnly('lobby-panel');
  state.phase = 'lobby';
  renderLobby();
}

/**
 * One transition used by room_reset and the reset HTTP response, whichever arrives first.
 * A versioned signal applies once; a newer lobby_update may already own the current snapshot.
 */
function applyLobbyReset(lobby, version, roomNumber) {
  if (!lobby || typeof lobby !== 'object' || state.leaving) return false;
  if (state.phase !== 'ended' && state.phase !== 'lobby') return false;
  invalidateEditor('reset');
  const signalRoom = Number.isInteger(roomNumber)
    ? roomNumber
    : (Number.isInteger(lobby.roomNumber) ? lobby.roomNumber : null);
  if (signalRoom !== null && Number.isInteger(state.roomNumber) && signalRoom !== state.roomNumber) return false;
  const signalVersion = Number.isInteger(version)
    ? version
    : (Number.isInteger(lobby.lobbyRevision) ? lobby.lobbyRevision : null);
  if (signalVersion !== null && signalVersion <= state.resetAppliedVersion) return false;
  if (signalVersion === null && state.phase === 'lobby') return false;
  const currentRevision = Number.isInteger(state.lobbyRevision) ? state.lobbyRevision : -1;
  const useCurrent = signalVersion !== null && state.lobby && currentRevision > signalVersion;
  const chosen = useCurrent ? state.lobby : lobby;
  const chosenRevision = Number.isInteger(chosen.lobbyRevision) ? chosen.lobbyRevision : currentRevision;
  if (signalVersion !== null) state.resetAppliedVersion = signalVersion;
  state.lobbyRevision = Math.max(currentRevision, chosenRevision, signalVersion ?? -1);
  if (Number.isInteger(chosen.roomNumber)) state.roomNumber = chosen.roomNumber;
  state.lobby = chosen;
  state.phase = 'lobby';
  state.ended = false;
  state.result = null;
  state.replay = null;
  state.replayCells = null;
  state.replayId = null;
  state.pending = [];
  state.path = [];
  state.pathMode = false;
  state.selected = null;
  state.half = false;
  state.settingsDirty = false;
  if (Number.isInteger(chosen.lobbyIndex)) state.myIndex = chosen.lobbyIndex;
  if (Number.isInteger(chosen.owner)) state.ownerIndex = chosen.owner;
  showLobby();
  setMessage('lobby-message', '房间已重开。', 'ok');
  return true;
}

function defaultMapSide(players) {
  if (players === 2) return 15;
  if (players === 4) return 17;
  return Math.min(64, Math.max(15, 2 * players + 7));
}

function renderLobby() {
  const lobby = state.lobby;
  if (!lobby) return;
  const names = Array.isArray(lobby.usernames) ? lobby.usernames : [];
  const force = Array.isArray(lobby.numForce) ? lobby.numForce : [];
  const branch = lobby.branch && typeof lobby.branch === 'object' ? lobby.branch : null;
  const liveSeats = Array.isArray(lobby.liveSeats) ? lobby.liveSeats : null;
  const deadSeats = new Set(Array.isArray(lobby.deadSeats) ? lobby.deadSeats : []);
  const reservedSeats = new Set(Array.isArray(lobby.reservedSeats) ? lobby.reservedSeats : []);
  const players = names.map((name, index) => ({
    index,
    name: typeof name === 'string' && name ? name : `玩家 ${index + 1}`,
    ready: force.includes(index),
    dead: deadSeats.has(index),
    reserved: reservedSeats.has(index),
  }));
  const list = $('lobby-players');
  list.replaceChildren();
  for (const player of players) {
    const row = document.createElement('div');
    row.className = 'player' + (player.index === state.myIndex ? ' self' : '') + (player.dead ? ' dead' : '');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = player.name;
    const tags = document.createElement('span');
    tags.className = 'tags';
    if (player.index === state.ownerIndex) tags.append(tag('房主', 'host'));
    if (player.index === state.myIndex) tags.append(tag('我', 'self'));
    if (lobby.options?.matchKind === 'team') tags.append(tag(`队${lobby.teams[player.index] + 1}`, 'team'));
    if (player.dead) tags.append(tag('已淘汰', 'dead'));
    else if (player.reserved) tags.append(tag('已保留', 'reserved'));
    else tags.append(tag(player.ready ? '已准备' : '未准备', player.ready ? 'ready' : ''));
    row.append(name, tags);
    list.append(row);
  }
  const count = players.length;
  const ready = force.length;
  const kind = lobby.options?.matchKind === 'team' ? '团队' : (lobby.options?.matchKind ?? (Number(lobby.playerCap) === 2 ? 'duel' : 'ffa')) === 'duel' ? '1v1' : 'FFA';
  if (branch) {
    const slots = Number(lobby.playerCap) || count;
    const alive = liveSeats ? liveSeats.length : players.filter((player) => !player.dead).length;
    $('lobby-summary').textContent = `${slots} 席 · ${kind} · 存活 ${alive} 席 · 已准备 ${ready} 人 · 来源第 ${branch.turn} 回合`;
  } else {
    $('lobby-summary').textContent = `${count}/${lobby.playerCap ?? '?'} 人 · ${kind} · 已准备 ${ready} 人`;
  }
  const branchInfo = $('branch-info');
  if (branchInfo) {
    if (branch) {
      branchInfo.textContent = `分支起始：第 ${branch.turn} 回合；存活席位 ${liveSeats ? liveSeats.map((seat) => seat + 1).join('、') : '—'}。已淘汰席位不会要求连接或准备。`;
      branchInfo.classList.remove('hidden');
    } else {
      branchInfo.textContent = '';
      branchInfo.classList.add('hidden');
    }
  }
  const isHost = state.myIndex === state.ownerIndex;
  const options = lobby.options && typeof lobby.options === 'object' ? lobby.options : {};
  const scenario = options.localScenario;
  const playersSelect = $('players-select');
  const syncValue = (element, value) => {
    if (window.document.activeElement !== element && (!state.settingsDirty || element.id === 'lobby-name-input')) element.value = value;
  };
  syncValue(playersSelect, String(lobby.playerCap ?? options.players ?? 2));
  syncValue($('teams-input'), (options.localTeams ?? []).map(team => team + 1).join(','));
  $('teams-input').disabled = !isHost || !!branch || !!scenario || state.leaving;
  syncValue($('mode-select'), options.localMode ?? 'standard');
  for (const key of ['lookouts', 'observatories', 'swamps', 'deserts']) {
    const input = $(`terrain-${key}`);
    if (!state.settingsDirty) input.checked = (options.localTerrain ?? []).includes(key);
    input.disabled = !isHost || !!branch || !!scenario || state.leaving || $('mode-select').value !== 'standard';
  }
  $('mode-select').disabled = !isHost || !!branch || !!scenario || state.leaving;
  syncValue($('seed-input'), String(options.seed ?? ''));
  syncValue($('tick-input'), String(options.tickMs ?? 500));
  syncValue($('width-input'), String(options.width ?? 15));
  syncValue($('height-input'), String(options.height ?? 15));
  if (!state.settingsDirty) $('map-size-auto').checked = options.useDefaultMapSize !== false;
  for (const element of [playersSelect, $('seed-input'), $('random-seed')]) {
    element.disabled = !isHost || !!branch || state.leaving;
  }
  $('tick-input').disabled = !isHost || state.leaving;
  $('save-settings').disabled = !isHost || state.leaving;
  $('map-size-auto').disabled = !isHost || !!branch || state.leaving;
  for (const id of ['width-input', 'height-input']) $(id).disabled = !isHost || !!branch || state.leaving || $('map-size-auto').checked;
  for (const id of ['scenario-select', 'load-scenario', 'import-scenario', 'export-scenario', 'clear-scenario']) {
    $(id).disabled = !isHost || !!branch || state.leaving;
  }
  $('clear-scenario').disabled ||= !scenario;
  $('scenario-label').textContent = branch ? '分支起始地图 · 只读'
    : scenario ? `${scenario.title} · ${scenario.hash.slice(0, 8)}` : '随机地图';
  if (scenario || branch) {
    for (const id of ['players-select', 'seed-input', 'random-seed', 'width-input', 'height-input', 'map-size-auto', 'mode-select']) $(id).disabled = true;
  }
  $('settings-hint').textContent = branch
    ? '分支房间保留原地图、席位和起始回合；只能调整每回合毫秒，选定状态不可再编辑。'
    : isHost ? '满员并全部准备后开始。' : '只有房主可以修改设置。';
  const canEdit = isHost && !branch && !state.leaving && state.phase === 'lobby';
  const editorButton = $('open-editor');
  if (editorButton) {
    const editorOpen = editorButton.dataset.editorOpen === 'true';
    editorButton.dataset.canEdit = canEdit ? 'true' : 'false';
    editorButton.dataset.room = ROOM;
    editorButton.disabled = !canEdit || editorOpen;
    editorButton.title = branch ? '分支房间固定使用所选起始状态，不能编辑地图'
      : canEdit ? '读取当前初始地图并在本地编辑' : '只有房主可以在大厅编辑地图';
  }
  dispatchEditorEvent('generals:editor-permission', { allowed: canEdit, room: ROOM });
  const isReady = force.includes(state.myIndex);
  const myPlayer = players[state.myIndex];
  $('ready-button').textContent = isReady ? '取消准备' : '准备';
  $('ready-button').disabled = state.myIndex === null || !!myPlayer?.dead || state.leaving;
  syncValue($('lobby-name-input'), state.name);
  $('rename-button').disabled = state.leaving;
  setConnection('已连接', 'ok');
}

function tag(text, kind) {
  const element = document.createElement('span');
  element.className = `tag ${kind}`.trim();
  element.textContent = text;
  return element;
}

async function saveSettings() {
  invalidateEditor('scenario-settings');
  const branch = !!state.lobby?.branch;
  const tickMs = Number($('tick-input').value);
  try {
    const result = branch
      ? await postJson(`/api/rooms/${encodeURIComponent(ROOM)}/options`, { privateId: state.privateId, tickMs })
      : await postJson(`/api/rooms/${encodeURIComponent(ROOM)}/options`, {
        privateId: state.privateId,
        players: Number($('players-select').value),
        teams: $('teams-input').value.trim() ? $('teams-input').value.split(/[,，]/).map(value => Number(value.trim()) - 1) : null,
        seed: Number($('seed-input').value),
        tickMs,
        mode: $('mode-select').value,
        terrain: $('mode-select').value === 'standard' ? ['lookouts', 'observatories', 'swamps', 'deserts'].filter(key => $(`terrain-${key}`).checked) : [],
        width: $('map-size-auto').checked ? null : Number($('width-input').value),
        height: $('map-size-auto').checked ? null : Number($('height-input').value),
      });
    state.settingsDirty = false;
    syncRoomSettings(result.room);
    setMessage('lobby-message', '设置已保存。', 'ok');
  } catch (error) {
    setMessage('lobby-message', String(error.message ?? error), 'error');
  }
}

function syncRoomSettings(room) {
  if (!state.lobby) return;
  state.lobby.playerCap = room.maxPlayers;
  state.lobby.teams = room.teams ?? Array.from({ length: room.maxPlayers }, (_, i) => i);
  state.lobby.options = { ...state.lobby.options, players: room.maxPlayers, seed: room.seed, tickMs: room.tickMs,
    width: room.width, height: room.height, useDefaultMapSize: room.useDefaultMapSize, localScenario: room.scenario,
    localMode: room.mode, localTerrain: room.terrain, localTeams: room.teams ?? null, matchKind: room.matchKind };
  renderLobby();
}

async function loadScenarioPresets() {
  try {
    const response = await fetch('/api/scenarios');
    if (!response.ok) throw new Error('无法读取场景预设');
    const data = await response.json();
    for (const preset of data.presets) {
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = `${preset.title} · ${preset.width}×${preset.height} · ${preset.players}人`;
      $('scenario-select').append(option);
    }
  } catch (error) { setMessage('lobby-message', String(error.message ?? error), 'error'); }
}

async function setScenario(value) {
  invalidateEditor('scenario-settings');
  try {
    const result = await postJson(`/api/rooms/${encodeURIComponent(ROOM)}/scenario`, { privateId: state.privateId, ...value });
    state.settingsDirty = false;
    syncRoomSettings(result.room);
    setMessage('lobby-message', '场景已更新，准备票已清空。', 'ok');
  } catch (error) { setMessage('lobby-message', String(error.message ?? error), 'error'); }
}

async function exportScenario() {
  try {
    const result = await postJson(`/api/rooms/${encodeURIComponent(ROOM)}/scenario/export`, { privateId: state.privateId });
    const url = URL.createObjectURL(new Blob([JSON.stringify(result.scenario, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${result.scenario.id}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { setMessage('lobby-message', String(error.message ?? error), 'error'); }
}

async function rename() {
  const name = $('lobby-name-input').value.trim();
  if (!name) {
    setMessage('lobby-message', '名字不能为空。', 'error');
    return;
  }
  state.pendingName = name;
  state.usernamePurpose = 'rename';
  send('set_username', state.privateId, name);
}

async function postJson(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = {};
  try { data = await response.json(); } catch { /* empty */ }
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

function startGame(data) {
  if (!data || typeof data !== 'object') return;
  invalidateEditor('playing');
  state.phase = 'playing';
  disableEditorButton();
  $('history-button').disabled = true;
  state.ended = false;
  state.result = null;
  state.leaving = false;
  state.myIndex = Number.isInteger(data.playerIndex) ? data.playerIndex : state.myIndex;
  state.matchKind = data.options?.matchKind ?? (Array.isArray(data.usernames) && data.usernames.length === 2 ? 'duel' : 'ffa');
  state.ownerIndex = 0;
  state.control = { paused: false, tickMs: data.options?.tickMs ?? 500, owner: 0 };
  state.width = Number.isInteger(data.width) ? data.width : 15;
  state.height = Number.isInteger(data.height) ? data.height : 15;
  state.turn = Number.isInteger(data.turn) ? data.turn : 1;
  state.usernames = Array.isArray(data.usernames) ? data.usernames : [];
  state.colors = Array.isArray(data.playerColors) ? data.playerColors : [];
  state.teams = Array.isArray(data.teams) ? data.teams : [];
  for (const key of ['swamps', 'deserts', 'lookouts', 'observatories']) state[key] = data[key] ?? [];
  state.modifiers = data.options?.modifiers ?? data.modifiers ?? [];
  $('rules-label').textContent = state.modifiers.map(i => ({ 0: 'Leapfrog', 1: 'City-State', 9: 'Defection' })[i]).join(' + ') || '标准';
  state.replayId = data.replay_id ?? null;
  state.map = [];
  state.armies = [];
  state.terrain = [];
  state.cities = [];
  state.generals = [];
  state.scores = [];
  state.selected = null;
  state.half = false;
  state.pathMode = false;
  state.path = [];
  state.pending = [];
  state.nextAttackIndex = 1;
  state.serverAttackIndex = 0;
  state.zoom = 1;
  state.cells = null;
  showOnly('game-panel');
  $('result-panel').classList.add('hidden');
  setMessage('game-message', '');
  setConnection('已连接', 'ok');
  buildBoard();
  renderAll();
}

function applyControlState(control) {
  state.control = control;
  state.ownerIndex = control.owner;
  const canControl = !SPECTATOR && state.myIndex === control.owner && state.phase === 'playing';
  $('clock-controls').classList.toggle('hidden', SPECTATOR);
  $('clock-status').textContent = `${control.paused ? '已暂停' : '运行中'} · ${control.tickMs}ms/回合`;
  $('pause-game').textContent = control.paused ? '继续' : '暂停';
  $('pause-game').disabled = !canControl;
  $('step-game').disabled = !canControl || !control.paused;
  $('set-live-speed').disabled = !canControl;
  $('live-tick-input').disabled = !canControl;
  if (document.activeElement !== $('live-tick-input')) $('live-tick-input').value = control.tickMs;
}

async function controlGame(action) {
  try {
    const result = await postJson(`/api/rooms/${encodeURIComponent(ROOM)}/control`, {
      privateId: state.privateId, action,
      ...(action === 'speed' ? { tickMs: Number($('live-tick-input').value) } : {}),
    });
    applyControlState(result.control);
    setMessage('game-message', '');
  } catch (error) { setMessage('game-message', String(error.message ?? error), 'error'); }
}

function patch(previous, diff) {
  if (!Array.isArray(diff) || !diff.every(Number.isSafeInteger)) throw new Error('服务器地图片段无效');
  const result = [];
  for (let i = 0; i < diff.length;) {
    const matching = diff[i++];
    if (matching < 0 || result.length + matching > previous.length) throw new Error('服务器地图片段无效');
    const offset = result.length;
    for (let j = offset; j < offset + matching; j++) result.push(previous[j]);
    if (i === diff.length) break;
    const count = diff[i++];
    if (count < 0 || i + count > diff.length) throw new Error('服务器地图片段无效');
    for (const end = i + count; i < end; i++) result.push(diff[i]);
  }
  return result;
}

function applyUpdate(data) {
  if (!data || typeof data !== 'object') return;
  for (const key of ['swamps', 'deserts', 'lookouts', 'observatories', 'modifiers']) state[key] = data[key] ?? state[key] ?? [];
  const map = patch(state.map, data.map_diff);
  const width = map[0], height = map[1];
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error('服务器地图尺寸无效');
  const size = width * height;
  if (map.length !== 2 + 2 * size && map.length !== 2 + 3 * size) throw new Error('服务器地图长度无效');
  state.map = map;
  state.width = width;
  state.height = height;
  state.armies = map.slice(2, 2 + size);
  state.terrain = map.slice(2 + size, 2 + 2 * size);
  state.cities = patch(state.cities, data.cities_diff);
  state.generals = Array.isArray(data.generals) ? data.generals : [];
  state.scores = Array.isArray(data.scores) ? data.scores : [];
  state.turn = Number.isInteger(data.turn) ? data.turn : state.turn;
  if (Number.isSafeInteger(data.attackIndex)) state.serverAttackIndex = data.attackIndex;
  if (state.restoring) {
    state.nextAttackIndex = Math.max(1, (state.serverAttackIndex ?? 0) + 1);
    state.restoring = false;
    state.reconnecting = false;
    setConnection('已恢复', 'ok');
    setMessage('game-message', '连接已恢复，旧队列已清除。');
  }
  const before = state.pending.length;
  const consumed = state.pending.filter((move) => move.attackIndex <= state.serverAttackIndex);
  state.pending = state.pending.filter((move) => move.attackIndex > state.serverAttackIndex);
  const last = consumed.at(-1);
  const chainBroken = last && state.pending[0]?.from === last.to && state.terrain[last.to] !== state.myIndex;
  if (!SPECTATOR && chainBroken) {
    send('clear_moves');
    state.pending = [];
    state.path = [];
    state.selected = state.terrain[last.from] === state.myIndex ? last.from : null;
    setMessage('game-message', '未占领下一步兵源，已停止剩余队列。请重新选择兵力。', 'error');
  }
  if (!chainBroken && before !== state.pending.length && state.pending.length === 0) {
    setMessage('game-message', '待处理动作已处理，请以地图兵力为准。');
  }
  if (state.selected === null) {
    const ownGeneral = state.generals[state.myIndex];
    if (Number.isInteger(ownGeneral) && ownGeneral >= 0) state.selected = ownGeneral;
  }
  if (state.selected !== null && (state.selected < 0 || state.selected >= size)) state.selected = null;
  if (!state.cells || $('board').dataset.dimensions !== `${width}x${height}`) buildBoard();
  renderAll();
}

function fitBoard() {
  const viewport = $('board-viewport');
  const width = viewport.clientWidth - 32;
  const height = viewport.clientHeight - 32;
  const fit = width > 0 && height > 0 ? Math.min(width / state.width, height / state.height) : 32;
  const size = Math.max(8, Math.min(96, Math.floor(fit * state.zoom)));
  $('board').style.setProperty('--cell-size', `${size}px`);
}

function playerColor(index, data = state) {
  const color = Number.isInteger(data.colors?.[index]) ? data.colors[index] : index;
  if (color >= 0 && color < COLORS.length) return COLORS[color];
  const hue = (color * 137.508) % 360;
  return `hsl(${hue.toFixed(1)} 68% ${44 + (color % 3) * 6}%)`;
}

function isAdjacent(from, to) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return false;
  const width = state.width;
  const fx = from % width, fy = Math.floor(from / width);
  const tx = to % width, ty = Math.floor(to / width);
  return Math.abs(fx - tx) + Math.abs(fy - ty) === 1;
}

function buildBoard() {
  const board = $('board');
  board.replaceChildren();
  const width = state.width || 15, height = state.height || 15;
  board.style.gridTemplateColumns = `repeat(${width}, var(--cell-size))`;
  board.style.gridTemplateRows = `repeat(${height}, var(--cell-size))`;
  board.dataset.dimensions = `${width}x${height}`;
  state.cells = [];
  for (let i = 0; i < width * height; i++) {
    const cell = document.createElement('div');
    cell.className = 'tile';
    cell.dataset.index = String(i);
    cell.addEventListener('click', () => onTileClick(i));
    cell.addEventListener('contextmenu', (event) => onTileContextMenu(event, i));
    const army = document.createElement('span');
    army.className = 'army';
    const mark = document.createElement('span');
    mark.className = 'mark';
    cell.append(army, mark);
    board.append(cell);
    state.cells.push(cell);
  }
  fitBoard();
}

function cellClasses(data, index, myIndex, selected, path, pending) {
  const terrain = data.terrain[index];
  const owner = terrain >= 0 ? terrain : null;
  const classes = ['tile'];
  if (terrain === -2) classes.push('mountain');
  else if (terrain === -3) classes.push('fog');
  else if (terrain === -4) classes.push('fog', 'fog-object');
  else if (terrain === -5 || terrain === -6) classes.push('vision-building');
  else if (owner !== null) classes.push(`owner-${((owner % COLORS.length) + COLORS.length) % COLORS.length}`);
  if (owner !== null && owner === myIndex) classes.push('own');
  if (terrain >= -1 && data.swamps?.includes(index)) classes.push('swamp');
  if (terrain >= -1 && data.deserts?.includes(index)) classes.push('desert');
  if (selected === index) classes.push('selected');
  if (path?.includes(index)) classes.push('path');
  if (pending?.some((move) => move.to === index)) classes.push('target');
  if (pending?.some((move) => move.from === index)) classes.push('source');
  return classes.join(' ');
}

function renderCell(cell, data, index, myIndex, selected, path, pending) {
  const terrain = data.terrain[index];
  const owner = terrain >= 0 ? terrain : null;
  cell.className = cellClasses(data, index, myIndex, selected, path, pending);
  const army = cell.firstElementChild;
  const mark = cell.lastElementChild;
  const general = Array.isArray(data.generals) && data.generals.includes(index);
  const city = Array.isArray(data.cities) && data.cities.includes(index);
  cell.style.backgroundColor = owner !== null ? playerColor(owner, data) : '';
  if (terrain === -5 || terrain === -6) {
    army.textContent = '';
    mark.replaceChildren(terrainIcon(terrain === -5 ? 'lookout' : 'observatory'));
    mark.className = 'mark';
  } else if (terrain === -2) {
    army.textContent = '';
    mark.replaceChildren(terrainIcon('mountain'));
    mark.className = 'mark';
  } else if (terrain === -3) {
    army.textContent = '';
    mark.textContent = '';
    mark.className = 'mark';
  } else if (terrain === -4) {
    army.textContent = '';
    mark.textContent = '?';
    mark.className = 'mark unknown';
  } else {
    const armies = data.armies[index] ?? 0;
    army.textContent = city && armies === -1 ? '免费' : (owner !== null || city) && armies > 0 ? String(armies) : '';
    army.style.fontSize = String(armies).length > 4 ? `calc(var(--cell-size) * ${1.8 / String(armies).length})` : '';
    mark.replaceChildren(...(general || city ? [terrainIcon(general ? 'crown' : 'city')] : []));
    mark.className = 'mark' + (general ? ' general' : city ? ' city' : '');
  }
  const x = index % data.width, y = Math.floor(index / data.width);
  cell.title = `(${x},${y})${terrain === -4 ? ' 未知（城市、山地或视野建筑）' : terrain === -3 ? ' 迷雾' : general ? ' 王城' : city ? ' 城市' : terrain === -2 ? ' 山地' : ''}${owner !== null ? ` · ${data.usernames?.[owner] || `玩家 ${owner + 1}`}` : ''}${terrain >= -1 ? ` · ${data.armies[index] ?? 0} 兵` : ''}`;
  if (terrain === -5 || terrain === -6) cell.title = `(${x},${y}) ${terrain === -5 ? '瞭望塔' : '天文台'} · 不可通行`;
  if (terrain >= -1) cell.title += data.swamps?.includes(index) ? ' · 沼泽' : data.deserts?.includes(index) ? ' · 沙漠' : '';
}

function terrainIcon(kind) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#terrain-${kind}`);
  icon.append(use);
  return icon;
}

function renderAll() {
  if (!state.cells) return;
  for (let i = 0; i < state.cells.length; i++) {
    renderCell(state.cells[i], state, i, state.myIndex, state.selected, state.path, state.pending);
    state.cells[i].classList.toggle('half-selected', state.half && state.selected === i);
  }
  renderArrows();
  renderScores();
  renderStatus();
}

function renderArrows() {
  const svg = $('arrows');
  const wrap = $('board-wrap');
  if (!svg || !wrap || !state.cells) return;
  for (const line of [...svg.querySelectorAll('line.arrow, line.path-arrow, text.half-label')]) line.remove();
  svg.setAttribute('viewBox', `0 0 ${state.width * 32} ${state.height * 32}`);
  const center = (index) => {
    const cell = state.cells[index];
    if (!cell) return null;
    return {
      x: (index % state.width + .5) * 32,
      y: (Math.floor(index / state.width) + .5) * 32,
    };
  };
  const addLine = (from, to, path, half = false) => {
    const a = center(from), b = center(to);
    if (!a || !b) return;
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', String(a.x));
    line.setAttribute('y1', String(a.y));
    line.setAttribute('x2', String(b.x));
    line.setAttribute('y2', String(b.y));
    line.setAttribute('stroke', path ? '#f6e08a' : '#ffffff');
    line.setAttribute('stroke-width', '2');
    line.setAttribute('opacity', path ? '0.85' : '0.95');
    if (path) line.setAttribute('stroke-dasharray', '5 4');
    line.setAttribute('class', path ? 'path-arrow' : 'arrow');
    line.setAttribute('marker-end', 'url(#arrowhead)');
    svg.append(line);
    if (half) {
      const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      label.setAttribute('class', 'half-label');
      label.setAttribute('x', String((a.x + b.x) / 2));
      label.setAttribute('y', String((a.y + b.y) / 2 - 4));
      label.textContent = '50%';
      svg.append(label);
    }
  };
  for (let i = 1; i < state.path.length; i++) addLine(state.path[i - 1], state.path[i], true);
  for (const move of state.pending) addLine(move.from, move.to, false, move.half);
}

function renderScores() {
  const scores = $('scores');
  if (!state.usernames.length) {
    scores.replaceChildren();
    return;
  }
  scores.replaceChildren();
  const head = document.createElement('div');
  head.className = 'score score-head';
  for (const text of ['', '玩家', '兵力', '土地', '城市']) {
    const label = document.createElement('span');
    label.textContent = text;
    head.append(label);
  }
  scores.append(head);
  state.usernames.forEach((name, index) => {
    const score = state.scores.find((entry) => entry && entry.i === index);
    const element = document.createElement('span');
    element.className = 'score' + (index === state.myIndex ? ' self' : '') + (score?.dead ? ' dead' : '');
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = playerColor(index);
    const label = document.createElement('span');
    label.className = 'score-name';
    label.textContent = (name || `玩家 ${index + 1}`) + (state.matchKind === 'team' ? ` · 队${state.teams[index] + 1}` : '');
    label.title = label.textContent;
    element.dataset.playerIndex = String(index + 1);
    element.title = `#${index + 1} ${label.textContent}`;
    element.append(dot, label);
    const cities = state.cities.filter((tile) => state.terrain[tile] === index && !state.generals.includes(tile)).length;
    for (const [value, title, unit] of [[score?.total ?? '?', '兵力', '兵'], [score?.tiles ?? '?', '土地', '地'], [index === state.myIndex ? cities : `${cities} 可见`, index === state.myIndex ? '拥有城市（不含王城）' : '当前可见城市（不含王城）', '城']]) {
      const stat = document.createElement('span');
      stat.className = 'score-stat';
      stat.textContent = String(value);
      stat.title = title;
      stat.dataset.unit = unit;
      stat.setAttribute('aria-label', `${value} ${title}`);
      element.append(stat);
    }
    scores.append(element);
  });
}

function renderStatus() {
  if (state.phase !== 'playing' && state.phase !== 'ended') return;
  $('turn-label').textContent = `第 ${state.turn} 回合`;
  $('phase-label').textContent = state.phase === 'ended' ? '已结束' : '对局中';
  const name = state.usernames[state.myIndex] || `玩家 ${(state.myIndex ?? 0) + 1}`;
  $('player-label').textContent = `你是 ${name}`;
  $('half-button').textContent = `半兵：${state.half ? '开' : '关'}`;
  $('path-button').textContent = `路线：${state.pathMode ? '开' : '关'}`;
  $('submit-path').disabled = state.path.length < 2 || state.phase !== 'playing';
  $('clear-path').disabled = state.path.length === 0;
  $('clear-queue').disabled = state.phase !== 'playing';
  $('half-button').disabled = state.phase !== 'playing';
  $('path-button').disabled = state.phase !== 'playing';
  $('leave-game').disabled = false;
  $('connection-label-game').textContent = state.ready ? '已连接' : '已断开';
  $('queue-count').textContent = `待处理 ${state.pending.length} 步`;
  if (state.myIndex !== null) $('open-viewer').href = `/viewer/${encodeURIComponent(ROOM)}?player=${state.myIndex}`;
}

function onTileClick(index) {
  if (state.phase !== 'playing' || SPECTATOR) return;
  if (!state.cells || index < 0 || index >= state.cells.length) return;
  if (state.pathMode && [-2, -5, -6].includes(state.terrain[index])) {
    setMessage('game-message', '路线不能经过山地或视野建筑。', 'error');
    return;
  }
  if (state.pathMode) {
    if (state.path.length === 0) {
      if (state.terrain[index] === state.myIndex) {
        state.path = [index];
        state.selected = index;
        renderAll();
      } else {
        setMessage('game-message', '路线从己方格开始。', 'error');
      }
      return;
    }
    const last = state.path[state.path.length - 1];
    if (isAdjacent(last, index)) {
      state.path.push(index);
      state.selected = index;
      renderAll();
      return;
    }
    if (state.terrain[index] === state.myIndex) {
      state.path = [index];
      state.selected = index;
      setMessage('game-message', '已从新起点开始路线。');
      renderAll();
      return;
    }
    setMessage('game-message', '路线只能连接相邻格。', 'error');
    return;
  }
  if (state.selected === null) {
    state.selected = index;
    state.half = false;
    renderAll();
    return;
  }
  if (state.selected === index) {
    if (state.terrain[index] === state.myIndex || state.pending.at(-1)?.to === index) toggleHalf();
    return;
  }
  if (isAdjacent(state.selected, index)) {
    trySendMove(state.selected, index);
    renderAll();
    return;
  }
  state.selected = index;
  state.half = false;
  renderAll();
}

function onTileContextMenu(event, index) {
  if (SPECTATOR || state.phase !== 'playing') return;
  event.preventDefault();
  if (state.pathMode) {
    setMessage('game-message', '路线首步分兵请用 H 或半兵按钮，再提交路线。');
    return;
  }
  if (state.selected !== null && isAdjacent(state.selected, index)) {
    trySendMove(state.selected, index, false, true);
  } else if (state.terrain[index] === state.myIndex || state.pending.at(-1)?.to === index) {
    state.selected = index;
    state.half = true;
  }
  renderAll();
}

function trySendMove(from, to, allowFuture = false, half = state.half) {
  if (state.phase !== 'playing' || SPECTATOR) return false;
  if (state.reconnecting || state.restoring) {
    setMessage('game-message', '连接恢复中，操作暂不可用。', 'error');
    return false;
  }
  if (!Number.isInteger(from) || !Number.isInteger(to)) return false;
  if (from < 0 || to < 0 || from >= state.armies.length || to >= state.armies.length) return false;
  if (!isAdjacent(from, to)) {
    setMessage('game-message', '只能移动到相邻格。', 'error');
    return false;
  }
  if ([-2, -5, -6].includes(state.terrain[from]) || [-2, -5, -6].includes(state.terrain[to])) {
    setMessage('game-message', '不能移动到山地或视野建筑。', 'error');
    return false;
  }
  if (state.pending.length >= 64) {
    setMessage('game-message', '队列已满（64 步），请等待处理。', 'error');
    return false;
  }
  const followsPending = state.pending.at(-1)?.to === from;
  if (!allowFuture && !followsPending) {
    if (state.terrain[from] !== state.myIndex) {
      setMessage('game-message', '只能从己方格出兵。', 'error');
      return false;
    }
    if ((state.armies[from] ?? 0) < 2) {
      setMessage('game-message', '该格没有可移动兵力。', 'error');
      return false;
    }
  }
  const attackIndex = state.nextAttackIndex++;
  if (!send('attack', from, to, half, attackIndex)) {
    state.nextAttackIndex--;
    return false;
  }
  state.pending.push({ from, to, half, attackIndex });
  state.selected = to;
  state.half = false;
  setMessage('game-message', `已加入队列 #${attackIndex}${half ? '（半兵 50%）' : ''}（等待结算）。`);
  return true;
}

function submitPath() {
  if (state.path.length < 2) {
    setMessage('game-message', '路线至少需要两格。', 'error');
    return;
  }
  const edges = [];
  for (let i = 1; i < state.path.length; i++) edges.push([state.path[i - 1], state.path[i]]);
  let sent = 0;
  for (const [from, to] of edges) {
    if (!trySendMove(from, to, true)) break;
    sent++;
  }
  state.path = state.selected === null ? [] : [state.selected];
  renderAll();
  setMessage('game-message', `已提交 ${sent} 步，等待逐回合结算。`, sent ? 'ok' : 'error');
}

function toggleHalf() {
  state.half = !state.half;
  renderAll();
}

function togglePath() {
  state.pathMode = !state.pathMode;
  if (state.pathMode) {
    if (state.selected !== null && (state.terrain[state.selected] === state.myIndex || state.pending.at(-1)?.to === state.selected)) state.path = [state.selected];
    else {
      state.path = [];
      setMessage('game-message', '先选择一个己方格作为路线起点。', 'error');
    }
  } else {
    state.path = [];
  }
  renderAll();
}

function onKeyDown(event) {
  if (SPECTATOR) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
  if (event.key === 'Escape') {
    state.selected = null;
    state.half = false;
    state.path = [];
    renderAll();
    return;
  }
  if (event.key.toLowerCase() === 'h') {
    if (state.phase === 'playing' && !event.repeat) toggleHalf();
    return;
  }
  if (event.key.toLowerCase() === 'q') {
    if (state.phase === 'playing') $('clear-queue').click();
    return;
  }
  const directions = {
    arrowup: [0, -1], w: [0, -1],
    arrowdown: [0, 1], s: [0, 1],
    arrowleft: [-1, 0], a: [-1, 0],
    arrowright: [1, 0], d: [1, 0],
  };
  const direction = directions[event.key.toLowerCase()];
  if (!direction) return;
  event.preventDefault();
  if (state.phase !== 'playing') return;
  if (state.selected === null) {
    const general = state.generals[state.myIndex];
    state.selected = Number.isInteger(general) && general >= 0 ? general : Math.floor((state.width * state.height) / 2);
    renderAll();
    return;
  }
  const x = state.selected % state.width;
  const y = Math.floor(state.selected / state.width);
  const nx = x + direction[0];
  const ny = y + direction[1];
  if (nx < 0 || ny < 0 || nx >= state.width || ny >= state.height) return;
  const target = ny * state.width + nx;
  if (state.pathMode) {
    onTileClick(target);
    return;
  }
  if (isAdjacent(state.selected, target)) {
    trySendMove(state.selected, target);
    renderAll();
    return;
  }
  state.selected = target;
  renderAll();
}

function endGame(kind, data, final) {
  if (state.leaving) return;
  if (state.phase !== 'playing' && state.phase !== 'ended') return;
  invalidateEditor('ended');
  state.phase = 'ended';
  disableEditorButton();
  state.ended = true;
  state.pending = [];
  state.path = [];
  const previous = state.result;
  state.result = {
    kind,
    final: final === true || previous?.final === true,
    killer: data?.killer ?? null,
    surrendered: data?.surrendered === true,
    reason: data?.reason ?? null,
    winnerName: data?.winnerName ?? null,
  };
  if (data?.replay_id) state.replayId = data.replay_id;
  if (Number.isInteger(data?.owner)) state.ownerIndex = data.owner;
  if (Number.isInteger(data?.turn)) state.turn = data.turn;
  showOnly('game-panel');
  $('result-panel').classList.remove('hidden');
  renderResult();
  renderStatus();
  renderArrows();
}

function renderResult() {
  $('history-button').disabled = false;
  const result = state.result;
  if (!result) return;
  const titles = { won: '胜利', lost: '失败', aborted: '对局中止' };
  $('result-title').textContent = titles[result.kind] ?? '对局结束';
  let detail = `第 ${state.turn} 回合`;
  if (result.kind === 'lost') {
    if (result.surrendered) detail += ' · 你已离开对局';
    else if (Number.isInteger(result.killer) && state.usernames[result.killer]) detail += ` · 被 ${state.usernames[result.killer]} 淘汰`;
    else detail += ' · 你已被淘汰';
    if (!result.final) detail += '；对局仍在进行';
  } else if (result.kind === 'won') {
    detail += state.matchKind === 'team' ? ' · 你的队伍获胜' : ' · 你是最后的存活玩家';
  } else if (result.kind === 'aborted') {
    const reasons = {
      '1000_ticks_without_effective_moves': '连续 1000 回合没有有效移动',
      no_active_players: '没有仍在场的玩家',
    };
    detail += ` · ${reasons[result.reason] ?? result.reason ?? '对局中止'}`;
  }
  $('result-detail').textContent = detail;
  const isHost = state.myIndex === state.ownerIndex;
  $('reset-button').classList.toggle('hidden', !(result.final && isHost));
  $('replay-button').classList.toggle('hidden', !result.final || !state.replayId);
  $('reset-button').disabled = !result.final;
  if (result.final && !isHost) setMessage('result-message', '等待房主重开或离开房间。');
  else setMessage('result-message', result.final ? '' : '你可以离开房间；其他玩家仍在进行。');
}

async function requestReset() {
  invalidateEditor('reset');
  const button = $('reset-button');
  const requestEpoch = state.joinEpoch;
  button.disabled = true;
  try {
    const data = await postJson(`/api/rooms/${encodeURIComponent(ROOM)}/reset`, { privateId: state.privateId });
    if (state.joinEpoch !== requestEpoch) return;
    const version = Number.isInteger(data?.lobbyVersion)
      ? data.lobbyVersion
      : (Number.isInteger(data?.lobby?.lobbyRevision) ? data.lobby.lobbyRevision : null);
    const roomNumber = Number.isInteger(data?.roomNumber)
      ? data.roomNumber
      : (Number.isInteger(data?.room?.roomNumber) ? data.room.roomNumber : null);
    if (data?.lobby) {
      if (applyLobbyReset(data.lobby, version, roomNumber)) return;
      if (state.phase === 'lobby') {
        setMessage('lobby-message', '房间已重开。', 'ok');
        renderLobby();
        return;
      }
      if (state.phase === 'ended') {
        if (version !== null && version <= state.resetAppliedVersion) {
          button.disabled = false;
          return;
        }
        setMessage('result-message', '重开已受理，正在进入大厅...', 'ok');
      }
      return;
    }
    if (state.phase === 'lobby') {
      setMessage('lobby-message', '房间已重开。', 'ok');
      renderLobby();
      return;
    }
    if (state.phase === 'ended') setMessage('result-message', '重开已受理，正在进入大厅...', 'ok');
  } catch (error) {
    if (state.joinEpoch !== requestEpoch) return;
    button.disabled = false;
    setMessage('result-message', String(error.message ?? error), 'error');
  }
}

async function openReplay() {
  return loadReplay(state.replayId, 'result');
}

function replayFrameIndex() {
  const replay = state.replay;
  if (!replay) return null;
  return replay.fromFrame + state.replayIndex;
}

async function continueFromReplay() {
  const replay = state.replay;
  const frameIndex = replayFrameIndex();
  if (!replay || !Number.isSafeInteger(frameIndex)) return;
  const button = $('replay-branch');
  button.disabled = true;
  setBranchLink(null);
  setMessage('replay-message', '正在从当前帧创建分支...', '');
  try {
    const data = await postJson(`/api/replays/${encodeURIComponent(replay.id)}/branch`, {
      privateId: state.privateId,
      frameIndex,
    });
    if (!data || typeof data.room !== 'string' || typeof data.url !== 'string') throw new Error('服务器没有返回分支房间');
    const target = new URL(data.url, location.href).href;
    setBranchLink(target);
    try { sessionStorage.setItem('generals.branchRoom', data.room); } catch { /* storage unavailable */ }
    setMessage('replay-message', '分支房间已创建，正在离开当前房间并前往；若浏览器未跳转，请点击“打开分支房间”。', 'ok');
    state.pendingBranchUrl = target;
    leaveCurrent();
  } catch (error) {
    button.disabled = false;
    setBranchLink(null);
    setMessage('replay-message', String(error.message ?? error), 'error');
  }
}

async function loadReplay(id, returnTo, fromFrame = 0) {
  if (!id) return;
  invalidateEditor('replay');
  try {
    const data = await postJson(`/api/replays/${encodeURIComponent(id)}`, { privateId: state.privateId, fromFrame, maxFrames: 250 });
    state.replay = data;
    state.replayReturn = returnTo;
    state.replayIndex = 0;
    setBranchLink(null);
    showOnly('replay-panel');
    renderReplayFrame();
  } catch (error) {
    for (const target of ['result-message', 'archive-message', 'replay-message']) setMessage(target, String(error.message ?? error), 'error');
  }
}

async function openHistory() {
  if (state.phase === 'playing') return;
  invalidateEditor('history');
  showOnly('archive-panel'); $('archive-list').replaceChildren();
  try {
    const data = await postJson('/api/replays', { privateId: state.privateId });
    for (const item of data.replays) {
      const button = document.createElement('button');
      button.textContent = `${item.room} · ${new Date(item.createdAt).toLocaleString()} · ${item.result.turn} 回合`;
      button.addEventListener('click', () => loadReplay(item.id, 'archive'));
      $('archive-list').append(button);
    }
    setMessage('archive-message', data.replays.length ? '' : '没有当前身份可读取的已结束对局。');
  } catch (error) { setMessage('archive-message', String(error.message ?? error), 'error'); }
}

async function moveReplay(delta) {
  const replay = state.replay;
  if (!replay) return;
  const next = replay.fromFrame + state.replayIndex + delta;
  if (next < 0 || next >= replay.totalFrames) return;
  if (next >= replay.fromFrame && next < replay.fromFrame + replay.frames.length) {
    state.replayIndex += delta; renderReplayFrame();
  } else await loadReplay(replay.id, state.replayReturn, next);
}

async function downloadAnalysis() {
  if (!state.replay) return;
  try {
    const records = []; let offset = 0;
    do {
      const page = await postJson(`/api/replays/${encodeURIComponent(state.replay.id)}/analysis`, { privateId: state.privateId, offset });
      records.push(...page.records); offset = page.nextOffset;
    } while (offset !== null);
    const url = URL.createObjectURL(new Blob([records.map((record) => JSON.stringify(record)).join('\n') + '\n'], { type: 'application/x-ndjson' }));
    const link = document.createElement('a'); link.href = url; link.download = `${state.replay.id}-actions.jsonl`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { setMessage('replay-message', String(error.message ?? error), 'error'); }
}

function renderReplayFrame() {
  const replay = state.replay;
  if (!replay || !Array.isArray(replay.frames) || replay.frames.length === 0) return;
  state.replayIndex = Math.max(0, Math.min(state.replayIndex, replay.frames.length - 1));
  const frame = replay.frames[state.replayIndex];
  state.replayCells = buildBoardInto($('replay-board'), frame.width, frame.height, state.replayCells);
  for (let i = 0; i < state.replayCells.length; i++) {
    renderCell(state.replayCells[i], frame, i, replay.playerIndex, null, [], []);
  }
  const index = replay.fromFrame + state.replayIndex;
  const branchLabel = replay.branch ? ` · 分支自第 ${replay.branch.turn} 回合` : '';
  $('replay-status').textContent = `${replay.room} · 共 ${replay.totalFrames} 帧${replay.truncated ? ' · 记录截断' : ''}${branchLabel}`;
  $('replay-turn').textContent = `第 ${frame.turn} 回合（${index + 1}/${replay.totalFrames}）`;
  $('replay-frame-input').max = replay.totalFrames; $('replay-frame-input').value = index + 1;
  $('replay-prev').disabled = index === 0;
  $('replay-next').disabled = index >= replay.totalFrames - 1;
  $('replay-branch').disabled = false;
  $('replay-branch-hint').textContent = `从此处继续将创建一个独立房间；当前选中第 ${frame.turn} 回合、第 ${index + 1}/${replay.totalFrames} 帧。`;
}

function buildBoardInto(board, width, height, existing) {
  if (existing && board.dataset.dimensions === `${width}x${height}` && board.childElementCount === width * height) return existing;
  board.replaceChildren();
  board.style.gridTemplateColumns = `repeat(${width}, var(--cell-size))`;
  board.style.gridTemplateRows = `repeat(${height}, var(--cell-size))`;
  board.dataset.dimensions = `${width}x${height}`;
  const cells = [];
  for (let i = 0; i < width * height; i++) {
    const cell = document.createElement('div');
    cell.className = 'tile';
    const army = document.createElement('span');
    army.className = 'army';
    const mark = document.createElement('span');
    mark.className = 'mark';
    cell.append(army, mark);
    board.append(cell);
    cells.push(cell);
  }
  return cells;
}

function closeReplay() {
  state.replay = null;
  state.replayCells = null;
  setBranchLink(null);
  if (state.replayReturn === 'archive') { void openHistory(); return; }
  showOnly('game-panel');
  $('result-panel').classList.remove('hidden');
  renderResult();
}

// Events and controls.
$('join-button').addEventListener('click', join);
$('name-input').addEventListener('keydown', (event) => { if (event.key === 'Enter') join(); });
$('ready-button').addEventListener('click', () => {
  if (state.myIndex === null) return;
  const isReady = Array.isArray(state.lobby?.numForce) && state.lobby.numForce.includes(state.myIndex);
  send('set_force_start', ROOM, !isReady);
});
$('save-settings').addEventListener('click', saveSettings);
$('load-scenario').addEventListener('click', () => {
  const preset = $('scenario-select').value;
  if (preset) void setScenario({ preset });
});
$('clear-scenario').addEventListener('click', () => { void setScenario({ scenario: null }); });
$('open-editor').addEventListener('click', () => {
  if (SPECTATOR || state.phase !== 'lobby' || state.leaving) return;
  if (state.myIndex === null || state.myIndex !== state.ownerIndex) return;
  if ($('open-editor').dataset.canEdit !== 'true' || $('open-editor').disabled) return;
  setMessage('lobby-message', '正在读取当前初始地图…');
  dispatchEditorEvent('generals:editor-request', { room: ROOM, privateId: state.privateId });
});
$('export-scenario').addEventListener('click', exportScenario);
$('import-scenario').addEventListener('click', () => $('scenario-file').click());
$('scenario-file').addEventListener('change', async () => {
  const file = $('scenario-file').files[0];
  if (!file) return;
  try {
    if (file.size > 512 * 1024) throw new Error('场景文件不能超过 512 KiB');
    await setScenario({ scenario: JSON.parse(await file.text()) });
  } catch (error) { setMessage('lobby-message', String(error.message ?? error), 'error'); }
  $('scenario-file').value = '';
});
$('random-seed').addEventListener('click', () => {
  const value = crypto.getRandomValues(new Uint32Array(1))[0] % 2_147_483_646 + 1;
  $('seed-input').value = String(value);
  state.settingsDirty = true;
});
for (const id of ['teams-input', 'players-select', 'seed-input', 'tick-input', 'width-input', 'height-input', 'map-size-auto', 'mode-select', 'terrain-lookouts', 'terrain-observatories', 'terrain-swamps', 'terrain-deserts']) {
  $(id).addEventListener('input', () => { state.settingsDirty = true; });
}
$('mode-select').addEventListener('change', renderLobby);
for (const id of ['players-select', 'map-size-auto']) {
  $(id).addEventListener('change', () => {
    state.settingsDirty = true;
    if ($('map-size-auto').checked) {
      const side = defaultMapSide(Number($('players-select').value) || 2);
      $('width-input').value = $('height-input').value = String(side);
    }
    renderLobby();
  });
}
$('rename-button').addEventListener('click', rename);
$('leave-lobby').addEventListener('click', leaveCurrent);
$('leave-game').addEventListener('click', leaveCurrent);
$('leave-result').addEventListener('click', leaveCurrent);
$('half-button').addEventListener('click', toggleHalf);
$('path-button').addEventListener('click', togglePath);
$('submit-path').addEventListener('click', submitPath);
$('clear-path').addEventListener('click', () => {
  state.path = [];
  renderAll();
});
$('clear-queue').addEventListener('click', () => {
  if (!send('clear_moves')) return;
  state.pending = [];
  state.path = [];
  state.selected = null;
  state.half = false;
  setMessage('game-message', '已请求清空待处理队列。', 'ok');
  renderAll();
});
$('reset-button').addEventListener('click', requestReset);
$('replay-button').addEventListener('click', openReplay);
$('pause-game').addEventListener('click', () => controlGame(state.control.paused ? 'resume' : 'pause'));
$('step-game').addEventListener('click', () => controlGame('step'));
$('set-live-speed').addEventListener('click', () => controlGame('speed'));
$('replay-prev').addEventListener('click', () => moveReplay(-1));
$('replay-next').addEventListener('click', () => moveReplay(1));
$('replay-seek').addEventListener('click', () => {
  const index = Number($('replay-frame-input').value) - 1;
  if (Number.isSafeInteger(index) && index >= 0 && index < (state.replay?.totalFrames ?? 0)) void loadReplay(state.replay.id, state.replayReturn, index);
});
$('replay-analysis').addEventListener('click', downloadAnalysis);
$('replay-branch').addEventListener('click', continueFromReplay);
$('history-button').addEventListener('click', openHistory);
$('archive-close').addEventListener('click', () => showOnly(state.phase === 'join' ? 'join-panel' : state.phase === 'lobby' ? 'lobby-panel' : 'result-panel'));
$('replay-close').addEventListener('click', closeReplay);
document.addEventListener('generals:editor-applied', (event) => {
  const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
  const room = detail.room;
  if (!room || room.room !== ROOM || state.phase !== 'lobby' || !state.lobby) return;
  state.settingsDirty = false;
  if (Array.isArray(state.lobby.numForce)) state.lobby.numForce = [];
  syncRoomSettings(room);
  setMessage('lobby-message', '地图已应用到房间，准备票已清空。', 'ok');
});
document.addEventListener('generals:editor-closed', (event) => {
  if (state.phase !== 'lobby') return;
  if (event.detail?.reason === 'cancel') setMessage('lobby-message', '已关闭地图编辑器；房间没有修改。', 'ok');
});
document.addEventListener('generals:editor-error', (event) => {
  if (state.leaving) return;
  const message = String(event.detail?.message ?? '地图编辑器不可用');
  if (state.phase === 'lobby') setMessage('lobby-message', message, 'error');
  else if (state.phase === 'join') setMessage('join-message', message, 'error');
});
document.addEventListener('generals:editor-notice', (event) => {
  const message = String(event.detail?.message ?? '');
  if (state.phase === 'lobby' && message) setMessage('lobby-message', message);
});
window.addEventListener('keydown', onKeyDown);
window.addEventListener('resize', fitBoard);
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(fitBoard).observe($('board-viewport'));
for (const [id, factor] of [['zoom-in', 1.2], ['zoom-out', 1 / 1.2], ['fit-board', 0]]) {
  $(id).addEventListener('click', () => { state.zoom = factor ? Math.max(.25, Math.min(4, state.zoom * factor)) : 1; fitBoard(); });
}

if (SPECTATOR) {
  $('history-button').classList.add('hidden');
  $('open-editor').classList.add('hidden');
  $('open-editor').disabled = true;
  document.body.classList.add('spectator');
  $('viewpoint-control').classList.remove('hidden');
  $('viewer-hint').classList.remove('hidden');
  $('viewpoint').addEventListener('change', () => {
    state.viewPlayer = Number($('viewpoint').value);
    state.viewGame = null;
    const url = new URL(location.href);
    url.searchParams.set('player', String(state.viewPlayer));
    history.replaceState(null, '', url);
  });
  void pollViewer();
} else {
  void loadScenarioPresets();
  let branchClaim = false;
  let sessionRoom = null;
  try {
    sessionRoom = sessionStorage.getItem('generals.sessionRoom');
    branchClaim = sessionStorage.getItem('generals.branchRoom') === ROOM;
    if (branchClaim) sessionStorage.removeItem('generals.branchRoom');
  } catch { /* storage unavailable */ }
  if (branchClaim) {
    if (state.name) {
      $('name-input').value = state.name;
      join();
    } else {
      showJoin('分支房间已为你保留存活席位；输入显示名后继续。', 'ok');
      $('name-input').focus();
    }
  } else if (state.name && sessionRoom === ROOM) {
    state.phase = 'lobby';
    state.resumeRequested = true;
    state.reconnecting = true;
    setConnection('正在恢复会话...');
    connect(true);
  }
}

async function pollViewer() {
  try {
    const response = await fetch(`/api/rooms/${encodeURIComponent(ROOM)}/view?player=${state.viewPlayer}`);
    if (!response.ok) throw new Error(response.status === 404 ? '等待创建房间' : '展示画面不可用');
    const data = await response.json();
    if (data.playerIndex !== state.viewPlayer) { setTimeout(pollViewer, 0); return; }
    if (data.control) applyControlState(data.control);
    const selector = $('viewpoint');
    if (JSON.stringify(data.players) !== selector.dataset.players) {
      selector.dataset.players = JSON.stringify(data.players);
      selector.replaceChildren(...data.players.map((player) => {
        const option = document.createElement('option');
        option.value = String(player.index);
        option.textContent = player.name;
        return option;
      }));
    }
    selector.value = String(state.viewPlayer);
    state.ready = true;
    setConnection('展示画面 · 实时', 'ok');
    if (data.frame) {
      if (state.viewGame !== data.gameId) {
        startGame({ ...data.frame, playerIndex: state.viewPlayer, usernames: data.players.map((player) => player.name) });
        state.viewGame = data.gameId;
      }
      const frame = data.frame;
      applyUpdate({ ...frame, map_diff: [0, 2 + frame.armies.length * 2, frame.width, frame.height, ...frame.armies, ...frame.terrain], cities_diff: [0, frame.cities.length, ...frame.cities] });
      state.pending = data.queuedMoves;
      state.selected = data.selected;
      state.half = data.queuedMoves.at(-1)?.half ?? false;
      renderAll();
      $('phase-label').textContent = data.phase === 'playing' ? '对局中' : '已结束';
      $('player-label').textContent = `视角：${data.players[state.viewPlayer]?.name || state.viewPlayer}`;
      setMessage('game-message', '');
    } else {
      state.viewGame = null;
      showOnly('game-panel');
      $('board').replaceChildren();
      $('arrows').querySelectorAll('line, text.half-label').forEach((line) => line.remove());
      state.cells = null;
      $('scores').replaceChildren();
      $('phase-label').textContent = '等待开局';
      $('turn-label').textContent = '—';
      $('player-label').textContent = '';
      $('queue-count').textContent = '待处理 0 步';
    }
  } catch (error) {
    showOnly('game-panel');
    setConnection('展示画面 · 重连中', 'error');
    setMessage('game-message', String(error.message ?? error), 'error');
  }
  setTimeout(pollViewer, 100);
}
