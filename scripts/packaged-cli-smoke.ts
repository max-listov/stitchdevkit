import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEVKIT_PACKAGE_NAME, WorkspacePackageSchema } from 'stitchdevkit';
import { runPackagedCommand } from './packaged-command.ts';

type Probe = { args: string[]; exitCode: number; evidence: string };
type SubcommandProbe = Probe & { command: string };
/** The commands a consumer's `node_modules/.bin` holds; the node's own programs are not among them. */
const probes: Record<string, Probe> = {
  'devkit-doctor': {
    args: ['.', '--json'],
    exitCode: 1,
    evidence: '"state": "not-adopted"',
  },
  'devkit-update': {
    args: ['--dry-run', '--invalid-smoke-option'],
    exitCode: 1,
    evidence: 'Usage: devkit-update',
  },
  'devkit-verify': {
    args: ['.', 'unexpected'],
    exitCode: 1,
    evidence: 'Usage: devkit-verify',
  },
  'devkit-quality': {
    args: ['backlog', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit-quality backlog',
  },
  'devkit-vendored': {
    args: ['.'],
    exitCode: 1,
    evidence: '.devkit/vendored-archives.json is not there',
  },
  'devkit-run': {
    args: ['--invalid-smoke-option'],
    exitCode: 64,
    evidence: 'Usage: devkit-run',
  },
  'devkit-apps-install': {
    args: ['--invalid-smoke-option'],
    exitCode: 1,
    evidence: 'Usage: devkit-apps-install',
  },
  /* The smoke consumer keeps no declaration: the bin loads the release module and refuses before any command. */
  'devkit-release': {
    args: ['check'],
    exitCode: 1,
    evidence: 'error: release-declaration-missing: ',
  },
  'devkit-artifact-gate': {
    args: ['--help'],
    exitCode: 0,
    evidence: 'Usage: devkit-artifact-gate',
  },
  'devkit-land': {
    args: ['--help'],
    exitCode: 0,
    evidence: 'Usage: devkit-land',
  },
  'devkit-deps': {
    args: ['--help'],
    exitCode: 0,
    evidence: 'Usage: devkit-deps upgrade',
  },
  'devkit-dev': {
    args: ['--help'],
    exitCode: 0,
    evidence: 'Usage: devkit-dev',
  },
};

/** Additional side-effect-free subcommand probes exercised after the 1:1 bin map check. */
const subcommandProbes: readonly SubcommandProbe[] = [
  {
    command: 'devkit-quality',
    args: ['client-source-names', '--help'],
    exitCode: 0,
    evidence: 'Usage: devkit-quality client-source-names',
  },
  {
    command: 'devkit-dev',
    args: ['explain'],
    exitCode: 1,
    evidence: 'dev-stand-declaration-missing',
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
  const name = DEVKIT_PACKAGE_NAME;
  const metadata = WorkspacePackageSchema.parse(
    JSON.parse(
      await readFile(
        path.join(consumerRoot, 'node_modules', name, 'package.json'),
        'utf8',
      ),
    ),
  );
  if (!metadata.bin || typeof metadata.bin === 'string')
    throw new Error(`${name} must declare named CLI commands`);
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
