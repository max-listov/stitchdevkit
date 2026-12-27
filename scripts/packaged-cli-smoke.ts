import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEVKIT_PACKAGE_NAME } from '../packages/sdk/src/package-identity.ts';
import { WorkspacePackageSchema } from '../packages/sdk/src/packed-package.ts';
import { runPackagedCommand } from './packaged-command.ts';

type Probe = { args: string[]; exitCode: number; evidence: string };
type SubcommandProbe = Probe & { command: string };
/** The single unified CLI binary a consumer's `node_modules/.bin` holds. */
const probes: Record<string, Probe> = {
  devkit: {
    args: ['--help'],
    exitCode: 0,
    evidence: 'Commands:',
  },
};

/** Side-effect-free subcommand probes exercised through the single `devkit` binary. */
const subcommandProbes: readonly SubcommandProbe[] = [
  {
    command: 'devkit',
    args: ['doctor', '.', '--json'],
    exitCode: 1,
    evidence: '"state": "not-adopted"',
  },
  {
    command: 'devkit',
    args: ['verify', '.', 'unexpected'],
    exitCode: 1,
    evidence: 'Usage: devkit verify',
  },
  {
    command: 'devkit',
    args: ['quality', 'backlog', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit quality backlog',
  },
  {
    command: 'devkit',
    args: ['quality', 'client-source-names', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit quality client-source-names',
  },
  {
    command: 'devkit',
    args: ['quality', 'owner-leaks', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit quality owner-leaks',
  },
  {
    command: 'devkit',
    args: ['vendored', '.'],
    exitCode: 1,
    evidence: '.devkit/vendored-archives.json is not there',
  },
  {
    command: 'devkit',
    args: ['run', '--invalid-smoke-option'],
    exitCode: 64,
    evidence: 'Usage: devkit run',
  },
  {
    command: 'devkit',
    args: ['apps-install', '--invalid-smoke-option'],
    exitCode: 1,
    evidence: 'Usage: devkit apps-install',
  },
  {
    command: 'devkit',
    args: ['release', 'check'],
    exitCode: 1,
    evidence: 'error: release-declaration-missing: ',
  },
  {
    command: 'devkit',
    args: ['artifact-gate', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit artifact-gate',
  },
  {
    command: 'devkit',
    args: ['land', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit land',
  },
  {
    command: 'devkit',
    args: ['deps', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit deps upgrade',
  },
  {
    command: 'devkit',
    args: ['dev', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit dev',
  },
  {
    command: 'devkit',
    args: ['dev', 'explain'],
    exitCode: 1,
    evidence: 'dev-stand-declaration-missing',
  },
  {
    command: 'devkit',
    args: ['env', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit env',
  },
  {
    command: 'devkit',
    args: ['settings', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit settings',
  },
];

/** POSIX PATH execution exercises the interpreter contract; `bun file` hides it. */
export function runInstalledCli(cwd: string, name: string, args: string[]) {
  return runPackagedCommand(
    [
      '/bin/sh',
      '-c',
      'PATH="$PWD/node_modules/.bin:$PATH"; export PATH; exec "$@"',
      'packed-cli-smoke',
      name,
      ...args,
    ],
    cwd,
    30_000,
  );
}

/** Every shipped bin needs an explicit side-effect-free probe, including future additions. */
export async function runPackagedCliSmoke(consumerRoot: string): Promise<void> {
  const observed = new Set<string>();
  const metadata = WorkspacePackageSchema.parse(
    JSON.parse(
      await readFile(
        path.join(consumerRoot, 'node_modules', DEVKIT_PACKAGE_NAME, 'package.json'),
        'utf8',
      ),
    ),
  );
  if (!metadata.bin || typeof metadata.bin === 'string')
    throw new Error(`${DEVKIT_PACKAGE_NAME} must declare named CLI commands`);
  const plannedProbes: {
    readonly command: string;
    readonly args: string[];
    readonly exitCode: number;
    readonly evidence: string;
    readonly display: string;
  }[] = [];
  for (const command of Object.keys(metadata.bin)) {
    const probe = probes[command];
    if (!probe || observed.has(command))
      throw new Error(`Packed CLI probe missing or duplicated: ${command}`);
    observed.add(command);
    plannedProbes.push({
      command,
      args: probe.args,
      exitCode: probe.exitCode,
      evidence: probe.evidence,
      display: command,
    });
  }
  if (observed.size !== Object.keys(probes).length)
    throw new Error('Packed CLI probes include a command no longer shipped');
  for (const probe of subcommandProbes) {
    if (!observed.has(probe.command))
      throw new Error(
        `Packed CLI subcommand probe targets unshipped command: ${probe.command}`,
      );
    plannedProbes.push({
      command: probe.command,
      args: probe.args,
      exitCode: probe.exitCode,
      evidence: probe.evidence,
      display: `${probe.command} ${probe.args.join(' ')}`,
    });
  }
  await Promise.all(
    plannedProbes.map(async (probe) => {
      const result = await runInstalledCli(consumerRoot, probe.command, probe.args);
      if (
        result.exitCode !== probe.exitCode ||
        !`${result.stdout}\n${result.stderr}`.includes(probe.evidence)
      )
        throw new Error(
          `Packed CLI ${probe.display} did not reach its command contract (${result.exitCode}): ${result.stdout}\n${result.stderr}`,
        );
    }),
  );
}

/**
 * The machine profile a packaged consumer needs to verify its release: the origin that signed it
 * and the key the machine approves. It is written into a node root the lane owns, which the
 * lane's commands are given as their machine's root; the real one is never read or written.
 */
export async function writeSmokeOriginProfile(input: {
  nodeRoot: string;
  originRoot: string;
  trustKeyPath: string;
}): Promise<void> {
  const profile = path.join(input.nodeRoot, 'etc/stitchdevkit/origin-profile.json');
  await mkdir(path.dirname(profile), { recursive: true });
  await writeFile(
    profile,
    JSON.stringify({
      schema: 'consumer-origin-profile/v1',
      originRoot: input.originRoot,
      publicKeyPath: input.trustKeyPath,
    }),
  );
}

/** A program the package runs from its own `entrypoints` and does not link into `.bin`. */
export async function runInstalledEntrypoint(cwd: string, name: string, args: string[]) {
  const root = path.join(cwd, 'node_modules/stitchdevkit');
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const entry: unknown = manifest.entrypoints?.[name];
  if (typeof entry !== 'string')
    throw new Error(`The installed package declares no entrypoint ${name}`);
  return runPackagedCommand(
    ['bun', '--no-install', path.join(root, entry), ...args],
    cwd,
    30_000,
  );
}
