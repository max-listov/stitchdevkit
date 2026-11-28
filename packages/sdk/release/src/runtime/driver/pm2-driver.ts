import path from 'node:path';
import { z } from 'zod';
import { ambientEnvironmentWith, type runFiniteCommand } from '../../../../src/index.ts';
import type { RuntimePlatformOwner } from '../../contract/runtime-attribution.ts';
import type { RuntimeTarget } from '../../contract/runtime-owner.ts';
import { parsePm2Jlist } from '../../foreign-text/pm2.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import type {
  ObservedTargetListing,
  ObservedTargetSighting,
} from '../target/observed-targets.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';
import {
  createDelegatedManagerAdapter,
  type ManagerObservation,
} from './manager-adapter.ts';
import { assertRuntimeManagerCommandSucceeded } from './manager-command.ts';
import { startedAtFromEpochMs } from './start-time.ts';

type Pm2Target = Extract<RuntimeTarget, { kind: 'pm2' }>;
const Pm2EntrySchema = z.object({
  pm_id: z.number().int().optional(),
  /* What a person reads; the slot number is what the target carries. */
  name: z.string().optional(),
  pid: z.number().int().optional(),
  pm2_env: z
    .object({
      status: z.string().optional(),
      pm_uptime: z.number().optional(),
      /* Where PM2 itself says this process writes; two files, rotated apart. */
      pm_out_log_path: z.string().optional(),
      pm_err_log_path: z.string().optional(),
      /* The directory PM2 started the process in; ties it to a deployment root. */
      pm_cwd: z.string().optional(),
      /* PM2's own mark on a module it installed with `pm2 install`. */
      pmx_module: z.boolean().optional(),
      pm_exec_path: z.string().optional(),
    })
    .optional(),
});

/**
 * A module PM2 installed into its own home, as PM2's rather than a product's.
 *
 * Both halves are asked: PM2 marks the entry as a module, and the program it runs
 * lies under the home's `modules` directory, which `pm2 install` fills and nothing
 * a project starts is placed in. Either alone is a claim a process can make.
 */
function pm2Module(
  entry: z.infer<typeof Pm2EntrySchema>,
  managerScope: string,
): RuntimePlatformOwner | undefined {
  const program = entry.pm2_env?.pm_exec_path;
  if (entry.pm2_env?.pmx_module !== true || entry.name === undefined || !program)
    return undefined;
  const relative = path.relative(path.join(managerScope, 'modules'), program);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative))
    return undefined;
  return { evidence: 'pm2-module', packages: [entry.name], path: program };
}

/** The rows `pm2 jlist` printed, as far as this adapter reads them. */
function jlistEntries(result: Parameters<typeof hostOutputText>[0]) {
  return z.array(Pm2EntrySchema).parse(parsePm2Jlist(hostOutputText(result, 'stdout')));
}

function moduleOf(entry: z.infer<typeof Pm2EntrySchema>, managerScope: string) {
  const platform = pm2Module(entry, managerScope);
  return platform ? { platform } : {};
}

