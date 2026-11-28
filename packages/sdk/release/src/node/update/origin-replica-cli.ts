#!/usr/bin/env bun

import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import {
  readConsumerOriginProfile,
  readOriginFreshness,
  replicateReleaseOrigin,
} from '../../../../src/index.ts';
import { bindMachineToOrigin } from '../../host-apps/origin-binding.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../release/cli-arguments.ts';

/**
 * Take a delivered tree into this machine's authority, or say what the
 * authority currently holds.
 *
 * What carries the bytes is deliberately not this command's business. A mount,
 * a directory a file transfer just wrote, a second store on the same disk — all
 * of them are the same thing here: an unverified tree at a path. The carrier
 * moves bytes; the key decides authority; and the receipt written afterwards is
 * what lets a reader tell a copy that is current from one that stopped being
 * updated, which by eye is not possible at all.
 *
 * `--bind` makes this store the machine's declared authority afterwards. It is
 * here rather than only in the installer because binding through the installer
 * means recompiling the whole surface — fifteen standalone binaries, minutes on
 * a small node — to write one small file, and a mechanism that expensive is one
 * an operator postpones. It refuses a store offering less than the build the
 * node already runs, exactly as the installer does.
 */

export async function runNodeOriginReplica(input: {
  args: string[];
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  targetRoot?: string;
  write?: (value: string) => void;
  now?: Date;
}): Promise<void> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--from': 'string',
    '--to': 'string',
    '--source': 'string',
    '--trust-key': 'string',
    '--bind': 'flag',
    '--allow-behind-origin': 'flag',
  });
  const where = {
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
  };
  const write = input.write ?? console.log;
  const profile = await readConsumerOriginProfile(where);
  /*
   * The bootstrap case is the one that matters. A machine with no store cannot
   * be bound to one, and a machine bound to a store that is behind is exactly
   * what the binding refuses — so the first replica has to be adoptable before
   * any binding exists. Naming the trust key on the command line is how an
   * operator says which key decides, and it is the only thing that decides:
   * whatever carried the tree is verified against it either way.
   */
  const declaredKey = nodeOption(AbsolutePathSchema.optional(), options, '--trust-key');
  const publicKeyPem =
    profile.status === 'installed'
      ? profile.publicKeyPem
      : declaredKey === undefined
        ? null
        : await Bun.file(declaredKey).text();
  if (publicKeyPem === null) {
    write(
      JSON.stringify({
        schema: 'node-origin-replica/v1',
        status: 'unbound',
        detail: `this machine is not bound to a signed origin (${profile.status}) and no --trust-key was given`,
      }),
    );
    return;
  }
  const declaredTarget =
    options['--to'] ??
    (profile.status === 'installed' ? profile.profile.originRoot : undefined);
  if (declaredTarget === undefined) {
    throw new NodeCliUsageError(
      'An unbound machine needs --to to say where the replica lives',
      null,
    );
  }
  const targetRoot = nodeOption(AbsolutePathSchema, { '--to': declaredTarget }, '--to');
  if (options['--from'] === undefined) {
    write(
      JSON.stringify({
        schema: 'node-origin-replica/v1',
        status: 'read',
        freshness: await readOriginFreshness({
          originRoot: targetRoot,
          publicKeyPem,
          ...(input.now ? { now: input.now } : {}),
        }),
      }),
    );
    return;
  }
  const outcome = await replicateReleaseOrigin({
    sourceRoot: nodeOption(AbsolutePathSchema, options, '--from'),
    targetRoot,
    publicKeyPem,
    source: nodeOption(
      z.string().min(1).max(512),
      options,
      '--source',
      String(options['--from']),
    ),
    ...(input.now ? { now: input.now } : {}),
  });
  if (outcome.status !== 'replicated' && outcome.status !== 'already-current') {
    write(JSON.stringify({ schema: 'node-origin-replica/v1', ...outcome }));
    return;
  }
  const binding =
    options['--bind'] === undefined
      ? null
      : await bindMachineToOrigin({
          originRoot: targetRoot,
          publicKeyPath: AbsolutePathSchema.parse(
            declaredKey ??
              (profile.status === 'installed' ? profile.profile.publicKeyPath : ''),
          ),
          ...where,
          ...(input.now ? { now: input.now } : {}),
          ...(await installedVersionOf(where)),
          ...(options['--allow-behind-origin'] === undefined
            ? {}
            : { allowBehind: true }),
        });
  write(JSON.stringify({ schema: 'node-origin-replica/v1', ...outcome, binding }));
}

/**
 * What this node currently runs, when it can be read.
 *
 * The binding refusal compares against the installed build rather than a
 * declared threshold, and a node with nothing installed yet has no number to
 * compare — so it binds, which is right: a fresh machine has no version to be
 * behind.
 */
async function installedVersionOf(where: {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  targetRoot?: string;
}): Promise<{ installedVersion?: string }> {
  const installed = await readInstalledAppsVersion(
    hostAppsPlatformPaths(where).libraryRoot,
  );
  return installed === null ? {} : { installedVersion: installed };
}

if (import.meta.main)
  await runNodeCommandMain('node-origin-replica', () =>
    runNodeOriginReplica({ args: Bun.argv.slice(2) }),
  );
