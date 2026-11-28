import { rm } from 'node:fs/promises';
import path from 'node:path';
import { runFiniteCommand, writeFileExactMode } from '../../../src/index.ts';
import { LAUNCHCTL } from '../supervisor/launchctl-stage.ts';

/**
 * A detached release owned by launchd, as `systemd-run` owns one on Linux.
 *
 * A release started over a connection must outlive it, so a service manager has to own the
 * process. macOS has launchd: the guardian writes a one-shot job (`RunAtLoad`, never kept
 * alive) and bootstraps it into the domain of the account that runs the release — `system`
 * for root, the console session (`gui/<uid>`) when there is one, else the background session
 * (`user/<uid>`). `AbandonProcessGroup` keeps the engine's helpers alive when the job's own
 * process ends, as a transient unit's do. The job removes its plist and boots itself out when
 * the guardian it runs returns, so no label outlives the release.
 */

/** Where a Mac keeps its programs, after the directories the release names itself. */
const LAUNCHD_ORDINARY_PATH = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

/**
 * The node scope a release runs in, carried from the launcher into the job. launchd starts a job
 * with nothing of its caller's environment, so a release launched for a node rooted elsewhere, or
 * for another PM2 home, would read and write the account's own node state instead: measured on a
 * Mac, a staged node's release wrote the account's `deployment-roots.json`.
 */
const LAUNCHD_CARRIED_ENVIRONMENT: readonly string[] = ['DEVKIT_NODE_ROOT', 'PM2_HOME'];

/**
 * What the job runs with: the home and bun the launcher resolved, a PATH that finds bun itself
 * (a Mac's bun lives in the account's `~/.bun/bin`) and Homebrew's `node` that `pm2` runs on,
 * and the node scope of the launcher.
 */
export function launchdReleaseEnvironment(input: {
  home: string;
  bun: string;
  caller: Readonly<Record<string, string | undefined>>;
}): Array<[string, string]> {
  const inherited = (input.caller.PATH ?? '')
    .split(':')
    .filter((entry) => entry.startsWith('/'));
  const searchPath = [
    ...new Set([path.dirname(input.bun), ...inherited, ...LAUNCHD_ORDINARY_PATH]),
  ].join(':');
  const carried = LAUNCHD_CARRIED_ENVIRONMENT.flatMap((name): Array<[string, string]> => {
    const value = input.caller[name];
    return value ? [[name, value]] : [];
  });
  return [
    ['PATH', searchPath],
    ['HOME', input.home],
    ['DEVKIT_RELEASE_BUN', input.bun],
    ...carried,
  ];
}

/** What the job runs once launchd starts it, and how it leaves. */
const JOB_SHELL = [
  'domain_label=$1; plist=$2; shift 2',
  '"$@"; status=$?',
  'rm -f "$plist"',
  `${LAUNCHCTL} bootout "$domain_label" >/dev/null 2>&1 &`,
  'exit "$status"',
].join('\n');

export function launchdReleaseLabel(invocationId: string): string {
  return `com.stitchdevkit.release.${invocationId}`;
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** The plist of one detached release: `argv` runs under `bash` with the self-removal around it. */
export function launchdReleasePlist(input: {
  label: string;
  domain: string;
  plistFile: string;
  environment: ReadonlyArray<readonly [string, string]>;
  argv: readonly string[];
}): string {
  const program = [
    '/bin/bash',
    '-c',
    JOB_SHELL,
    'stitchdevkit-release',
    `${input.domain}/${input.label}`,
    input.plistFile,
    ...input.argv,
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${xml(input.label)}</string>`,
    '<key>ProgramArguments</key><array>',
    ...program.map((argument) => `<string>${xml(argument)}</string>`),
    '</array>',
    '<key>EnvironmentVariables</key><dict>',
    ...input.environment.map(
      ([name, value]) => `<key>${xml(name)}</key><string>${xml(value)}</string>`,
    ),
    '</dict>',
    '<key>RunAtLoad</key><true/>',
    '<key>KeepAlive</key><false/>',
    '<key>AbandonProcessGroup</key><true/>',
    '<key>StandardOutPath</key><string>/dev/null</string>',
    '<key>StandardErrorPath</key><string>/dev/null</string>',
    '</dict></plist>',
    '',
  ].join('\n');
}

type Launchctl = (args: string[]) => Promise<{ exitCode: number | null; stderr: string }>;

/*
 * Only the exit code and the reason are read: `launchctl print` of a session domain writes the
 * whole domain (measured, 126 KiB on a working Mac), which a captured stdout refused as over its
 * budget. stdout is let go; the tail of stderr names a refusal.
 */
async function launchctl(args: string[]) {
  let stderr = '';
  const result = await runFiniteCommand({
    argv: [LAUNCHCTL, ...args],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: {
      stream: (bytes, channel) => {
        if (channel === 'stderr')
          stderr = `${stderr}${new TextDecoder().decode(bytes)}`.slice(-4096);
      },
    },
    timeoutMs: 30_000,
  });
  return { exitCode: result.exitCode, stderr: stderr.trim() };
}

/** The launchd domain a release of account `uid` belongs in. */
export async function launchdReleaseDomain(
  uid: number,
  run: Launchctl = launchctl,
): Promise<string> {
  if (uid === 0) return 'system';
  return (await run(['print', `gui/${uid}`])).exitCode === 0
    ? `gui/${uid}`
    : `user/${uid}`;
}

/**
 * The guardian's `launchd <id> <sha> <home> <bun> <argv…>` after its id and sha: the home and the
 * bun the job runs with, then the command it runs. The launcher writes them in this order.
 */
export function launchdJobArguments(argv: readonly string[]): {
  home: string;
  bun: string;
  job: string[];
} {
  const [home, bun, ...job] = argv;
  if (!home || !bun || job.length === 0 || !home.startsWith('/') || !bun.startsWith('/'))
    throw new Error('launcher-launchd-arguments-refused');
  return { home, bun, job };
}

/** Hand `argv` to launchd as a one-shot job; the plist lives in the launcher's evidence root. */
export async function submitLaunchdRelease(input: {
  root: string;
  invocationId: string;
  home: string;
  bun: string;
  argv: readonly string[];
  uid?: number;
  run?: Launchctl;
  /** The launcher's environment the job's PATH and node scope come from. */
  caller?: Readonly<Record<string, string | undefined>>;
}): Promise<void> {
  const run = input.run ?? launchctl;
  const uid = input.uid ?? process.getuid?.() ?? 0;
  const label = launchdReleaseLabel(input.invocationId);
  const domain = await launchdReleaseDomain(uid, run);
  const plistFile = path.join(input.root, 'launchd.plist');
  await writeFileExactMode(
    plistFile,
    launchdReleasePlist({
      label,
      domain,
      plistFile,
      environment: launchdReleaseEnvironment({
        home: input.home,
        bun: input.bun,
        caller: input.caller ?? Bun.env,
      }),
      argv: input.argv,
    }),
    { mode: 0o644 },
  );
  const bootstrap = await run(['bootstrap', domain, plistFile]).catch(
    async (error: unknown) => {
      /* A launchctl that did not run at all leaves nothing behind either. */
      await rm(plistFile, { force: true });
      throw error;
    },
  );
  if (bootstrap.exitCode !== 0) {
    await rm(plistFile, { force: true });
    throw new Error(
      `release-detach-launchd-refused: launchctl bootstrap ${domain} exited ${bootstrap.exitCode}${bootstrap.stderr ? `: ${bootstrap.stderr}` : ''}`,
    );
  }
}
