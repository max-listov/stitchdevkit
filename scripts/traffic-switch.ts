import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  hostTrafficSwitchArchitecture,
  TRAFFIC_SWITCH_ARCHITECTURES,
  type TrafficSwitchArchitecture,
  trafficSwitchAssetName,
} from '../packages/sdk/release/src/traffic-switch/node-install.ts';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import { readGateSelection } from './gate-selection.ts';
import { trimGoBuildCache } from './go-build-cache.ts';
import {
  ensureGoToolchain,
  type GoToolchain,
  GoToolchainRefusal,
  privateDirectory,
} from './go-toolchain.ts';

/**
 * The traffic switch's own stage and its builds, on the pinned toolchain.
 *
 * `check` is the gate's Go stage and the clean runner's: the tree is formatted (`gofmt -l` says
 * nothing), `go vet` is quiet and `go test -race` passes. `build` makes the static binaries a
 * release ships. Every Go command runs with its build cache and module path inside a directory the
 * run owns, without network, and with the compiler the toolchain declaration names.
 */

/** The module's directory in the repository. */
export const TRAFFIC_SWITCH_SOURCE = path.resolve(import.meta.dir, '../traffic-switch');

/**
 * This machine's architecture, as the switch's assets name it, for a build that must have one:
 * the package's `hostTrafficSwitchArchitecture` answers null where no asset is built.
 */
export function requireHostTrafficSwitchArchitecture(
  arch: string = process.arch,
): TrafficSwitchArchitecture {
  const known = hostTrafficSwitchArchitecture(arch);
  if (known === null) throw new Error(`traffic-switch-architecture-unknown: ${arch}`);
  return known;
}

/** Paths a change to which the Go stage owes a run for. */
const OWNED_PATHS = [
  'traffic-switch/',
  'scripts/go-toolchain.ts',
  'scripts/traffic-switch.ts',
];

interface GoRun {
  toolchain: GoToolchain;
  work: string;
}

const goBuildCacheOf = (work: string) => path.join(work, 'go-cache');

