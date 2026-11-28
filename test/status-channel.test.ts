import { expect, test } from 'bun:test';
import { interpretChannel, readChannels } from '../scripts/status-channel.ts';

const current = { channel: 'stable', version: '1.2.3', revision: 7 };
test('replicas compare channel, version and revision independently', () => {
  expect(interpretChannel('replica', current, current).state).toBe('ok');
  for (const changed of [{ channel: 'preview' }, { version: '1.2.2' }, { revision: 6 }]) {
    const line = interpretChannel('replica', { ...current, ...changed }, current);
    expect(line.state).toBe('bad');
    expect(line.detail).toContain('expected stable 1.2.3, revision 7');
  }
  expect(interpretChannel('replica', current, null).state).toBe('unknown');
  expect(interpretChannel('replica', { version: '1.2.3' }, current).state).toBe(
    'unknown',
  );
});

test('the reader compares local and remote replicas against the actual published channel', async () => {
  const calls: string[][] = [];
  const result = await readChannels(async (argv) => {
    calls.push([...argv]);
    const file = argv.at(-1) ?? '';
    const value = file.endsWith('release-owner.json')
      ? { originRoot: '/origin', channel: 'preview' }
      : file.endsWith('replicas.json')
        ? {
            replicas: [
              { label: 'local', originRoot: '/local' },
              { label: 'remote', host: 'example', originRoot: '/remote' },
            ],
          }
        : {
            ...current,
            channel: 'preview',
            revision: file.startsWith('/origin/') ? 7 : 6,
          };
    return { code: 0, out: JSON.stringify(value) };
  });
  expect(result.published).toBe('1.2.3');
  expect(result.lines.map((line) => line.state)).toEqual(['ok', 'bad', 'bad']);
  expect(
    calls.some(
      (argv) => argv[0] === 'ssh' && argv.at(-1)?.includes('/channels/preview.json'),
    ),
  ).toBe(true);
  /* The local replica goes through the same door as the remote one, without the hop. */
  expect(
    calls.some(
      (argv) => argv[0] === 'sh' && argv.at(-1) === "cat '/local/channels/preview.json'",
    ),
  ).toBe(true);
  expect(result.nodes.map((node) => node.label)).toEqual([
    'publisher',
    'local',
    'remote',
  ]);
});

test('unreadable and malformed channel data never crash or become green', async () => {
  for (const response of [
    { code: 1, out: '' },
    { code: 0, out: '{' },
    { code: 0, out: '{}' },
  ]) {
    const result = await readChannels(async () => response);
    expect(result.published).toBeNull();
    expect(result.lines.every((line) => line.state === 'unknown')).toBe(true);
  }
});
