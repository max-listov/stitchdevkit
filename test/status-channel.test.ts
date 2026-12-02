import { expect, test } from 'bun:test';
import { interpretChannel, readChannels } from '../scripts/status-channel.ts';

/*
 * The channel is what DevKit published: the latest GitHub Release and npm's `latest`. A release
 * puts the same signed archive in both, so they agree; a release that stopped between them is the
 * one moment they differ, and that is the line worth reading.
 */
test('both places at one version are green, a difference is bad, and an unread place is unknown', () => {
  expect(interpretChannel({ github: '1.2.3', npm: '1.2.3' })).toEqual({
    subject: 'channel',
    state: 'ok',
    detail: '1.2.3 on GitHub Releases and npm',
  });
  expect(interpretChannel({ github: '1.2.4', npm: '1.2.3' })).toMatchObject({
    state: 'bad',
    detail: expect.stringContaining('GitHub Releases 1.2.4, npm 1.2.3'),
  });
  expect(interpretChannel({ github: null, npm: '1.2.3' })).toEqual({
    subject: 'channel',
    state: 'unknown',
    detail: 'GitHub Releases unreadable, npm 1.2.3',
  });
  expect(interpretChannel({ github: '1.2.3', npm: null })).toMatchObject({
    state: 'unknown',
  });
});

const github = (tagName: unknown) => async () => ({
  code: 0,
  out: JSON.stringify({ tagName }),
});

test('the reader asks GitHub for the latest release and the registry for latest, and names the publisher node', async () => {
  const calls: string[][] = [];
  const urls: string[] = [];
  const result = await readChannels(
    async (argv) => {
      calls.push([...argv]);
      return { code: 0, out: JSON.stringify({ tagName: 'v1.2.3' }) };
    },
    async (url) => {
      urls.push(url);
      return { version: '1.2.3' };
    },
  );
  expect(result.published).toBe('1.2.3');
  expect(result.lines.map((line) => line.state)).toEqual(['ok']);
  expect(calls).toEqual([
    ['gh', 'release', 'view', '--repo', 'max-listov/stitchdevkit', '--json', 'tagName'],
  ]);
  expect(urls).toEqual(['https://registry.npmjs.org/stitchdevkit/latest']);
  expect(result.nodes.map((node) => node.label)).toEqual(['publisher']);
});

test('an unreadable, malformed or disagreeing place never names a published version and never reads green', async () => {
  const npm = async () => ({ version: '1.2.3' });
  for (const run of [
    async () => ({ code: 1, out: '' }),
    async () => ({ code: 0, out: '{' }),
    github('1.2.3'),
    github(7),
  ]) {
    const result = await readChannels(run, npm);
    expect(result.published).toBeNull();
    expect(result.lines.map((line) => line.state)).toEqual(['unknown']);
  }
  for (const registry of [
    async () => null,
    async () => ({ version: 'not-a-version' }),
    async () => {
      throw new Error('the registry did not answer');
    },
  ]) {
    const result = await readChannels(github('v1.2.3'), registry);
    expect(result.published).toBeNull();
    expect(result.lines.map((line) => line.state)).toEqual(['unknown']);
  }
  const stopped = await readChannels(github('v1.2.4'), npm);
  expect(stopped.published).toBeNull();
  expect(stopped.lines.map((line) => line.state)).toEqual(['bad']);
});