function goEnvironment(
  run: GoRun,
  extra: Record<string, string>,
): Record<string, string> {
  return {
    PATH: `${path.join(run.toolchain.goroot, 'bin')}:${Bun.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: run.work,
    GOROOT: run.toolchain.goroot,
    GOCACHE: goBuildCacheOf(run.work),
    GOPATH: path.join(run.work, 'go-path'),
    GOFLAGS: '-mod=mod',
    /* A go.work in any ancestor of the sources (the gate's scratch under /tmp) is not this module's. */
    GOWORK: 'off',
    GOPROXY: 'off',
    GOTOOLCHAIN: 'local',
    GOTELEMETRY: 'off',
    CGO_ENABLED: '0',
    ...extra,
  };
}

async function go(
  run: GoRun,
  argv: [string, ...string[]],
  extra: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const outcome = await runFiniteCommand({
    argv,
    cwd: TRAFFIC_SWITCH_SOURCE,
    environment: { declared: goEnvironment(run, extra) },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 16 * 1024 * 1024 } },
    timeoutMs: 10 * 60_000,
  });
  return {
    exitCode: outcome.exitCode ?? 1,
    stdout: commandText(outcome, 'stdout', { trim: false }),
    stderr: commandText(outcome, 'stderr', { trim: false }),
  };
}

/**
 * Run Go commands with their build cache in `work`, or by default in the caller's own toolchain
 * cache (mode 700 under it), never in the machine copy others read: inside a gate that is the
 * run's scratch, so every Go command of one gate
 * run shares one cache and none outlives it. Go's cache is addressed by content and safe to share
 * between concurrent builds, but its objects are linked into the binary unchecked, so it is held
 * to the toolchain's rule: private to the caller, or refused. After the body the cache is brought
 * back under its limit (`trimGoBuildCache`).
 */
async function withGoRun<T>(
  work: string | undefined,
  body: (run: GoRun) => Promise<T>,
): Promise<T> {
  const toolchain = await ensureGoToolchain();
  const root = await privateDirectory(work ?? path.join(toolchain.cacheRoot, 'go-work'));
  try {
    return await body({ toolchain, work: root });
  } finally {
    await trimGoBuildCache(goBuildCacheOf(root));
  }
}

/**
 * Build one static binary of the switch. The flags make the bytes a function of the source, the
 * toolchain and the version alone: no path (`-trimpath`), no VCS stamp (`-buildvcs=false`), no
 * symbol table or DWARF (`-s -w`), no cgo.
 */
export async function buildTrafficSwitchBinary(input: {
  version: string;
  arch: TrafficSwitchArchitecture;
  output: string;
  /** Where the build cache lives; the run's shared Go cache when absent. */
  work?: string;
  /**
   * Build tags and `main.<name>` string values beside the version, for a variant a test builds
   * (`devkit_test_crash`); a release passes neither.
   */
  tags?: readonly string[];
  variables?: Readonly<Record<string, string>>;
}): Promise<string> {
  const variables = Object.entries(input.variables ?? {})
    .map(([name, value]) => ` -X main.${name}=${value}`)
    .join('');
  return await withGoRun(input.work, async (run) => {
    const built = await go(
      run,
      [
        run.toolchain.go,
        'build',
        '-trimpath',
        '-buildvcs=false',
        ...(input.tags?.length ? ['-tags', input.tags.join(',')] : []),
        '-ldflags',
        `-s -w -X main.version=${input.version}${variables}`,
        '-o',
        input.output,
        './cmd/devkit-switch',
      ],
      { GOOS: 'linux', GOARCH: input.arch },
    );
    if (built.exitCode !== 0)
      throw new Error(
        `traffic-switch-build-failed: linux/${input.arch} ${input.version}\n${built.stderr}`,
      );
    return input.output;
  });
}

interface TrafficSwitchCheckStep {
  readonly step: 'gofmt' | 'vet' | 'test-race';
  readonly ok: boolean;
  readonly seconds: number;
  readonly output: string;
}

/** `gofmt -l`, `go vet ./...` and `go test -race ./...`, each judged on its own. */
async function checkTrafficSwitch(
  input: { work?: string } = {},
): Promise<TrafficSwitchCheckStep[]> {
  return await withGoRun(input.work, async (run) => {
    const timed = async (
      step: TrafficSwitchCheckStep['step'],
      argv: [string, ...string[]],
      judge: (result: { exitCode: number; stdout: string }) => boolean,
      extra: Record<string, string> = {},
    ): Promise<TrafficSwitchCheckStep> => {
      const started = performance.now();
      const result = await go(run, argv, extra);
      return {
        step,
        ok: judge(result),
        seconds: (performance.now() - started) / 1000,
        output: `${result.stdout}${result.stderr}`.trim(),
      };
    };
    /* `gofmt -l` exits 0 whatever it lists, so its verdict is its silence. */
    /* The race detector is cgo: it needs the C compiler a Linux runner carries. */
    return await Promise.all([
      timed(
        'gofmt',
        [run.toolchain.gofmt, '-l', '.'],
        (result) => result.exitCode === 0 && result.stdout.trim() === '',
      ),
      timed('vet', [run.toolchain.go, 'vet', './...'], (result) => result.exitCode === 0),
      timed(
        'test-race',
        [run.toolchain.go, 'test', '-race', '-count=1', './...'],
        (result) => result.exitCode === 0,
        { CGO_ENABLED: '1' },
      ),
    ]);
  });
}

/** Whether a gate run that selects owes this stage: a change under the module or its machinery. */
async function owed(): Promise<{ owed: boolean; reason: string }> {
  const selection = await readGateSelection();
  if (selection.mode === 'full') return { owed: true, reason: selection.reason };
  const touched = selection.changed.filter((file) =>
    OWNED_PATHS.some((owned) => file === owned || file.startsWith(owned)),
  );
  return touched.length > 0
    ? { owed: true, reason: `${touched.length} file(s) of the switch changed` }
    : { owed: false, reason: 'nothing of the switch changed since the release' };
}

const USAGE =
  'Usage: bun scripts/traffic-switch.ts check [--work <dir>] | build --version <v> --out <dir> [--arch amd64,arm64] [--work <dir>]';

function flagsOf(args: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!flag?.startsWith('--') || value === undefined) {
      console.error(USAGE);
      process.exit(2);
    }
    flags.set(flag, value);
  }
  return flags;
}

async function main(): Promise<void> {
  const [command, ...rest] = Bun.argv.slice(2);
  const flags = flagsOf(rest);
  const work = flags.get('--work');
  if (command === 'check') {
    const scope = await owed();
    if (!scope.owed) {
      console.log(`→ traffic switch: owes nothing — ${scope.reason}`);
      process.exit(0);
    }
    const steps = await checkTrafficSwitch(work === undefined ? {} : { work });
    for (const step of steps) {
      console.log(
        `  ${step.step.padEnd(10)} ${step.seconds.toFixed(1).padStart(6)}s  ${step.ok ? 'ok' : 'FAILED'}`,
      );
      if (!step.ok) console.log(step.output);
    }
    const failed = steps.filter((step) => !step.ok).map((step) => step.step);
    if (failed.length > 0) {
      console.error(`traffic-switch-check-failed: ${failed.join(', ')}`);
      process.exit(1);
    }
  } else if (command === 'build') {
    const version = flags.get('--version');
    const out = flags.get('--out');
    if (version === undefined || out === undefined) {
      console.error(USAGE);
      process.exit(2);
    }
    const requested = (
      flags.get('--arch') ?? TRAFFIC_SWITCH_ARCHITECTURES.join(',')
    ).split(',');
    await mkdir(out, { recursive: true });
    for (const name of requested) {
      const arch = TRAFFIC_SWITCH_ARCHITECTURES.find((known) => known === name);
      if (arch === undefined) {
        console.error(`traffic-switch-architecture-unknown: ${name}`);
        process.exit(2);
      }
      const output = path.join(path.resolve(out), trafficSwitchAssetName(version, arch));
      await buildTrafficSwitchBinary({
        version,
        arch,
        output,
        ...(work === undefined ? {} : { work }),
      });
      console.log(output);
    }
  } else {
    console.error(USAGE);
    process.exit(2);
  }
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    /* A refusal is said as the operator acts on it; anything else keeps its stack. */
    if (!(error instanceof GoToolchainRefusal)) throw error;
    console.error(error.message);
    process.exit(1);
  });