export function createPm2RuntimeAdapter(input: {
  nodeId: string;
  bootId: () => Promise<string>;
  command: typeof runFiniteCommand;
  pm2Command: string;
  /**
   * The PM2 homes this node may enumerate, and whose uid each one answers as.
   *
   * Enumeration needs what a single target carries in its own fields and there is
   * no target to read them from. A `PM2_HOME` cannot be guessed: it is a path on
   * somebody's machine, PM2 keeps a separate process list per home, and picking
   * the caller's default would answer about one home while a node runs several.
   * That is the platform literal this project removed from the pm2 driver once
   * already, in 0.135.0, and inventing it here for the sake of a non-empty list
   * would be the same defect wearing a listing's clothes.
   *
   * So the node declares the areas, and without a declaration the driver says so
   * by name — `unsupported` with a reason an operator can act on, which is a
   * different answer from the driver that cannot enumerate at all.
   */
  enumerate?: {
    scopes: readonly { managerScope: string; osUid: number }[];
  };
}): RuntimeTargetAdapter<Pm2Target> {
  /*
   * PM2 is reached through a PATH this node states, not through whatever its
   * service manager happened to hand it.
   *
   * `pm2` is a script with `#!/usr/bin/env node`, so running it needs `node` to
   * be findable — and under launchd the process inherits a four-entry PATH that
   * does not include where Homebrew keeps node. Measured on a live macOS node:
   * the target registered, the catalog showed it, and the state came back
   * `blocked` with `env: node: No such file or directory` while the service was
   * running perfectly. Linux hid the same dependency because `node` happens to
   * sit in `/usr/bin`, which is on every default path.
   *
   * So the PATH is composed here: what the process already had, then the
   * directory the declared `pm2` itself lives in, then this platform's ordinary
   * locations. A directory that does not exist costs nothing to name, and the
   * node stops depending on a fact nobody declared.
   */
  const searchPath = (): string => {
    const platform = process.platform;
    const ordinary =
      platform === 'darwin'
        ? [
            '/opt/homebrew/bin',
            '/usr/local/bin',
            '/usr/bin',
            '/bin',
            '/usr/sbin',
            '/sbin',
          ]
        : ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    const inherited = (Bun.env.PATH ?? '').split(':').filter((entry) => entry !== '');
    return [...new Set([...inherited, path.dirname(input.pm2Command), ...ordinary])].join(
      ':',
    );
  };
  const managerHome = (target: Pm2Target): string => {
    if (!path.isAbsolute(target.managerScope))
      throw new Error('pm2-manager-scope-must-be-an-absolute-pm2-home');
    return target.managerScope;
  };
  const environment = (target: Pm2Target) => ({
    PM2_HOME: managerHome(target),
    PATH: searchPath(),
  });
  /** One `pm2 jlist` of one PM2 home: every question this adapter asks of the daemon's list. */
  const jlist = (managerScope: string, signal: AbortSignal) =>
    input.command({
      argv: [input.pm2Command, 'jlist'],
      environment: ambientEnvironmentWith({
        PM2_HOME: managerScope,
        PATH: searchPath(),
      }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal,
    });
  const observe = async (
    target: Pm2Target,
    signal: AbortSignal,
  ): Promise<ManagerObservation> => {
    const result = await jlist(managerHome(target), signal);
    if (result.exitCode !== 0)
      return {
        status: 'unknown',
        reason: hostOutputText(result, 'stderr').trim() || 'PM2 target is unavailable',
      };
    const entry = jlistEntries(result).find(
      (candidate) => candidate.pm_id === target.pmId,
    );
    if (entry?.pm2_env?.status === 'online' && entry.pm2_env.pm_uptime) {
      return {
        status: 'running',
        startToken: `${entry.pid ?? 0}:${entry.pm2_env.pm_uptime}`,
        invocation: String(entry.pm2_env.pm_uptime),
        startedAt: startedAtFromEpochMs(entry.pm2_env.pm_uptime),
      };
    }
    /*
     * `errored` is not `stopped`, and neither is a target mid-transition.
     *
     * Everything that was not exactly online used to answer `stopped`, so a
     * process that crashed and a process someone stopped on purpose produced the
     * same word — and the first consumer of this adapter is a panel where a
     * person looks at one badge and has to know which of the two happened. The
     * contract already has the third answer and the systemd adapter uses it:
     * `unknown` carries a reason. PM2's own state goes into that reason rather
     * than being flattened into a verdict this adapter cannot support.
     */
    const observed = entry?.pm2_env?.status ?? null;
    if (observed === null) return { status: 'stopped' };
    if (observed === 'stopped' || observed === 'stopping') {
      return observed === 'stopped'
        ? { status: 'stopped' }
        : { status: 'unknown', reason: `pm2 status: ${observed}` };
    }
    return { status: 'unknown', reason: `pm2 status: ${observed}` };
  };
  const effect = async (verb: 'start' | 'stop', target: Pm2Target, signal: AbortSignal) =>
    assertRuntimeManagerCommandSucceeded(
      await input.command({
        argv: [input.pm2Command, verb, String(target.pmId)],
        environment: ambientEnvironmentWith(environment(target)),
        // `pm2 start` and `pm2 stop` talk to the PM2 daemon, which runs in a session of its own.
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal,
      }),
    );
  /*
   * PM2 writes two files and rotates them apart, so the channels are named
   * separately and no combined channel is offered: merging them would need a
   * shared clock they do not have, and an invented order is the same false green
   * as an invented verdict.
   */
  const logSources = async (request: { target: Pm2Target; signal: AbortSignal }) => {
    const result = await jlist(managerHome(request.target), request.signal);
    if (result.exitCode !== 0) return {};
    const entry = jlistEntries(result).find(
      (candidate) => candidate.pm_id === request.target.pmId,
    );
    const out = entry?.pm2_env?.pm_out_log_path;
    const error = entry?.pm2_env?.pm_err_log_path;
    /*
     * PM2 lets one file hold both channels: give the same path to out and err and
     * the process writes its two streams into one place. Such a target has one
     * channel, not two, and saying otherwise would hand the same file over twice
     * — the reader would see every line duplicated and conclude the service is
     * talkative rather than that the node miscounted its channels. Which channels
     * exist is therefore a property of the target, not of the kind.
     */
    if (out !== undefined && out === error) return { combined: out };
    return {
      ...(out === undefined ? {} : { out }),
      ...(error === undefined ? {} : { err: error }),
    };
  };
  /*
   * What PM2 is holding in each declared home, asked without a name.
   *
   * `jlist` is the same command `observe` reads, so nothing new is learnt about
   * PM2's shape here — what is new is that the question is asked once per declared
   * home instead of once per declared target. A home that answers badly makes the
   * whole listing `unavailable` with PM2's own words rather than a short list that
   * silently omits it: a partial list is the empty-list lie at a smaller scale.
   */
  const scopes = input.enumerate?.scopes;
  const listObserved = async (signal: AbortSignal): Promise<ObservedTargetListing> => {
    if (scopes === undefined || scopes.length === 0)
      return {
        status: 'unsupported',
        reason:
          'this node declares no pm2 home to enumerate, and a PM2_HOME cannot be guessed',
      };
    const targets: ObservedTargetSighting[] = [];
    for (const scope of scopes) {
      if (!path.isAbsolute(scope.managerScope))
        return {
          status: 'unsupported',
          reason: `${scope.managerScope} is not an absolute PM2_HOME`,
        };
      const result = await jlist(scope.managerScope, signal);
      if (result.exitCode !== 0)
        return {
          status: 'unavailable',
          reason:
            hostOutputText(result, 'stderr').trim() ||
            'pm2 could not list its applications',
        };
      let entries: z.infer<typeof Pm2EntrySchema>[];
      try {
        entries = jlistEntries(result);
      } catch (error) {
        return {
          status: 'unavailable',
          reason:
            error instanceof Error
              ? `pm2 jlist was unreadable: ${error.message.split('\n')[0]}`
              : 'pm2 jlist was unreadable',
        };
      }
      for (const entry of entries) {
        if (entry.pm_id === undefined || entry.name === undefined) continue;
        targets.push({
          identity: entry.name,
          /*
           * `errored` is not `stopped` here either, and the same three answers are
           * kept: a crash and a deliberate stop must not wear one badge.
           */
          status:
            entry.pm2_env?.status === 'online'
              ? 'running'
              : entry.pm2_env?.status === 'stopped' || entry.pm2_env?.status === undefined
                ? 'stopped'
                : 'unknown',
          ...(entry.pm2_env?.status === undefined
            ? {}
            : { detail: `pm2 status: ${entry.pm2_env.status}` }),
          target: {
            kind: 'pm2',
            managerScope: scope.managerScope,
            osUid: scope.osUid,
            pmId: entry.pm_id,
          },
          ...(entry.pm2_env?.pm_cwd === undefined
            ? {}
            : { workingDirectory: entry.pm2_env.pm_cwd }),
          ...(entry.pm2_env?.pm_exec_path ? { program: entry.pm2_env.pm_exec_path } : {}),
          ...moduleOf(entry, scope.managerScope),
        });
      }
    }
    return { status: 'listed', targets };
  };
  return createDelegatedManagerAdapter({
    nodeId: input.nodeId,
    bootId: input.bootId,
    listObserved,
    logSources,
    /*
     * PM2 reuses `pm_id` after a delete, so this identity is stable for as long
     * as the application keeps its slot and no longer. A target that was deleted
     * and recreated may be handed a number that once meant something else, which
     * is why the run binding carries an observed start token beside it rather
     * than trusting the number alone.
     */
    identity: (target) => `pm2:${target.managerScope}:${target.osUid}:${target.pmId}`,
    observe,
    start: (target, signal) => effect('start', target, signal),
    stop: (target, signal) => effect('stop', target, signal),
  });
}
