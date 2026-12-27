import { chmod, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NODE_MULTICALL_BINARY } from '../packages/sdk/release/src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import type { NodeUpdateResult } from '../packages/sdk/release/src/node/update/contract.ts';
import { formatDevGenerationName } from '../packages/sdk/release/src/node/update/dev-build.ts';
import {
  openSshStandIn,
  STAND_IN_SCP,
} from '../packages/sdk/release/test/fixtures/openssh-stand-in.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import {
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import type { PackedDevBuild } from '../scripts/dev-delivery/pack.ts';
import {
  buildSshRemoteRunner,
  SSH_REMOTE_RUNNER_FILE,
} from '../scripts/dev-delivery/ssh-scripts.ts';
import { writeNodeZone } from './fixtures/node-zone.ts';

const REPOSITORY_ROOT = path.resolve(import.meta.dir, '..');

/** Pack a minimal `stitchdevkit` tarball exposing `entrypoints['apps-install']` for SSH fixture runs. */
export async function packFixtureDevTarball(
  workRoot: string,
  version: string,
  label: string,
  dependencies: Readonly<Record<string, string>> = {},
): Promise<PackedDevBuild> {
  const pkgSrc = path.join(workRoot, `fixture-pkg-${label}`);
  const suiteRoot = path.join(workRoot, `fixture-suite-${label}`);
  await mkdir(pkgSrc, { recursive: true });
  await mkdir(suiteRoot, { recursive: true });
  await writeFile(
    path.join(pkgSrc, 'package.json'),
    JSON.stringify({
      name: 'stitchdevkit',
      version,
      entrypoints: { 'apps-install': './install-cli.js' },
      dependencies,
    }),
  );
  await writeFile(
    path.join(pkgSrc, 'install-cli.js'),
    [
      'import { createHash } from "node:crypto";',
      'import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";',
      'import { homedir } from "node:os";',
      'import path from "node:path";',
      'const args = Bun.argv.slice(2);',
      'let targetRoot = Bun.env.DEVKIT_NODE_ROOT || "/";',
      'let homeDirectory = homedir();',
      'let devBuildHash = "";',
      'let trafficSwitchAsset = "";',
      'let trafficSwitchSha256 = "";',
      'for (let i = 0; i < args.length; i++) {',
      '  if (args[i] === "--target-root") targetRoot = args[++i];',
      '  else if (args[i] === "--home-directory") homeDirectory = args[++i];',
      '  else if (args[i] === "--dev-build-hash") devBuildHash = args[++i];',
      '  else if (args[i] === "--traffic-switch-asset") trafficSwitchAsset = args[++i];',
      '  else if (args[i] === "--traffic-switch-sha256") trafficSwitchSha256 = args[++i];',
      '}',
      'const resolvedTarget = path.resolve(targetRoot);',
      'const rootedHome = resolvedTarget === "/" ? path.resolve(homeDirectory) : path.join(resolvedTarget, path.resolve(homeDirectory).slice(1));',
      'const libraryRoot = process.platform === "darwin"',
      '  ? path.join(rootedHome, "Library/Application Support/StitchDevKit/apps/bin")',
      '  : path.join(resolvedTarget, "usr/local/lib/stitchdevkit/apps");',
      `const version = ${JSON.stringify(version)};`,
      'const slot = devBuildHash ? version + "-dev." + devBuildHash.slice(0, 12) : version;',
      'const slotDir = path.join(libraryRoot, slot);',
      'await mkdir(slotDir, { recursive: true });',
      `await writeFile(path.join(slotDir, ${JSON.stringify(NODE_MULTICALL_BINARY)}), "dev-bytes-" + slot + "-${label}");`,
      'const appsLink = path.join(slotDir, "apps");',
      `await symlink(${JSON.stringify(NODE_MULTICALL_BINARY)}, appsLink + ".tmp");`,
      'await rename(appsLink + ".tmp", appsLink);',
      'const currentLink = path.join(libraryRoot, "current");',
      'await symlink(slot, currentLink + ".tmp");',
      'await rename(currentLink + ".tmp", currentLink);',
      'if (trafficSwitchAsset || trafficSwitchSha256) {',
      '  const actualSha256 = trafficSwitchAsset ? createHash("sha256").update(await readFile(trafficSwitchAsset)).digest("hex") : "";',
      '  await writeFile(path.join(slotDir, "traffic-switch-seen.json"), JSON.stringify({ assetName: path.basename(trafficSwitchAsset), sha256: trafficSwitchSha256, actualSha256 }));',
      '}',
      'console.log(JSON.stringify({ ok: true, slot }));',
    ].join('\n'),
  );
  const packed = await runFiniteCommand({
    argv: [
      process.execPath,
      'pm',
      'pack',
      '--destination',
      suiteRoot,
      '--ignore-scripts',
      '--gzip-level',
      '1',
      '--quiet',
    ],
    cwd: pkgSrc,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 60_000,
  });
  requireExitZero(packed, 'pack fixture dev tarball');
  const tarballName = path.basename(commandText(packed, 'stdout', { trim: true }));
  const tarballPath = path.join(suiteRoot, tarballName);
  const buildHash = sha256Hex(new Uint8Array(await readFile(tarballPath)));
  return {
    version,
    buildHash,
    generationName: formatDevGenerationName(version, buildHash),
    tarballName,
    tarballPath,
    suiteRoot,
    release: async () => {},
  };
}

