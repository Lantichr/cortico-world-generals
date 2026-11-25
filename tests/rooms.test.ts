import { describe, expect, it } from 'vitest';
import { GENERALS_DEFAULTS } from '../src/config.ts';
import { parseRoom, roomUrl } from '../src/rooms.ts';

const local = 'ws://127.0.0.1:19009/socket.io/?EIO=4&transport=websocket';

describe('room names and human links', () => {
  it('normalizes names and encoded links for the configured server', () => {
    for (const server of [GENERALS_DEFAULTS.serverUrl, local, 'wss://game.example/socket.io/']) {
      const link = roomUrl(server, 'fixture room');
      expect(parseRoom(' fixture room ', server)).toBe('fixture room');
      expect(parseRoom(` ${link} `, server)).toBe('fixture room');
      expect(parseRoom(`${link}/?source=invite#lobby`, server)).toBe('fixture room');
    }
    expect(roomUrl(GENERALS_DEFAULTS.serverUrl, 'fixture')).toBe('https://bot.generals.io/games/fixture');
  });

  it.each([
    'https://generals.io/games/fixture', 'http://bot.generals.io/games/fixture',
    'https://bot.generals.io.example/games/fixture', 'https://person@bot.generals.io/games/fixture',
    'javascript:alert(1)', 'https://bot.generals.io/replays/fixture',
    'https://bot.generals.io/games/', 'https://bot.generals.io/games/a/b',
    'https://bot.generals.io/games/%2f', 'https://bot.generals.io/games/%5c',
    'https://bot.generals.io/games/%00', 'https://bot.generals.io/games/%20',
    'https://bot.generals.io/games/%zz', 'https://bot.generals.io/games/a%3fb',
    '//bot.generals.io/games/fixture', 'fixture\nroom', '',
  ])('rejects incompatible or malformed input %s', value => {
    expect(() => parseRoom(value, GENERALS_DEFAULTS.serverUrl)).toThrow();
  });

  it('requires local links to match the configured origin and port', () => {
    expect(() => parseRoom('http://localhost:19009/games/fixture', local)).toThrow('127.0.0.1:19009');
    expect(() => parseRoom('http://127.0.0.1:19010/games/fixture', local)).toThrow('127.0.0.1:19009');
    expect(() => parseRoom(12, local)).toThrow('room must be nonempty');
  });
});
