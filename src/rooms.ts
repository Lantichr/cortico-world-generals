/** Human room links follow the configured game server. */
export function roomUrl(serverUrl: string, room: string): string {
  const server = new URL(serverUrl);
  const host = server.hostname === 'botws.generals.io' ? 'bot.generals.io'
    : server.hostname === 'ws.generals.io' ? 'generals.io' : server.host;
  return `${server.protocol === 'wss:' ? 'https:' : 'http:'}//${host}/games/${encodeURIComponent(room)}`;
}

/** Links must belong to the configured server; only their room identifier is sent. */
export function parseRoom(value: unknown, serverUrl: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('room must be nonempty');
  const input = value.trim();
  let room = input;
  if (/^[a-z][a-z0-9+.-]*:/i.test(input)) {
    const expected = new URL(roomUrl(serverUrl, 'room'));
    let link: URL;
    try { link = new URL(input); }
    catch { throw new Error('Invalid room link'); }
    if (link.origin !== expected.origin || link.username || link.password) {
      throw new Error(`Room link must use ${expected.origin}/games/<room>`);
    }
    const match = /^\/games\/([^/]+)\/?$/.exec(link.pathname);
    if (!match) throw new Error('Room link must have the path /games/<room>');
    try { room = decodeURIComponent(match[1]); }
    catch { throw new Error('Invalid room link encoding'); }
  }
  if (!room.trim() || /[/\\?#\u0000-\u001f\u007f]/.test(room)) {
    throw new Error('Enter a room name or a full room link');
  }
  return room;
}
