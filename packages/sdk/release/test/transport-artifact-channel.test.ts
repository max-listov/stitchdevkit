import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from 'stitchdevkit';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { computeArtifactIdentity } from '../src/artifact/hermetic-artifact.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseArtifactManifest } from '../src/engine/release-artifact.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import {
  stageTransportArtifact,
  TRANSPORT_ARTIFACT_DIRECTORY,
  transportArtifactFiles,
} from '../src/transports/artifact-channel.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const identity = computeArtifactIdentity({
  release: computeReleaseIdentity({
    sha: 'c'.repeat(40),
    buildInputFingerprints: { lockfile: 'e'.repeat(64) },
  }),
  platform: process.platform,
  arch: process.arch,
  runtimeVersion: `bun-${Bun.version}`,
});

describe('the transport chooses what travels', () => {
  test('refuses to ship bytes that are only valid where they were built', async () => {
    const fixture = await createReleaseFixture();
    await prepareRelease(fixture.options);
    const artifactRoot = await tempRoot('devkit-transport-channel-');

    expect(
      await stageTransportArtifact({
        project: { buildMode: 'build-in-place' },
        artifactRoot,
        identity,
        gates: await executedGatesFor({
          project: fixture.options.project,
          releaseRoot: createReleaseLayout(fixture.options).releaseRoot,
          plan: fixture.options.plan,
        }),
      }),
    ).toMatchObject({
      status: 'refused',
      reason: 'artifact-channel-requires-portable-build',
    });
  }, 180_000);

  test('stages the built bytes inside the transport directory and names every file', async () => {
    const fixture = await createReleaseFixture();
    await prepareRelease(fixture.options);
    const artifactRoot = await tempRoot('devkit-transport-channel-');

    const staged = await stageTransportArtifact({
      project: { buildMode: 'portable-artifact' },
      artifactRoot,
      identity,
      gates: await executedGatesFor({
        project: fixture.options.project,
        releaseRoot: createReleaseLayout(fixture.options).releaseRoot,
        plan: fixture.options.plan,
      }),
    });
    if (staged.status !== 'staged') throw new Error('portable staging succeeds');

    /*
     * Every staged file is named relative to the transport directory, because
     * the checksum list the launcher verifies is written in those names.
     */
    expect(staged.files).toContain(`${TRANSPORT_ARTIFACT_DIRECTORY}/build-output`);
    expect(staged.files).toContain(
      `${TRANSPORT_ARTIFACT_DIRECTORY}/portable-artifact.json`,
    );
    expect(await transportArtifactFiles(artifactRoot)).toEqual(staged.files);
    const manifest = await readReleaseArtifactManifest(
      path.join(artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY),
    );
    expect(manifest.identity.digest).toBe(identity.digest);
    expect(manifest.files.map((file) => file.path)).toEqual(['build-output']);
  }, 180_000);
});

/**
 * The wire itself.
 *
 * The option to adopt an artifact existed while nothing on the wire could set
 * it, which is the same shape of defect as a mechanism nobody calls. This runs
 * the shipped launcher over a staged directory and reads what it handed the
 * runner — so the flag is proven to arrive, not assumed to.
 */
