import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { ProductBriefStatusSchema } from 'stitchkit/products';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import packageMetadata from '../../package.json' with { type: 'json' };
import { runDevkitCli } from '../src/devkit-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { holdNodeSurface } from '../src/node/update/hold.ts';

const roots = temporaryRoots();

/** `devkit status --brief --json` of a node living under `targetRoot`. */
async function brief(targetRoot: string) {
  let out = '';
  const code = await runDevkitCli({
    args: ['status', '--brief', '--json'],
    env: { CI: '1' },
    location: { platform: 'linux', targetRoot },
    stdout: (text) => {
      out += text;
    },
    stderr: () => undefined,
  });
  expect(code).toBe(0);
  expect(out.trimEnd()).not.toContain('\n');
  return ProductBriefStatusSchema.parse(JSON.parse(out));
}

describe('devkit status --brief --json', () => {
  test('a machine that is no node answers all the same', async () => {
    expect(await brief(await roots('brief-status-'))).toEqual({
      tool: 'stitchdevkit',
      version: packageMetadata.version,
      daemonVersion: null,
      configured: false,
      daemonState: 'unconfigured',
      update: null,
    });
  });

  test('a node says whether its services listen, and what its updates are held at', async () => {
    const root = await roots.shortRoot('brief-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: root });
    await mkdir(paths.stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(paths.libraryRoot, { recursive: true });
    await symlink('versions/0.300.0', path.join(paths.libraryRoot, 'current'));
    expect(await brief(root)).toMatchObject({
      daemonVersion: '0.300.0',
      daemonState: 'stopped',
    });
    await mkdir(path.dirname(paths.residentReadSocket), { recursive: true });
    const server = createServer((connection) => connection.destroy());
    await once(server.listen(paths.residentReadSocket), 'listening');
    expect((await brief(root)).daemonState).toBe('running');
    server.close();
    await once(server, 'close');
    expect((await brief(root)).daemonState).toBe('stopped');

    await holdNodeSurface({
      stateRoot: paths.stateRoot,
      reason: 'a repair is under way',
      version: '0.300.0',
    });
    expect((await brief(root)).update).toEqual({
      maxVersion: '0.300.0',
      reason: 'a repair is under way',
    });
    /* Damaged state is `devkit status`'s to name; the brief answer still comes. */
    await writeFile(path.join(paths.stateRoot, 'surface-hold.json'), 'not json');
    expect((await brief(root)).update).toBeNull();
  });
});