/** Create a staged node fixture with local shell `ssh`/`scp` shims and an installed `devkit` CLI shim. */
export async function createLocalSshNodeFixture(workRoot: string, version = '0.297.0') {
  const targetRoot = path.join(workRoot, 'target');
  const homeDirectory = path.join(workRoot, 'home');
  const binDir = path.join(workRoot, 'bin');
  const remoteTmpRoot = path.join(workRoot, 'remote-tmp');
  const failUpdateFlag = path.join(workRoot, 'fail-update');
  await mkdir(targetRoot, { recursive: true });
  await mkdir(homeDirectory, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(remoteTmpRoot, { recursive: true });
  /* The node is an inner one; a test that needs another zone writes it over this mark. */
  await writeNodeZone(targetRoot, 'inner\n');

  const paths = hostAppsPlatformPaths({
    platform: process.platform,
    targetRoot,
    homeDirectory,
  });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(path.join(paths.libraryRoot, version), { recursive: true });

  const signedBinary = path.join(paths.libraryRoot, version, NODE_MULTICALL_BINARY);
  const signedBytes = `signed-${version}-bytes`;
  await writeFile(signedBinary, signedBytes, 'utf8');
  await symlink(NODE_MULTICALL_BINARY, path.join(paths.libraryRoot, version, 'apps'));
  await symlink(version, path.join(paths.libraryRoot, 'current'));

  const writeProfile = async (
    environment: 'development' | 'production',
    nodeId = 'owned-node',
  ) => {
    await writeFile(
      paths.profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId,
        environment,
        stateRoot: paths.stateRoot,
      }),
      'utf8',
    );
  };
  await writeProfile('development');

  const sshCommand = path.join(binDir, 'ssh');
  await writeFile(
    sshCommand,
    openSshStandIn(
      [
        'HOST="$1"; shift',
        'CMD="$*"',
        `REMOTE_TMP=${JSON.stringify(remoteTmpRoot)}`,
        'case "$CMD" in',
        '  "mktemp -d /tmp/stitchdevkit-devbuild-XXXXXX")',
        '    mktemp -d "$REMOTE_TMP/stitchdevkit-devbuild-XXXXXX"',
        '    ;;',
        '  *)',
        '    exec /bin/sh -c "$CMD"',
        '    ;;',
        'esac',
      ].join('\n'),
    ),
    'utf8',
  );
  await chmod(sshCommand, 0o755);

  const scpCommand = path.join(binDir, 'scp');
  await writeFile(scpCommand, STAND_IN_SCP, 'utf8');
  await chmod(scpCommand, 0o755);

  const devkitCommand = path.join(binDir, 'devkit');
  const statusModule = path.join(
    REPOSITORY_ROOT,
    'packages/sdk/release/src/node/update/status.ts',
  );
  await writeFile(
    devkitCommand,
    [
      `#!${process.execPath}`,
      'import { existsSync } from "node:fs";',
      'import { rename, symlink } from "node:fs/promises";',
      'import path from "node:path";',
      `import { readNodeUpdateStatus } from ${JSON.stringify(statusModule)};`,
      'const [subcommand] = Bun.argv.slice(2);',
      `const targetRoot = Bun.env.DEVKIT_NODE_ROOT || ${JSON.stringify(targetRoot)};`,
      `const homeDirectory = Bun.env.HOME || ${JSON.stringify(homeDirectory)};`,
      `const libraryRoot = ${JSON.stringify(paths.libraryRoot)};`,
      `const signedVersion = ${JSON.stringify(version)};`,
      `const failFlag = ${JSON.stringify(failUpdateFlag)};`,
      'if (subcommand === "status") {',
      '  const status = await readNodeUpdateStatus({',
      '    platform: process.platform,',
      '    targetRoot,',
      '    homeDirectory,',
      '    verify: async () => ({',
      '      version: signedVersion,',
      '      planeVersion: signedVersion,',
      '      resident: "not-declared",',
      '      inventory: { outcome: "ok", errors: 0 },',
      '    }),',
      '  });',
      '  process.stdout.write(JSON.stringify(status) + "\\n");',
      '  process.exit(0);',
      '}',
      'if (subcommand === "update") {',
      '  if (existsSync(failFlag)) {',
      '    process.stderr.write("simulated-signed-update-failure\\n");',
      '    process.exit(1);',
      '  }',
      '  const currentLink = path.join(libraryRoot, "current");',
      '  const tmpLink = currentLink + ".tmp";',
      '  await symlink(signedVersion, tmpLink);',
      '  await rename(tmpLink, currentLink);',
      '  process.stdout.write(JSON.stringify({',
      '    schema: "node-update/v1",',
      '    operationId: crypto.randomUUID(),',
      '    status: "updated",',
      '    mode: "apply",',
      '    fromVersion: signedVersion,',
      '    target: null,',
      '    available: null,',
      '    observedVersion: signedVersion,',
      '    selfVerification: "verified",',
      '    proof: null,',
      '    detail: "restored signed " + signedVersion,',
      '    stage: "self-verification",',
      '    checkedAt: new Date().toISOString(),',
      '    elapsedMs: 1,',
      '    transferredBytes: 0,',
      '  }) + "\\n");',
      '  process.exit(0);',
      '}',
      'process.stderr.write("unexpected devkit command: " + String(subcommand) + "\\n");',
      'process.exit(2);',
    ].join('\n'),
    'utf8',
  );
  await chmod(devkitCommand, 0o755);

  const declaredEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(Bun.env)) {
    if (value !== undefined) declaredEnv[key] = value;
  }
  declaredEnv.PATH = [
    binDir,
    path.dirname(process.execPath),
    declaredEnv.PATH ?? '/usr/bin:/bin',
  ].join(path.delimiter);
  declaredEnv.DEVKIT_NODE_ROOT = targetRoot;
  declaredEnv.HOME = homeDirectory;

  const runner = await buildSshRemoteRunner({
    outputPath: path.join(workRoot, SSH_REMOTE_RUNNER_FILE),
  });
  const environment = { declared: declaredEnv };
  const transport = {
    sshCommand,
    scpCommand,
    environment,
    remoteRunnerPath: runner.path,
  };

  return {
    targetRoot,
    homeDirectory,
    paths,
    signedBinary,
    signedBytes,
    signedSha256: sha256Hex(signedBytes),
    sshCommand,
    scpCommand,
    remoteTmpRoot,
    environment,
    transport,
    release: runner.release,
    writeProfile,
    setFailUpdate: async (shouldFail: boolean) => {
      if (shouldFail) await writeFile(failUpdateFlag, '1\n', 'utf8');
      else await rm(failUpdateFlag, { force: true });
    },
    runSignedRestoreUpdate: async (): Promise<NodeUpdateResult> => {
      const currentLink = path.join(paths.libraryRoot, 'current');
      await symlink(version, `${currentLink}.tmp`);
      await rename(`${currentLink}.tmp`, currentLink);
      return {
        schema: 'node-update/v1',
        operationId: crypto.randomUUID(),
        status: 'updated',
        mode: 'apply',
        fromVersion: version,
        target: null,
        available: null,
        observedVersion: version,
        selfVerification: 'verified',
        proof: null,
        detail: `restored signed ${version}`,
        stage: 'self-verification',
        checkedAt: new Date().toISOString(),
        elapsedMs: 1,
        transferredBytes: 0,
      };
    },
  };
}
