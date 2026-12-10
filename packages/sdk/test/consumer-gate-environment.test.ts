import { expect, test } from 'bun:test';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcess } from '../../../test/fixtures/run-process.ts';
import metadata from '../package.json';
import { accountabilityConsumer } from './fixtures/accountability-consumer.ts';
import { packDevkitArtifact } from './fixtures/packed-devkit.ts';
import { createTestOrigin, signedTestRecord } from './fixtures/signed-origin.ts';

const entry = path.join(import.meta.dir, 'fixtures/consumer-environment-entry.ts');

async function environmentFixture(
  commands = ['rsync --ignore-missing-args input'],
  withProbe = true,
) {
  const consumer = await accountabilityConsumer(
    commands,
    withProbe ? 'rsync --version' : undefined,
  );
  const callerBin = path.join(consumer.workspaceRoot, 'caller tools');
  const loginBin = path.join(consumer.workspaceRoot, 'login tools');
  await mkdir(callerBin);
  await mkdir(loginBin);
  const tool = path.join(callerBin, 'rsync');
  await writeFile(
    tool,
    `#!/bin/sh
case "$1" in
  --version) printf 'caller-rsync-3.5.0\\n' ;;
  --ignore-missing-args)
    test "$CONSUMER_TOOL_MARKER" = expected || exit 71
    printf 'executed\\n' >> "$CONSUMER_TOOL_LOG" ;;
  *) exit 72 ;;
esac
`,
  );
  await chmod(tool, 0o755);
  const loginTool = path.join(loginBin, 'rsync');
  await writeFile(loginTool, '#!/bin/sh\necho login-rsync-unsupported >&2\nexit 64\n');
  await chmod(loginTool, 0o755);
  const initialization = path.join(consumer.workspaceRoot, 'bash-environment');
  await writeFile(
    initialization,
    `if shopt -q login_shell; then
  export PATH="$CONSUMER_LOGIN_PATH"
fi
`,
  );
  const log = path.join(consumer.workspaceRoot, 'tool-calls');
  const keyFile = path.join(consumer.workspaceRoot, 'public.pem');
  await writeFile(keyFile, consumer.publicKeyPem);
  const environmentWith = {
    PATH: `${callerBin}:${path.dirname(process.execPath)}:${Bun.env.PATH ?? ''}`,
    BASH_ENV: initialization,
    CONSUMER_LOGIN_PATH: `${loginBin}:/usr/bin:/bin`,
    CONSUMER_TOOL_MARKER: 'expected',
    CONSUMER_TOOL_LOG: log,
  };
  return {
    ...consumer,
    tool,
    log,
    environmentWith,
    run(entryFile = entry) {
      return runProcess(
        [process.execPath, entryFile, consumer.root, keyFile, consumer.attestationPath],
        consumer.root,
        { environmentWith },
      );
    },
  };
}

test('the native login control selects a different tool from the caller environment', async () => {
  const fixture = await environmentFixture();
  const caller = await requireProcess(['bash', '-c', 'rsync --version'], fixture.root, {
    environmentWith: fixture.environmentWith,
  });
  expect(caller).toBe('caller-rsync-3.5.0');
  const login = await runProcess(['bash', '-lc', 'rsync --version'], fixture.root, {
    environmentWith: fixture.environmentWith,
  });
  expect(login.exitCode).toBe(64);
  expect(login.stderr).toContain('login-rsync-unsupported');
});

