import { z } from 'zod';
import {
  ambientEnvironmentWith,
  parseJsonOrNull,
  type runFiniteCommand,
} from '../../../../src/index.ts';
import type { RuntimeTarget } from '../../contract/runtime-owner.ts';
import { LAUNCHCTL } from '../../supervisor/launchctl-stage.ts';
import {
  parseLaunchdDomainServices,
  parseLaunchdServiceState,
} from '../../supervisor/launchd-service-state.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import type {
  ObservedTargetListing,
  ObservedTargetSighting,
} from '../target/observed-targets.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';
import { launchdJobPlatform, launchdJobProgram } from './launchd-ownership.ts';
import type { MacosThirdParty } from './macos-third-party.ts';
import {
  createDelegatedManagerAdapter,
  type ManagerObservation,
} from './manager-adapter.ts';
import { assertRuntimeManagerCommandSucceeded } from './manager-command.ts';
import type { MacosSystemJob } from './platform-ownership.ts';
import { runtimeProgramPath } from './program-path.ts';
import { startedAtFromTimestamp } from './start-time.ts';

type LaunchdTarget = Extract<RuntimeTarget, { kind: 'launchd' }>;
/** The two keys a launchd job uses to name its output, and nothing else. */
const LaunchdJobDeclarationSchema = z.looseObject({
  StandardOutPath: z.string().min(1).optional(),
  StandardErrorPath: z.string().min(1).optional(),
});

