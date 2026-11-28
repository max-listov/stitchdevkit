import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  commandText,
  createSuiteManifest,
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
  fileSha256,
  generateReleaseOriginIdentity,
  readReleaseOriginPublicKey,
  runFiniteCommand,
} from 'stitchdevkit';
import { packageUnit } from '../../packages/sdk/release/test/fixtures/release-content.ts';
import { gateBudgetLine } from '../../scripts/gate-budget-line.ts';
import type { ReleaseOwnerProfile } from '../../scripts/release-transaction/contract.ts';
import type { TransactionEnvironment } from '../../scripts/release-transaction/environment.ts';
import type {
  HostCommand,
  HostCommandInput,
} from '../../scripts/release-transaction/host-command.ts';
import { requireProcess } from './run-process.ts';
import { temporaryRoots } from './temp-root.ts';

const tempRoot = temporaryRoots();

const VERSION = '1.2.3';

/** What a gate command does in a fixture, decided by the test: pass, or throw like a failed gate. */
export interface GateBehaviour {
  /** A native pack control can replace the byte-only origin fixture. */
  pack?: (destination: string) => Promise<void>;
  /** Called with the workspace when `bun run gates` runs; throwing fails the gate. */
  gates?: (workspace: string) => Promise<void>;
  /** Called when `bun run release:smoke` runs; throwing fails it. */
  smoke?: () => Promise<void>;
  /** Why the node cannot hold the smoke beside the gates; absent, it can. */
  noRoomBesideGates?: string;
  /** What the gates print; absent, the last line of a green selective run. */
  gatesOutput?: string;
  /** Seconds the run says it has taken when its gates end; absent, none. */
  elapsedSeconds?: number;
  /** What a gate command writes to its log; absent, the command line. An empty log is refused when the receipt reads it. */
  logContent?: (command: string) => string;
}

export interface TransactionFixture {
  profile: ReleaseOwnerProfile;
  environment: TransactionEnvironment;
  repository: string;
  publicKeyPem: string;
  /** Every command the transaction ran through the host, in order, as the account and the argv. */
  commands: string[];
  /** The headroom, installation-policy and gate-scope questions the transaction asked, in order. */
  questions: string[];
  behaviour: GateBehaviour;
  /** The transaction root of the sealed version. */
  transactionRoot: string;
  /** A host command that counts as one of the transaction's `git status` verifications of the workspace. */
  workspaceVerifications(): number;
}

async function writeSyntheticSuite(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  const sourceSha = 'a'.repeat(40);
  const packages = [];
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const archive = `${name.replace('@', '').replace('/', '-')}-${VERSION}.tgz`;
  const manifest = `${archive}.manifest.json`;
  await writeFile(path.join(directory, archive), `archive:${name}:${VERSION}`);
  const sha256 = await fileSha256(path.join(directory, archive));
  await writeFile(
    path.join(directory, manifest),
    JSON.stringify({ name, version: VERSION, sourceSha, archive, sha256 }),
  );
  packages.push({
    name,
    version: VERSION,
    archive,
    manifest,
    sha256,
    manifestSha256: await fileSha256(path.join(directory, manifest)),
  });
  await writeFile(
    path.join(directory, `stitchdevkit-${VERSION}.manifest.json`),
    JSON.stringify(createSuiteManifest({ version: VERSION, sourceSha, packages })),
  );
}

async function commitFiles(
  repository: string,
  message: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repository, file)), { recursive: true });
    await writeFile(path.join(repository, file), content);
  }
  await writeFile(path.join(repository, '.msg'), `${message}\n`);
  await requireProcess(['git', 'add', '--all', '--', ...Object.keys(files)], repository);
  await requireProcess(['git', 'commit', '-F', '.msg'], repository);
  await requireProcess(['rm', '.msg'], repository);
}

/**
 * A release transaction over a temporary machine: a real repository whose last commit is
 * the version bump, a real signed origin, real git for every repository command, and a
 * host that stands in for the three things a test machine does not have — the gate
 * account, `chown`, and the gate commands themselves (install, the gates, the smoke and
 * the pack, which writes a synthetic suite). Every command the transaction
 * runs is recorded in order, so what ran, and what did not, is something a test reads.
 */