test('the installed archive retains caller tools and refuses a failed gate', async () => {
  const fixture = await environmentFixture();
  const artifact = await packDevkitArtifact(path.join(fixture.workspaceRoot, 'archives'));
  const archiveName = path.basename(artifact.archivePath);
  await copyFile(
    artifact.archivePath,
    path.join(fixture.root, '.devkit/archives', archiveName),
  );
  await writeFile(
    path.join(fixture.root, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: { stitchdevkit: `file:.devkit/archives/${archiveName}` },
    }),
  );
  const origin = await createTestOrigin();
  await writeFile(path.join(fixture.workspaceRoot, 'public.pem'), origin.publicKeyPem);
  await writeFile(
    fixture.receiptPath,
    JSON.stringify({
      schemaVersion: 6,
      release: signedTestRecord(origin, {
        version: metadata.version,
        archiveName,
        archiveBytes: await Bun.file(artifact.archivePath).bytes(),
      }),
      archive: `.devkit/archives/${archiveName}`,
      packageFiles: ['package.json'],
    }),
  );
  await writeFile(
    path.join(fixture.root, '.gitignore'),
    'node_modules/\n.devkit/archives/\n',
  );
  await requireProcess(
    [
      process.execPath,
      'install',
      '--ignore-scripts',
      '--prefer-offline',
      '--backend',
      'copyfile',
    ],
    fixture.root,
  );
  const installedEntry = path.join(fixture.root, 'verify-fixture.ts');
  await copyFile(entry, installedEntry);
  const accepted = await fixture.run(installedEntry);
  expect(accepted.exitCode, accepted.stderr).toBe(0);
  expect(accepted.stdout).toContain('"status":"verified"');
  expect(accepted.stdout).toContain('caller-rsync-3.5.0');
  const attestation = await readFile(fixture.attestationPath, 'utf8');
  const declaration = JSON.parse(await readFile(fixture.declarationPath, 'utf8'));
  await writeFile(
    fixture.declarationPath,
    JSON.stringify({ ...declaration, commands: ['exit 31'] }),
  );
  const rejected = await fixture.run(installedEntry);
  expect(rejected.exitCode).toBe(1);
  expect(rejected.stderr).toContain('Consumer check failed: exit 31');
  expect(await readFile(fixture.attestationPath, 'utf8')).toBe(attestation);
  await writeFile(fixture.tool, '#!/bin/sh\necho damaged-caller-tool >&2\nexit 65\n');
  const damaged = await fixture.run(installedEntry);
  expect(damaged.exitCode).toBe(1);
  expect(damaged.stderr).toContain('Runtime identity probe failed: rsync --version');
  expect(await readFile(fixture.attestationPath, 'utf8')).toBe(attestation);
}, 90_000);

test('verification and both runtime readers retain caller tools and reuse only the successful gate', async () => {
  const fixture = await environmentFixture();
  const receipt = await readFile(fixture.receiptPath, 'utf8');
  const first = await fixture.run();
  expect(first.exitCode, first.stderr).toBe(0);
  expect(first.stdout).toContain('"gates":"executed"');
  expect(first.stdout).toContain('"status":"verified"');
  expect(first.stdout).toContain('caller-rsync-3.5.0');
  expect(await readFile(fixture.log, 'utf8')).toBe('executed\n');
  const second = await fixture.run();
  expect(second.exitCode, second.stderr).toBe(0);
  expect(second.stdout).toContain('"gates":"reused"');
  expect(await readFile(fixture.log, 'utf8')).toBe('executed\n');
  expect(await readFile(fixture.receiptPath, 'utf8')).toBe(receipt);
});

test('a gate without an optional runtime probe also retains caller tool resolution', async () => {
  const fixture = await environmentFixture(['rsync --ignore-missing-args input'], false);
  const result = await fixture.run();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('"status":"verified"');
  expect(await readFile(fixture.log, 'utf8')).toBe('executed\n');
});

test('a failing gate cannot publish an attestation even when the runtime probe passes', async () => {
  const fixture = await environmentFixture([
    'rsync --ignore-missing-args input',
    'exit 31',
  ]);
  const result = await fixture.run();
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('Consumer check failed: exit 31');
  expect(await readFile(fixture.log, 'utf8')).toBe('executed\n');
  expect(await Bun.file(fixture.attestationPath).exists()).toBeFalse();
});

test('a damaged caller tool fails its runtime probe and produces no successful evidence', async () => {
  const fixture = await environmentFixture();
  await writeFile(fixture.tool, '#!/bin/sh\necho damaged-caller-tool >&2\nexit 65\n');
  const result = await fixture.run();
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('Runtime identity probe failed: rsync --version');
  expect(await Bun.file(fixture.log).exists()).toBeFalse();
  expect(await Bun.file(fixture.attestationPath).exists()).toBeFalse();
});
