#!/usr/bin/env bun

import path from 'node:path';
import { z } from 'zod';
import { type Actor, parseActorSpec } from '../../../src/actor.ts';
import { ReleaseAttemptNumberSchema } from '../../../src/release-observability.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { runNodeCommandMain } from '../node/commands/answer.ts';
import {
  NodeCliUsageError,
  nodeJsonOption,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import { ReleaseContentSchema } from '../release/content-contract.ts';
import { ReleaseIntentDeclarationSchema } from '../release/intent-evidence.ts';
import { appendPublicationEvent } from './observation.ts';
import { publicationProgressFromEnvironment } from './parts-contract.ts';
import { publicationFailureDetail } from './projection.ts';
import { publisherFromEnvironment } from './publisher-process.ts';

/**
 * The entry point for a pipeline that releases by publishing.
 *
 * It exists because of a constraint, not a preference: one consumer is a
 * **public** repository, and the name of a private tool cannot appear in its
 * sources, its workflows or its documentation. So the publishing workflow
 * cannot write to this ledger and must not learn that it exists. What can
 * happen is the reverse — a local step in the release pipeline calls this,
 * and the public tree carries nothing.
 *
 * One transition per call, on purpose. A pipeline that reports only at the end
 * cannot show a run in flight, and a run in flight is most of what a ledger is
 * read for. The event id is a digest of the run, the stage and the state, so a
 * retried step appends nothing the second time and a shell script needs no
 * memory of what it already said.
 *
 * It only writes. Reading is `publication-runs-read`, and the split is not
 * tidiness: a remote reader is authorized command by command, so a reader
 * hiding behind the writer's name can only be authorized by handing out the
 * ability to write — which means it is never authorized, and the run nobody can
 * see is the same as the run that was never recorded.
 */
const StageSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

/** Where this machine keeps the runs it published, when nobody names another. */
export function defaultPublicationRoot(): string {
  return hostAppsPlatformPaths({}).publicationRoot;
}

export async function runPublicationObserve(input: {
  args: string[];
  root?: string;
  write?: (value: string) => void;
  now?: Date;
  environment?: Readonly<Record<string, string | undefined>>;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--root': 'string',
    '--project': 'string',
    '--registry': 'string',
    '--package': 'string',
    '--version': 'string',
    '--tag': 'string',
    '--sha': 'string',
    '--run': 'string',
    '--stages': 'string',
    '--stage': 'string',
    '--state': 'string',
    '--ordinal': 'measured-integer',
    '--duration-ms': 'measured-integer',
    '--transition-key': 'string',
    '--ci-url': 'string',
    '--release-url': 'string',
    '--detail': 'string',
    '--release-content': 'string',
    '--release-intent': 'string',
    '--actor': 'string',
    '--attempt-number': 'measured-integer',
    '--cwd': 'string',
  });
  const write = input.write ?? console.log;
  const root = path.resolve(
    nodeOption(
      z.string().min(1),
      options,
      '--root',
      input.root ?? defaultPublicationRoot(),
    ),
  );
  const plannedStages = nodeOption(z.string().min(1), options, '--stages')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const stage = StageSchema.safeParse(entry);
      if (!stage.success)
        throw new NodeCliUsageError(`--stages names an unknown stage: ${entry}`, null);
      return stage.data;
    });
  const stage = nodeOption(StageSchema, options, '--stage');
  /* `superseded` closes a run whose candidate another run of the same version replaced. */
  const state = nodeOption(
    z.enum(['running', 'verified', 'failed', 'superseded']),
    options,
    '--state',
  );
  /*
   * The position is derived from the declared list rather than typed again. A
   * pipeline that has to keep a counter keeps a wrong one the first time a
   * stage is skipped, and the ledger then renders a run that ran its steps out
   * of order.
   */
  const ordinal =
    options['--ordinal'] === undefined
      ? plannedStages.indexOf(stage) + 1
      : nodeOption(z.number().int().nonnegative(), options, '--ordinal');
  let actor: Actor | undefined;
  if (options['--actor'] !== undefined) {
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
    options['--attempt-number'] === undefined
      ? undefined
      : nodeOption(ReleaseAttemptNumberSchema, options, '--attempt-number');
  const cwd =
    options['--cwd'] === undefined
      ? undefined
      : path.resolve(nodeOption(z.string().min(1).max(4096), options, '--cwd'));
  const environment = input.environment ?? Bun.env;
  const publisher = publisherFromEnvironment(environment);
  const record = await appendPublicationEvent({
    root,
    run: {
      identity: {
        schemaVersion: 1,
        kind: 'publication',
        projectId: nodeOption(z.string(), options, '--project'),
        registry: nodeOption(z.string(), options, '--registry'),
        packageName: nodeOption(z.string(), options, '--package'),
      },
      invocationId: nodeOption(z.uuid(), options, '--run'),
      sha: nodeOption(GitShaSchema, options, '--sha'),
      version: nodeOption(z.string().min(1), options, '--version'),
      tag: options['--tag'] === undefined ? null : String(options['--tag']),
      plannedStages,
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
      ...(publisher === undefined ? {} : { publisher }),
      ...(cwd === undefined ? {} : { cwd }),
      evidence: {
        ci: options['--ci-url'] === undefined ? null : String(options['--ci-url']),
        release:
          options['--release-url'] === undefined
            ? null
            : String(options['--release-url']),
      },
    },
    transition: {
      stage,
      state,
      transitionOrdinal: ordinal,
      occurredAt: (input.now ?? new Date()).toISOString(),
      durationMs:
        options['--duration-ms'] === undefined
          ? null
          : nodeOption(z.number().int().nonnegative(), options, '--duration-ms'),
      ...(options['--transition-key'] === undefined
        ? {}
        : {
            transitionKey: nodeOption(
              z.string().min(1).max(128),
              options,
              '--transition-key',
            ),
          }),
      ...(options['--detail'] === undefined
        ? {}
        : { detail: publicationFailureDetail(String(options['--detail'])) }),
      ...publicationProgressFromEnvironment(environment),
    },
  });
  write(JSON.stringify({ schema: 'publication-observed/v1', cursor: record.cursor }));
  return 0;
}

if (import.meta.main)
  await runNodeCommandMain(
    'publication-observe',
    () => runPublicationObserve({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
