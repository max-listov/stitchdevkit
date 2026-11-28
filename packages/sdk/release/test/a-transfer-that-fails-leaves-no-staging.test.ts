import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runDirect } from '../src/transports/portable-transport.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

/*
 * The direct transport makes a staging directory in the node's /tmp as the launcher's files arrive
 * there, and owns it until the launcher takes it. A copy that failed partway left whatever it had
 * copied: from an artifact directory that holds only a launcher and its checksums, exactly those
 * two files, with nothing that runs them or removes them.
 */

async function stagingOf(pid: number): Promise<string[]> {
  return (await readdir('/tmp')).filter((name) =>
    name.startsWith(`stitchdevkit-release-${pid}-`),
  );
}

test('a transfer that fails before the launcher takes the staging removes it', async () => {
  const fixture = await createLoopbackDeployFixture();
  const partial = path.join(fixture.root, 'partial-artifact');
  await mkdir(partial);
  await writeFile(
    path.join(partial, 'release-launcher.sh'),
    '#!/usr/bin/env bash\nexit 0\n',
  );
  await writeFile(path.join(partial, 'checksums.sha256'), '');
  /* The runner it names is not there: the stream carries what is and then fails. */
  await writeFile(
    path.join(partial, 'runtime-outputs.tsv'),
    `release-runner.js\t${'0'.repeat(64)}\trelease-runner.js\n`,
  );
  const before = await stagingOf(process.pid);
  /* The node's ssh, recording each call, so the test can show the staging was made before the copy failed. */
  const calls = path.join(fixture.root, 'ssh-calls');
  const ssh = path.join(fixture.root, 'recording-ssh');
  await writeFile(
    ssh,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(calls)}\nexec ${JSON.stringify(fixture.executables.ssh)} "$@"\n`,
  );
  await chmod(ssh, 0o755);

  await expect(
    runDirect({
      config: { ...fixture.config, artifactRoot: partial },
      sha: fixture.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      executables: { ...fixture.executables, ssh },
      transportRunId: `local-${crypto.randomUUID()}`,
      invocationId: crypto.randomUUID(),
      withGateEvidence: false,
    }),
  ).rejects.toThrow();

  /* Made, then removed: the first call created it, the last one took it away again. */
  const made = (await readFile(calls, 'utf8')).trim().split('\n');
  const staging = made[0]?.match(
    /'launcher-staging' '(\/tmp\/stitchdevkit-release-\d+-\d+)'/,
  )?.[1];
  expect(staging).toBeDefined();
  expect(made.at(-1)).toContain(`'rm' '-rf' '${staging}'`);
  expect(await stagingOf(process.pid)).toEqual(before);
}, 120_000);
