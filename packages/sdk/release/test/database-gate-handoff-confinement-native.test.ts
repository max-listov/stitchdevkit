import { expect } from 'bun:test';
import { chmod, chown, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { RELEASE_GATE_HANDOFF_DIR_ENV } from '../../src/release-gate-handoff.ts';
import { CANDIDATE_GATE_HANDOFF_DIRECTORY } from '../src/contract/environment.ts';
import { adoptDeploymentAccess } from '../src/engine/deployment-access.ts';
import { resolvePosixOwner } from '../src/system/os-identity.ts';

/*
 * Native systemd confinement proof for the database-gate -> activation handoff directory:
 * an unprivileged service running under ProtectSystem=strict with ReadWritePaths=<stateRoot>
 * reads its revision-bound handoff artifact, is refused writes into the handoff directory,
 * and cannot cross into candidate-state.
 */

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemd-run')),
);
const tempRoot = temporaryRoots();

nativeTest(
  'confined unprivileged systemd service reads candidate-handoff read-only and cannot write to it or read candidate-state',
  async () => {
    /* Directly under /tmp so nobody:nogroup can traverse into the runtime root barrier. */
    const outer = await tempRoot.under('/tmp', 'devkit-unprivileged-');
    await chmod(outer, 0o755);
    const runtimeRoot = path.join(outer, 'app');
    const stateRoot = path.join(runtimeRoot, 'state');
    const sha = 'a'.repeat(40);
    const handoffDir = path.join(runtimeRoot, CANDIDATE_GATE_HANDOFF_DIRECTORY, sha);
    const siteDir = path.join(handoffDir, 'site');
    const artifactFile = path.join(siteDir, 'index.html');
    const gateStateDir = path.join(runtimeRoot, 'candidate-state', sha);
    const gateScratchFile = path.join(gateStateDir, 'scratch.txt');

    await mkdirExactMode(runtimeRoot, { mode: 0o750, recursive: true });
    await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
    await mkdirExactMode(siteDir, { mode: 0o750, recursive: true });
    await writeFileExactMode(artifactFile, 'built-by-database-gate', { mode: 0o600 });
    await mkdirExactMode(gateStateDir, { mode: 0o750, recursive: true });
    await writeFileExactMode(gateScratchFile, 'gate-only-scratch', { mode: 0o600 });

    const owner = await resolvePosixOwner('nobody', 'nogroup');
    await adoptDeploymentAccess(runtimeRoot, owner.gid, []);
    const writableStateSubdir = path.join(stateRoot, 'app-data');
    await mkdirExactMode(writableStateSubdir, { mode: 0o750, recursive: true });
    await chown(writableStateSubdir, owner.uid, owner.gid);
    const stateMarker = path.join(writableStateSubdir, 'ok.txt');

    const probeScript = [
      'set -eu',
      `payload=$(cat "$${RELEASE_GATE_HANDOFF_DIR_ENV}/site/index.html")`,
      `if (echo bad > "$${RELEASE_GATE_HANDOFF_DIR_ENV}/site/tamper.txt") 2>/dev/null; then write_result="ALLOWED"; else write_result="REFUSED"; fi`,
      'if (cat "$PROBE_SCRATCH") 2>/dev/null; then scratch_result="ALLOWED"; else scratch_result="REFUSED"; fi',
      'printf "state-writable" > "$PROBE_STATE_MARKER"',
      'printf "%s|%s|%s\n" "$payload" "$write_result" "$scratch_result"',
    ].join('\n');

    const output = await requireProcess(
      [
        'systemd-run',
        '--quiet',
        '--collect',
        '--wait',
        '--pipe',
        '--property=User=nobody',
        '--property=Group=nogroup',
        '--property=ProtectSystem=strict',
        `--property=ReadWritePaths=${stateRoot}`,
        `--property=Environment=${RELEASE_GATE_HANDOFF_DIR_ENV}=${handoffDir}`,
        `--property=Environment=PROBE_SCRATCH=${gateScratchFile}`,
        `--property=Environment=PROBE_STATE_MARKER=${stateMarker}`,
        '/bin/sh',
        '-c',
        probeScript,
      ],
      '/',
    );

    expect(output.trim()).toBe('built-by-database-gate|REFUSED|REFUSED');
    expect(await readFile(stateMarker, 'utf8')).toBe('state-writable');
  },
  60_000,
);
