import { describe, expect, test } from 'bun:test';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps, NODE_MULTICALL_BINARY } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

/**
 * A node that ran the previous suite is updated by this suite's installer.
 *
 * The installer is the candidate's own code: it reads the profile the previous suite
 * wrote before it compiles or switches anything, so a profile it cannot read stops the
 * update with the node untouched.
 */
const tempRoot = temporaryRoots();
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});
const packageRoot = path.resolve(import.meta.dir, '../..');

async function installedNode() {
  const targetRoot = await tempRoot('devkit-previous-suite-');
  await installHostApps({ packageRoot, targetRoot, nodeId: 'node-delta', buildBinary });
  return { targetRoot, paths: hostAppsPlatformPaths({ platform: 'linux', targetRoot }) };
}

/** Every entry under the root with its kind, link target and content, to compare two moments. */
async function snapshot(root: string): Promise<string[]> {
  const lines: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const entry = path.join(directory, name);
      const metadata = await lstat(entry);
      const relative = path.relative(root, entry);
      if (metadata.isSymbolicLink())
        lines.push(`${relative} -> ${await readlink(entry)}`);
      else if (metadata.isDirectory()) {
        lines.push(`${relative}/`);
        await visit(entry);
      } else if (name.endsWith('.lock')) {
        /* A lock file is a trace of its last taker; the install takes it, so its bytes move. */
        lines.push(relative);
      } else {
        const bytes = new Uint8Array(await readFile(entry));
        lines.push(
          `${relative} ${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}`,
        );
      }
    }
  }
  await visit(root);
  return lines;
}

/** The profile shape of the previous suite: `observationEpochs[]` with `selector` and `bindingFile`. */
const PREVIOUS_EPOCH_ENTRY = {
  selector: 'deployment-0123456789abcdef01234567',
  bindingFile:
    '/var/lib/stitchdevkit/apps/observation-epoch-bindings/deployment-0123456789abcdef01234567/binding.json',
};

describe('a profile that still names what the previous suite had', () => {
  test('observationEpochs refuses the update before anything changes, names the key and the edit, and the edit clears it', async () => {
    const { targetRoot, paths } = await installedNode();
    const installed = JSON.parse(await readFile(paths.profileFile, 'utf8'));
    const withEpochs = `${JSON.stringify({ ...installed, observationEpochs: [PREVIOUS_EPOCH_ENTRY] }, null, 2)}\n`;
    await writeFile(paths.profileFile, withEpochs);
    const before = await snapshot(targetRoot);

    const refusal = await installHostApps({
      packageRoot,
      targetRoot,
      buildBinary,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(Error);
    const message = refusal instanceof Error ? refusal.message : '';
    expect(message).toContain('host-apps-installed-profile-unreadable');
    expect(message).toContain(paths.profileFile);
    expect(message).toContain('"observationEpochs" removed in 0.201.0');
    expect(message).toContain(
      'Delete that key from the profile and run devkit update again',
    );
    expect(await snapshot(targetRoot)).toEqual(before);
    expect(await readFile(paths.profileFile, 'utf8')).toBe(withEpochs);

    const { observationEpochs: _removed, ...edited } = JSON.parse(withEpochs);
    await writeFile(paths.profileFile, `${JSON.stringify(edited, null, 2)}\n`);
    const receipt = await installHostApps({ packageRoot, targetRoot, buildBinary });
    expect(receipt.profile.nodeId).toBe('node-delta');
    expect('observationEpochs' in receipt.profile).toBeFalse();
  }, 240_000);

  test('any other unknown key is refused too, without the removed-key text', async () => {
    const { targetRoot, paths } = await installedNode();
    const installed = JSON.parse(await readFile(paths.profileFile, 'utf8'));
    await writeFile(
      paths.profileFile,
      `${JSON.stringify({ ...installed, somethingNobodyDeclared: 1 }, null, 2)}\n`,
    );
    const refusal = await installHostApps({ packageRoot, targetRoot, buildBinary }).then(
      () => null,
      (error: unknown) => error,
    );
    const message = refusal instanceof Error ? refusal.message : '';
    expect(message).toContain('Unrecognized key: "somethingNobodyDeclared"');
    expect(message).toContain('Correct or delete the named field');
    expect(message).not.toContain('removed in 0.201.0');
  }, 240_000);
});

describe('what the previous suite installed on the node', () => {
  test('the updater removes its retired command links and leaves its units and binding directory to the operator', async () => {
    const { targetRoot, paths } = await installedNode();
    const previousVersion = path.join(paths.libraryRoot, '0.200.0');
    await mkdir(previousVersion, { recursive: true });
    const retired = ['devkit-observation-epochs', 'node-observation-epochs-read'];
    for (const command of retired) {
      await symlink(NODE_MULTICALL_BINARY, path.join(previousVersion, command));
      await symlink(
        path.join(previousVersion, command),
        path.join(paths.binRoot, command),
      );
    }
    /* A link into the library whose target is not the multicall binary is not the updater's. */
    await symlink('somewhere-else', path.join(previousVersion, 'not-a-node-command'));
    await symlink(
      path.join(previousVersion, 'not-a-node-command'),
      path.join(paths.binRoot, 'not-a-node-command'),
    );
    await symlink('/usr/bin/true', path.join(paths.binRoot, 'foreign-tool'));

    /* What the epoch module also left: executor units and the binding directory. */
    const unitStem = `observation-${'ab'.repeat(12)}`;
    const units = path.join(targetRoot, 'etc/systemd/system');
    await mkdir(units, { recursive: true });
    await writeFile(path.join(units, `${unitStem}.service`), '[Service]\n');
    await writeFile(path.join(units, `${unitStem}.timer`), '[Timer]\n');
    const bindingFile = path.join(
      paths.stateRoot,
      'observation-epoch-bindings/deployment-0123456789abcdef01234567/binding.json',
    );
    await mkdir(path.dirname(bindingFile), { recursive: true });
    await writeFile(bindingFile, '{}\n');

    await installHostApps({ packageRoot, targetRoot, buildBinary });

    for (const command of retired)
      expect(await lstat(path.join(paths.binRoot, command)).catch(() => null)).toBeNull();
    expect(
      (await lstat(path.join(paths.binRoot, 'not-a-node-command'))).isSymbolicLink(),
    ).toBeTrue();
    expect(await readlink(path.join(paths.binRoot, 'foreign-tool'))).toBe(
      '/usr/bin/true',
    );
    for (const left of [
      path.join(units, `${unitStem}.service`),
      path.join(units, `${unitStem}.timer`),
      bindingFile,
    ])
      expect(await Bun.file(left).exists()).toBeTrue();
  }, 240_000);
});
