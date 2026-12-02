import { expect, test } from 'bun:test';
import { interpretChannel, readChannels } from '../scripts/status-channel.ts';

const current = { channel: 'stable', version: '1.2.3', revision: 7 };
test('interpretChannel formats a valid channel snapshot and marks invalid or missing ones unknown', () => {
  expect(interpretChannel('channel', current)).toEqual({
    subject: 'channel',
    state: 'ok',
    detail: 'stable 1.2.3, revision 7',
  });
  for (const invalid of [
    null,
    undefined,
    { version: '1.2.3' },
    { ...current, channel: '' },
    { ...current, version: 'not-a-version' },
    { ...current, revision: -1 },
  ]) {
    expect(interpretChannel('channel', invalid)).toEqual({
      subject: 'channel',
      state: 'unknown',
      detail: 'channel unreadable or invalid',
    });
  }
});

test('the reader reads the publisher channel and observes the publisher node', async () => {
  const calls: string[][] = [];
  const result = await readChannels(async (argv) => {
    calls.push([...argv]);
    const file = argv.at(-1) ?? '';
    const value = file.endsWith('release-owner.json')
      ? { originRoot: '/origin', channel: 'preview' }
      : { ...current, channel: 'preview', revision: 7 };
    return { code: 0, out: JSON.stringify(value) };
  });
  expect(result.published).toBe('1.2.3');
  expect(result.lines.map((line) => line.state)).toEqual(['ok']);
  expect(calls.some((argv) => argv.at(-1) === '/origin/channels/preview.json')).toBe(
    true,
  );
  expect(result.nodes.map((node) => node.label)).toEqual(['publisher']);
});

test('unreadable, malformed and mismatched channel data never crash or become green', async () => {
  for (const response of [
    { code: 1, out: '' },
    { code: 0, out: '{' },
    { code: 0, out: '{}' },
  ]) {
    const result = await readChannels(async () => response);
    expect(result.published).toBeNull();
    expect(result.lines.every((line) => line.state === 'unknown')).toBe(true);
  }
  const mismatched = await readChannels(async (argv) => {
    const file = argv.at(-1) ?? '';
    const value = file.endsWith('release-owner.json')
      ? { originRoot: '/origin', channel: 'preview' }
      : { ...current, channel: 'stable' };
    return { code: 0, out: JSON.stringify(value) };
  });
  expect(mismatched.published).toBeNull();
  expect(mismatched.lines).toEqual([
    { subject: 'channel', state: 'unknown', detail: 'channel unreadable or invalid' },
  ]);
});