export async function transactionFixture(
  options: {
    commitSubject?: string;
    mirror?: boolean;
    publicationIdentity?: boolean;
    declareContent?: boolean;
    /** A cross-user proof needs a parent both OS accounts can traverse. */
    temporaryBase?: string;
  } = {},
): Promise<TransactionFixture> {
  const root = options.temporaryBase
    ? await tempRoot.under(options.temporaryBase, 'devkit-transaction-')
    : await tempRoot('devkit-transaction-');
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  const repository = path.join(root, 'repository');
  await mkdir(repository, { recursive: true });
  await requireProcess(['git', 'init', '-b', 'main'], repository);
  await requireProcess(
    ['git', 'config', 'user.email', 'release@example.test'],
    repository,
  );
  await requireProcess(['git', 'config', 'user.name', 'Release Test'], repository);
  await commitFiles(repository, 'chore(repo): start the suite at 1.2.2', {
    'package.json': '{"version":"1.2.2"}\n',
    'packages/a/a.ts': '1\n',
    ...(options.publicationIdentity
      ? {
          '.passport.json': JSON.stringify({
            schemaVersion: 1,
            identity: { repositoryId: 'example/suite', project: 'example-suite' },
          }),
        }
      : {}),
  });
  await requireProcess(['git', 'tag', '-a', 'v1.2.2', '-m', '1.2.2'], repository);
  await commitFiles(
    repository,
    options.commitSubject ?? `chore(release): bump the suite to ${VERSION}`,
    {
      'package.json': JSON.stringify({
        version: VERSION,
        ...(options.declareContent ? { releaseUnits: [packageUnit] } : {}),
      }),
      ...(options.declareContent
        ? {
            [packageUnit.manifest]: JSON.stringify({ version: VERSION }),
            [packageUnit.changelog]: `## ${VERSION}\n\nDeliver the accepted package behavior.\n`,
          }
        : {}),
    },
  );
  const candidateSha = await requireProcess(['git', 'rev-parse', 'HEAD'], repository);

  const privateKeyPath = path.join(root, 'keys', 'origin-private.pem');
  const publicKeyPath = path.join(root, 'keys', 'origin-public.pem');
  await generateReleaseOriginIdentity({ privateKeyPath, publicKeyPath });
  const publicKeyPem = await readReleaseOriginPublicKey(publicKeyPath);

  const stateRoot = path.join(root, 'state', 'transactions');
  await mkdir(stateRoot, { recursive: true });
  const now = Date.now();
  const profile: ReleaseOwnerProfile = {
    schemaVersion: 2,
    repositoryRoot: repository,
    originRoot: path.join(root, 'origin'),
    stateRoot,
    publicKeyPath,
    privateKeyPath,
    gateUser: 'build-user',
    channel: 'stable',
    producerId: 'example-producer',
    taggerName: 'Release Operator',
    taggerEmail: 'release@example.test',
    candidateSha,
    version: VERSION,
    sealedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 86_400_000).toISOString(),
    retentionUntil: new Date(now + 172_800_000).toISOString(),
    mirror: { enabled: options.mirror ?? false, remote: 'origin' },
  };

  const commands: string[] = [];
  const questions: string[] = [];
  const behaviour: GateBehaviour = {};
  const environmentVariables = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
  };

  const host: HostCommand = async (input: HostCommandInput) => {
    const [executable, ...args] = input.argv;
    commands.push(`${input.user ? `${input.user}: ` : ''}${input.argv.join(' ')}`);
    if (executable === 'chown') return '';
    if (executable === 'bun') {
      if (args[0] === 'scripts/pack-release.ts' && args[1]) {
        if (behaviour.pack) await behaviour.pack(args[1]);
        else await writeSyntheticSuite(args[1]);
      } else if (args.join(' ') === 'run gates') {
        await behaviour.gates?.(input.cwd);
      } else if (args.join(' ') === 'run release:smoke') {
        await behaviour.smoke?.();
      }
      if (input.logFile) {
        const command = args.join(' ');
        await writeFile(input.logFile, behaviour.logContent?.(command) ?? `${command}\n`);
      }
      return args.join(' ') === 'run gates'
        ? (behaviour.gatesOutput ?? gateBudgetLine('selective', 120, 300))
        : '';
    }
    if (!executable) throw new Error('A transaction command names an executable');
    const outcome = await runFiniteCommand({
      argv: [executable, ...args],
      cwd: input.cwd,
      environment: { declared: environmentVariables },
      descendants: 'terminate-after-leader',
      ...(input.stdin === undefined
        ? {}
        : { stdin: new TextEncoder().encode(input.stdin) }),
      output: { capture: { maxBytes: 1_048_576 } },
      timeoutMs: 60_000,
    });
    if (outcome.exitCode !== 0)
      throw new Error(
        `${executable} exited ${outcome.exitCode}: ${commandText(outcome, 'stderr', { trim: true })}`,
      );
    return commandText(outcome, 'stdout', { trim: true });
  };

  const environment: TransactionEnvironment = {
    host,
    ownerUid: process.getuid?.() ?? 0,
    publicationRoot: path.join(root, 'publication'),
    nodeStateRoot: path.join(root, 'node-state'),
    headroom: async (_profile, need) => {
      questions.push(need.gates ? 'headroom' : 'stands-only');
    },
    installationPolicy: async () => {
      questions.push('installation-policy');
    },
    gateScope: async () => {
      questions.push('gate-scope');
      return { wrapper: [], scope: null, memoryMb: null, held: null };
    },
    scopeMemory: async () => ({ status: 'within-limit' }),
    roomBesideGates: async () => behaviour.noRoomBesideGates ?? null,
    elapsedSeconds: () => behaviour.elapsedSeconds ?? 0,
  };

  return {
    profile,
    environment,
    repository,
    publicKeyPem,
    commands,
    questions,
    behaviour,
    transactionRoot: path.join(stateRoot, VERSION),
    workspaceVerifications: () =>
      commands.filter((command) =>
        command.endsWith('git status --porcelain=v1 --untracked-files=all'),
      ).length,
  };
}