export function createLaunchdRuntimeAdapter(input: {
  nodeId: string;
  bootId: () => Promise<string>;
  command: typeof runFiniteCommand;
  launchctl?: string;
  /** Where `plutil` is, for a test that has no macOS underneath it. */
  plutil?: string;
  /**
   * The launchd domains this node may enumerate.
   *
   * A domain is not guessable for the same reason a `PM2_HOME` is not: `system`,
   * `user/501` and `gui/501` hold different jobs, the uid belongs to whoever set
   * the machine up, and asking only the caller's own domain would answer about one
   * while reporting on the node. So the node declares them, and an undeclared
   * driver says so by name.
   *
   * Asked with `launchctl print <domain>` rather than `launchctl list`, and that
   * is a deliberate difference from how the rule was first written down. `list`
   * takes no domain: it answers about whichever domain the calling process is in,
   * so reaching `user/501` from a root service would need an `asuser` trampoline —
   * a second way of addressing a domain, beside the one every other call in this
   * adapter already uses. `print <domain>` is the addressing this adapter is built
   * on, and its `services = { … }` block carries the same three columns `list`
   * prints.
   */
  enumerate?: {
    domains: readonly { domain: 'system' | 'user' | 'gui'; osUid: number | null }[];
  };
  /** Whether the operating system itself defines a job; absent off macOS. */
  systemJob?: MacosSystemJob;
  /** Whose software an installed job runs, when a signature or a keg says; absent off macOS. */
  thirdParty?: MacosThirdParty;
}): RuntimeTargetAdapter<LaunchdTarget> {
  const address = (target: LaunchdTarget) =>
    `${target.domain === 'system' ? 'system' : `${target.domain}/${target.osUid}`}/${target.label}`;
  const observe = async (
    target: LaunchdTarget,
    signal: AbortSignal,
  ): Promise<ManagerObservation> => {
    const result = await input.command({
      argv: [input.launchctl ?? LAUNCHCTL, 'print', address(target)],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal,
    });
    if (result.exitCode !== 0) return { status: 'stopped' };
    const pid = hostOutputText(result, 'stdout').match(/\bpid\s*=\s*(\d+)/)?.[1];
    const runs = hostOutputText(result, 'stdout').match(/\bruns\s*=\s*(\d+)/)?.[1] ?? '0';
    if (!pid) return { status: 'stopped' };
    const start = await input.command({
      argv: ['/bin/ps', '-o', 'lstart=', '-p', pid],
      environment: ambientEnvironmentWith({ LC_ALL: 'C', TZ: 'UTC' }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal,
    });
    return {
      status: 'running',
      startToken: `${pid}:${runs}`,
      invocation: runs,
      startedAt:
        start.exitCode === 0
          ? startedAtFromTimestamp(`${hostOutputText(start, 'stdout').trim()} UTC`)
          : null,
    };
  };
  const effect = async (args: string[], target: LaunchdTarget, signal: AbortSignal) =>
    assertRuntimeManagerCommandSucceeded(
      await input.command({
        argv: [input.launchctl ?? LAUNCHCTL, ...args, address(target)],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal,
      }),
    );
  /**
   * Where launchd says this target writes, asked of launchd rather than guessed.
   *
   * Two hops, because neither alone is enough: `launchctl print` names the plist
   * that defines the job, and the plist names the files. The alternative — guessing
   * a conventional path under the user's Library — is the shape of mistake this
   * project keeps removing: a path that is right on the machine it was written on.
   *
   * `plutil` converts the plist to JSON, because a plist may be binary and reading
   * one by hand is a parser nobody here should own. A job that declares no output
   * paths returns nothing and the surface reports the channel unsupported, which is
   * the truth: launchd discards that output.
   */
  const logSources = async (request: {
    target: LaunchdTarget;
    signal: AbortSignal;
  }): Promise<Partial<Record<'out' | 'err' | 'combined', string>>> => {
    const printed = await input.command({
      argv: [input.launchctl ?? LAUNCHCTL, 'print', address(request.target)],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal: request.signal,
    });
    if (printed.exitCode !== 0) return {};
    const plist = hostOutputText(printed, 'stdout').match(
      /^\s*path\s*=\s*(\/.+\.plist)\s*$/m,
    )?.[1];
    if (!plist) return {};
    const converted = await input.command({
      argv: [input.plutil ?? '/usr/bin/plutil', '-convert', 'json', '-o', '-', plist],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal: request.signal,
    });
    if (converted.exitCode !== 0) return {};
    const parsed = LaunchdJobDeclarationSchema.safeParse(
      parseJsonOrNull(hostOutputText(converted, 'stdout')),
    );
    if (!parsed.success) return {};
    const out = parsed.data.StandardOutPath;
    const error = parsed.data.StandardErrorPath;
    /* One file for both streams is one combined channel, as with pm2. */
    if (out !== undefined && out === error) return { combined: out };
    return {
      ...(out === undefined ? {} : { out }),
      ...(error === undefined ? {} : { err: error }),
    };
  };
  /*
   * What launchd is holding in each declared domain.
   *
   * The `services` block of `launchctl print` is three columns — pid, last exit
   * status, label — and a job that is loaded and not running writes `-` where the
   * pid goes. That dash is the reason `--all` is not needed here as it is for
   * systemd: launchd lists the loaded set and nothing else, and a loaded-but-idle
   * job is an address a person acts on.
   *
   * A status column that is neither a pid nor a dash is left `unknown` with what
   * launchd said, rather than folded into `stopped`. The rule is the pm2 rule: a
   * crash and a deliberate stop must not wear one badge.
   */
  const domains = input.enumerate?.domains;
  /*
   * The job asked about itself, for the ones whose plist is not named after their
   * label or who have none. A job launchd will not print has no evidence.
   */
  const printedJobEvidence = async (
    job: string,
    signal: AbortSignal,
  ): Promise<
    Pick<
      ObservedTargetSighting,
      'platform' | 'thirdParty' | 'program' | 'workingDirectory'
    >
  > => {
    // tolerates: a job launchd will not print; it has no evidence ({}), which is what the report shows for it.
    try {
      const printed = await input.command({
        argv: [input.launchctl ?? LAUNCHCTL, 'print', job],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal,
      });
      if (printed.exitCode !== 0) return {};
      const platform = launchdJobPlatform(hostOutputText(printed, 'stdout'));
      if (platform) return { platform };
      const program = launchdJobProgram(hostOutputText(printed, 'stdout'));
      const state = parseLaunchdServiceState(hostOutputText(printed, 'stdout'));
      const thirdParty =
        program && input.thirdParty ? await input.thirdParty(program, signal) : null;
      return {
        ...(thirdParty ? { thirdParty } : {}),
        ...(program ? { program: runtimeProgramPath(program, state.arguments) } : {}),
        ...(state.workingDirectory?.startsWith('/')
          ? { workingDirectory: state.workingDirectory }
          : {}),
      };
    } catch {
      return {};
    }
  };
  const listObserved = async (signal: AbortSignal): Promise<ObservedTargetListing> => {
    if (domains === undefined || domains.length === 0)
      return {
        status: 'unsupported',
        reason:
          'this node declares no launchd domain to enumerate, and a domain cannot be guessed',
      };
    const targets: ObservedTargetSighting[] = [];
    for (const scope of domains) {
      if (scope.domain !== 'system' && scope.osUid === null)
        return {
          status: 'unsupported',
          reason: `the ${scope.domain} domain needs the uid it belongs to, and this node declared none`,
        };
      const target =
        scope.domain === 'system' ? 'system' : `${scope.domain}/${scope.osUid}`;
      const result = await input.command({
        argv: [input.launchctl ?? LAUNCHCTL, 'print', target],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal,
      });
      if (result.exitCode !== 0)
        return {
          status: 'unavailable',
          reason:
            hostOutputText(result, 'stderr').trim() ||
            `launchctl could not print the ${target} domain`,
        };
      const services = parseLaunchdDomainServices(hostOutputText(result, 'stdout'));
      if (services === null)
        return {
          status: 'unavailable',
          reason: `launchctl printed no services block for the ${target} domain`,
        };
      for (const { pid, exit, label } of services) {
        const systemPlatform = input.systemJob ? await input.systemJob(label) : null;
        const evidence = systemPlatform
          ? { platform: systemPlatform }
          : input.systemJob
            ? await printedJobEvidence(`${target}/${label}`, signal)
            : {};
        targets.push({
          ...evidence,
          identity: label,
          status: /^\d+$/.test(pid) ? 'running' : pid === '-' ? 'stopped' : 'unknown',
          ...(exit === '0' ? {} : { detail: `last exit status ${exit}` }),
          target: {
            kind: 'launchd',
            domain: scope.domain,
            osUid: scope.osUid,
            label,
          },
        });
      }
    }
    return { status: 'listed', targets };
  };
  return createDelegatedManagerAdapter({
    nodeId: input.nodeId,
    bootId: input.bootId,
    identity: (target) =>
      `launchd:${target.domain}:${target.osUid ?? '-'}:${target.label}`,
    listObserved,
    logSources,
    observe,
    start: (target, signal) => effect(['kickstart'], target, signal),
    stop: (target, signal) => effect(['kill', 'SIGTERM'], target, signal),
  });
}