describe('the launcher hands the artifact to the runner', () => {
  async function stageLauncher(input: { withArtifact: boolean }): Promise<{
    root: string;
    output: string;
    sha: string;
  }> {
    /*
     * Absolute on purpose, and one of the few places that is. The launcher runs
     * only from an ephemeral root it recognises — `/tmp/release-*` or
     * `/tmp/stitchdevkit-release-*` — so a test of the launcher must build one of
     * those, not one inside whatever scratch root the run happens to own.
     */
    const root = await tempRoot.under('/tmp', 'stitchdevkit-release-channel-');
    const sha = 'd'.repeat(40);
    await Bun.write(path.join(root, 'release-runner.js'), 'fixture\n');
    await Bun.write(
      path.join(root, 'runtime-outputs.tsv'),
      `release-runner.js\t${await fileSha256(path.join(root, 'release-runner.js'))}\trelease-runner.js\n`,
    );
    await Bun.write(path.join(root, 'release-sha'), `${sha}\n`);
    await Bun.write(
      path.join(root, 'release-launcher.sh'),
      await Bun.file(
        path.resolve(import.meta.dir, '../src/artifact/release-launcher.sh'),
      ).text(),
    );
    await chmod(path.join(root, 'release-launcher.sh'), 0o755);
    await Bun.write(path.join(root, 'source.bundle'), 'source\n');
    await Bun.write(path.join(root, 'release-plan.json'), '{}\n');
    const names = [
      'runtime-outputs.tsv',
      'release-runner.js',
      'release-launcher.sh',
      'release-sha',
      'source.bundle',
      'release-plan.json',
    ];
    if (input.withArtifact) {
      await mkdir(path.join(root, TRANSPORT_ARTIFACT_DIRECTORY), { recursive: true });
      await Bun.write(
        path.join(root, TRANSPORT_ARTIFACT_DIRECTORY, 'build-output'),
        'built\n',
      );
      names.push(`${TRANSPORT_ARTIFACT_DIRECTORY}/build-output`);
    }
    const lines = await Promise.all(
      names.map(async (name) => `${await fileSha256(path.join(root, name))}  ${name}`),
    );
    await Bun.write(path.join(root, 'checksums.sha256'), `${lines.join('\n')}\n`);
    await Bun.write(
      path.join(root, 'fake-bun'),
      '#!/usr/bin/env bash\ncase "$2" in lock-file) echo "$OUTPUT.lock";; lock-wait-seconds) echo 5;; runtime-root) echo "$RUNTIME_ROOT";; launcher-settings) printf \'%s\\n5\\n%s\\n\' "$OUTPUT.lock" "$RUNTIME_ROOT";; *) printf "%s " "$@" >> "$OUTPUT"; printf "\\n" >> "$OUTPUT";; esac\n',
    );
    await chmod(path.join(root, 'fake-bun'), 0o755);
    await Bun.write(
      path.join(root, 'bun'),
      '#!/usr/bin/env bash\nexec "$FAKE_BUN" "$@"\n',
    );
    await chmod(path.join(root, 'bun'), 0o755);
    await Bun.write(
      path.join(root, 'systemd-run'),
      '#!/usr/bin/env bash\nprintf "%s " "$@" >> "$OUTPUT.systemd"\nprintf "\\n" >> "$OUTPUT.systemd"\n',
    );
    await chmod(path.join(root, 'systemd-run'), 0o755);
    const output = `${root}.args`;
    tempRoot.adopt(output, `${output}.lock`, `${output}.systemd`, `${root}.runtime`);
    return { root, output, sha };
  }

  async function runLauncher(input: {
    root: string;
    output: string;
    args: string[];
  }): Promise<{ exitCode: number; stdout: string }> {
    const processPath = Bun.env.PATH;
    if (!processPath) throw new Error('PATH is required for the launcher test');
    const { exitCode, stdout, stderr } = await runProcess(
      ['bash', path.join(input.root, 'release-launcher.sh'), ...input.args],
      process.cwd(),
      {
        exact: true,
        environment: {
          PATH: `${input.root}:${processPath}`,
          OUTPUT: input.output,
          RUNTIME_ROOT: `${input.root}.runtime`,
          FAKE_BUN: path.join(input.root, 'fake-bun'),
        },
      },
    );
    return { exitCode, stdout: `${stdout}${stderr}` };
  }

  test('forwards a staged artifact and leaves a source-only release untouched', async () => {
    const carried = await stageLauncher({ withArtifact: true });
    const carriedRun = await runLauncher({
      root: carried.root,
      output: carried.output,
      args: [
        '--sha',
        carried.sha,
        '--plan-file',
        path.join(carried.root, 'release-plan.json'),
        '--source-bundle',
        path.join(carried.root, 'source.bundle'),
        '--release-artifact',
        path.join(carried.root, TRANSPORT_ARTIFACT_DIRECTORY),
      ],
    });
    expect(carriedRun.exitCode).toBe(0);
    expect(await readFile(carried.output, 'utf8')).toContain(
      `--release-artifact ${path.join(carried.root, TRANSPORT_ARTIFACT_DIRECTORY)}`,
    );

    const plain = await stageLauncher({ withArtifact: false });
    const plainRun = await runLauncher({
      root: plain.root,
      output: plain.output,
      args: [
        '--sha',
        plain.sha,
        '--plan-file',
        path.join(plain.root, 'release-plan.json'),
        '--source-bundle',
        path.join(plain.root, 'source.bundle'),
      ],
    });
    expect(plainRun.exitCode).toBe(0);
    expect(await readFile(plain.output, 'utf8')).not.toContain('--release-artifact');
  }, 120_000);

  test('refuses an artifact that did not travel inside the verified directory', async () => {
    const staged = await stageLauncher({ withArtifact: true });
    const foreign = await tempRoot('stitchdevkit-release-foreign-');
    await writeFile(path.join(foreign, 'build-output'), 'someone else\n');

    const run = await runLauncher({
      root: staged.root,
      output: staged.output,
      args: [
        '--sha',
        staged.sha,
        '--plan-file',
        path.join(staged.root, 'release-plan.json'),
        '--release-artifact',
        foreign,
      ],
    });

    expect(run.exitCode).not.toBe(0);
    expect(run.stdout).toContain('Release artifact must belong to the verified artifact');
  }, 120_000);
});
