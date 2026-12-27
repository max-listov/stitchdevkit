#!/usr/bin/env bun

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { type Actor, parseActorSpec } from '../../../src/actor.ts';
import { machineFolders } from '../../../src/devkit-folders.ts';
import { ReleaseAttemptNumberSchema } from '../../../src/release-observability.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { runNodeCommandMain } from '../node/commands/answer.ts';
import {
  NodeCliUsageError,
  nodeJsonOption,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import { ReleaseContentSchema } from '../release/content-contract.ts';
import { ReleaseIntentDeclarationSchema } from '../release/intent-evidence.ts';
import {
  PublicationCandidateDeclarationSchema,
  type PublicationCandidateOutcome,
  type PublicationCandidateStateLine,
  PublicationCandidateStateLineSchema,
  PublicationObserverConfigSchema,
  type PublicationObserverDefinition,
} from './candidate-contract.ts';
import {
  discoverPublicationCandidate,
  type PublicationRegistryReader,
} from './candidate-discovery.ts';
import {
  declarePublicationCandidate,
  type PublicationAuthorityObserver,
  reconcilePublicationCandidate,
} from './candidate-observer.ts';
import { retirePublicationCandidate } from './candidate-retire.ts';
import { supersedePublicationCandidate } from './candidate-supersede.ts';
import {
  createGithubRegistryReader,
  createGithubReleaseObserver,
} from './github-observer.ts';
import { defaultPublicationRoot } from './observe-cli.ts';

const PUBLICATION_OBSERVER_CONFIG = path.join(
  machineFolders().config,
  'publication-observers.json',
);

async function configuredObservers(): Promise<PublicationObserverDefinition[]> {
  const raw = await readFile(PUBLICATION_OBSERVER_CONFIG);
  if (raw.byteLength > 262_144)
    throw new Error('Publication observer config is oversized');
  return PublicationObserverConfigSchema.parse(JSON.parse(raw.toString('utf8')))
    .observers;
}

function selected(
  observers: PublicationObserverDefinition[],
  observerId: string,
): PublicationObserverDefinition {
  const matches = observers.filter((entry) => entry.policy.id === observerId);
  if (matches.length !== 1) {
    throw new Error(`Publication observer ${observerId} is not declared exactly once`);
  }
  const definition = matches[0];
  if (!definition) throw new Error(`Publication observer ${observerId} is unavailable`);
  return definition;
}

/**
 * What a `reconcile` tick says about itself. A candidate with nothing new to report is one short
 * state line; every other outcome is the full record, which is what an operator reads it for.
 */
function reconcileLine(
  outcome: PublicationCandidateOutcome,
): PublicationCandidateOutcome | PublicationCandidateStateLine {
  if (outcome.status !== 'settled' && outcome.status !== 'deferred') return outcome;
  const { checkpoint } = outcome;
  const { health } = checkpoint.coordination;
  return PublicationCandidateStateLineSchema.parse({
    schema: 'publication-candidate-state/v1',
    status: outcome.status,
    observerId: checkpoint.declaration.observerId,
    version: checkpoint.declaration.version,
    tag: checkpoint.declaration.tag,
    observedAt: health.observedAt,
    ...(outcome.status === 'deferred' && health.nextPollAt !== null
      ? { nextPollAt: health.nextPollAt }
      : {}),
  });
}

export async function runPublicationCandidate(input: {
  args: string[];
  root?: string;
  observers?: PublicationObserverDefinition[];
  observer?: PublicationAuthorityObserver;
  registry?: PublicationRegistryReader;
  now?: Date;
  write?: (value: string) => void;
}): Promise<number> {
  const [command, ...args] = input.args;
  if (command === 'retire') {
    const options = parseFixedNodeReleaseArguments(
      args,
      {
        '--observer': 'string',
        '--expected-run': 'string',
        '--expected-sha': 'string',
        '--reason': 'string',
      },
      'retire',
    );
    const observerId = nodeOption(z.string().min(1), options, '--observer');
    selected(input.observers ?? (await configuredObservers()), observerId);
    const outcome = await retirePublicationCandidate({
      root: path.resolve(input.root ?? defaultPublicationRoot()),
      observer: input.observer ?? createGithubReleaseObserver(),
      ...(input.now ? { now: input.now } : {}),
      request: {
        observerId,
        expectedInvocationId: nodeOption(z.uuid(), options, '--expected-run'),
        expectedSha: nodeOption(GitShaSchema, options, '--expected-sha'),
        reason: nodeOption(z.string().min(1).max(512), options, '--reason'),
      },
    });
    (input.write ?? console.log)(JSON.stringify(outcome));
    return 0;
  }
  if (command !== 'declare' && command !== 'reconcile' && command !== 'supersede') {
    const help = command === '--help' || command === '-h';
    throw new NodeCliUsageError(
      help
        ? 'usage: publication-candidate declare|reconcile|supersede|retire [options]\nA subcommand followed by --help prints its options.'
        : 'publication-candidate requires declare, reconcile, supersede or retire',
      null,
      help,
    );
  }
  const options = parseFixedNodeReleaseArguments(
    args,
    command !== 'reconcile'
      ? {
          '--observer': 'string',
          '--version': 'string',
          '--tag': 'string',
          '--sha': 'string',
          '--run': 'string',
          '--release-content': 'string',
          '--release-intent': 'string',
          '--actor': 'string',
          '--attempt-number': 'measured-integer',
          ...(command === 'supersede'
            ? {
                '--expected-run': 'string',
                '--expected-sha': 'string',
                '--reason': 'string',
              }
            : {}),
        }
      : { '--observer': 'string', '--refresh-settled': 'flag' },
    command,
  );
  const observerId = nodeOption(z.string().min(1), options, '--observer');
  const definition = selected(
    input.observers ?? (await configuredObservers()),
    observerId,
  );
  const root = path.resolve(input.root ?? defaultPublicationRoot());
  const now = input.now ?? new Date();
  let actor: Actor | undefined;
  if (command !== 'reconcile' && options['--actor'] !== undefined) {
    try {
      actor = parseActorSpec(String(options['--actor']));
    } catch (error) {
      throw new NodeCliUsageError(
        error instanceof Error ? error.message : String(error),
        null,
      );
    }
  }
  const attemptNumber =
    command === 'reconcile' || options['--attempt-number'] === undefined
      ? undefined
      : nodeOption(ReleaseAttemptNumberSchema, options, '--attempt-number');
  const declaration =
    command === 'reconcile'
      ? null
      : {
          schema: 'publication-candidate/v1',
          observerId,
          identity: definition.identity,
          invocationId: nodeOption(z.uuid(), options, '--run'),
          sha: nodeOption(GitShaSchema, options, '--sha'),
          version: nodeOption(z.string().min(1).max(64), options, '--version'),
          tag: nodeOption(z.string().min(1).max(128), options, '--tag'),
          policy: definition.policy,
          declaredAt: now.toISOString(),
          ...(options['--release-content'] === undefined
            ? {}
            : {
                releaseContent: nodeJsonOption(
                  ReleaseContentSchema,
                  options,
                  '--release-content',
                ),
              }),
          ...(options['--release-intent'] === undefined
            ? {}
            : {
                releaseIntent: nodeJsonOption(
                  ReleaseIntentDeclarationSchema,
                  options,
                  '--release-intent',
                ),
              }),
          ...(actor === undefined ? {} : { actor }),
          ...(attemptNumber === undefined ? {} : { attemptNumber }),
        };
  if (declaration === null) {
    const reconciled = await reconcilePublicationCandidate({
      root,
      observerId,
      observer: input.observer ?? createGithubReleaseObserver(),
      ...(input.now ? { now: input.now } : {}),
      refreshSettled: options['--refresh-settled'] === true,
    });
    /* A finished candidate makes room for the next release its registry published. */
    const discovered =
      reconciled.status === 'settled' || reconciled.status === 'idle'
        ? await discoverPublicationCandidate({
            root,
            definition,
            registry: input.registry ?? createGithubRegistryReader(),
            now,
          })
        : null;
    (input.write ?? console.log)(JSON.stringify(reconcileLine(discovered ?? reconciled)));
    return 0;
  }
  const outcome =
    command === 'supersede'
      ? await supersedePublicationCandidate({
          root,
          observer: input.observer ?? createGithubReleaseObserver(),
          ...(input.now ? { now: input.now } : {}),
          request: {
            expectedInvocationId: nodeOption(z.uuid(), options, '--expected-run'),
            expectedSha: nodeOption(GitShaSchema, options, '--expected-sha'),
            reason: nodeOption(z.string().min(1).max(512), options, '--reason'),
            declaration: PublicationCandidateDeclarationSchema.parse(declaration),
          },
        })
      : await declarePublicationCandidate({
          root,
          declaration: PublicationCandidateDeclarationSchema.parse(declaration),
        });
  (input.write ?? console.log)(JSON.stringify(outcome));
  return 0;
}

if (import.meta.main)
  await runNodeCommandMain(
    'publication-candidate',
    () => runPublicationCandidate({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
