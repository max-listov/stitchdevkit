import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  documentVocabulary,
  writtenLabel,
} from '../../quality/src/document-vocabulary.ts';
import type {
  EpochOpenRequest,
  EpochsDeclarationSchema,
} from '../src/epochs/baseline-contract.ts';
import type { NodeEpochEnvironment } from '../src/epochs/node-ops.ts';
import type { EpochTransport } from '../src/epochs/remote.ts';
import { runEpochCli } from '../src/epochs/repo-cli.ts';
import { createEpochHost, type EpochHost, identity } from './epochs-host-fixture.ts';
import {
  callNodeEpoch,
  inProcessTransport,
  stagedNodeEnvironment,
  stagedProject,
} from './epochs-node-fixture.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
/** The fixture journals speak the ready Russian vocabulary; the template takes its labels from it. */
const RUSSIAN = documentVocabulary('ru');

/** Anonymised journals of four epochs: three closed and one active with one slice. */
export const JOURNAL_FIXTURES = path.join(
  import.meta.dir,
  '../../test/fixtures/epoch-journals',
);

/** A template that uses every placeholder, in the smallest journal the parser accepts. */
export const TEST_TEMPLATE = `---
title: Epoch {{epochId}}
description: Test journal
status: active
epochId: {{epochId}}
startedAt: {{startedAt}}
releaseSha: {{releaseSha}}
auditNotBefore: {{auditNotBefore}}
cadence: {{cadence}}
scope: {{scope}}
---

# Epoch \`{{epochId}}\` of {{subject}}, opened {{date}}

Previous epoch: {{previousEpochId}}

## ${writtenLabel(RUSSIAN, 'epochReleases')}

| SHA | activated | summary |
|---|---|---|
| \`{{releaseSha}}\` | \`{{releaseActivatedAt}}\` | serving when the epoch opened |

## Slices
`;

export interface EpochProject {
  root: string;
}

/** Every checkout this module hands out is removed after the test that asked for it. */
const tempRoot = temporaryRoots();

/**
 * A project checkout whose `docs/epochs` holds the named fixture journals and, optionally, the
 * template, with a passport that declares the vocabulary its journals are written in: `ru` for the
 * fixture journals and the test template, `en` for the shipped templates.
 */
export async function createEpochProject(options: {
  journals: readonly string[];
  template?: string;
  vocabulary?: 'en' | 'ru';
}): Promise<EpochProject> {
  const root = await tempRoot('epochs-project-');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/epochs' },
      rules: { vocabulary: options.vocabulary ?? 'ru' },
    }),
  );
  const directory = path.join(root, 'docs', 'epochs');
  await mkdir(directory, { recursive: true });
  for (const name of options.journals)
    await cp(path.join(JOURNAL_FIXTURES, name), path.join(directory, name));
  if (options.template !== undefined)
    await writeFile(path.join(directory, '_template-journal.md'), options.template);
  return { root };
}

export interface CliRun {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The node operations asked for, in order. */
  operations: string[];
}

/** `runEpochCli` against a staged node through the in-process transport, recording what it asked of the node. */
export async function runEpoch(input: {
  project: EpochProject;
  environment: NodeEpochEnvironment;
  args: string[];
  now?: Date;
  /** What the project declares under `epochs`: extra logs, a probe script. */
  epochs?: z.infer<typeof EpochsDeclarationSchema>;
  transport?: EpochTransport;
}): Promise<CliRun> {
  const operations: string[] = [];
  const base = input.transport ?? inProcessTransport(input.environment);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runEpochCli({
    project: { ...stagedProject, ...(input.epochs ? { epochs: input.epochs } : {}) },
    projectRoot: input.project.root,
    args: input.args,
    now: () => input.now ?? new Date(),
    transport: async (request) => {
      operations.push(request.op);
      return base(request);
    },
    write: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n'), operations };
}

export const ACTIVE_JOURNAL = '2026-09-24-production.md';
export const CLOSED_JOURNALS = [
  '2026-08-25-production.md',
  '2026-08-27-production.md',
  '2026-09-01-production.md',
];
/** The instant and release the active fixture journal's header declares, as the host would have recorded them. */
const FIXTURE_START = new Date('2026-09-24T04:28:36Z');
const FIXTURE_REQUEST: Omit<EpochOpenRequest, 'subject'> = {
  epochId: 'production/2026-09-24',
  releaseSha: '8bf393685ee96d16ce8955982b0506b50276debc',
  startedAt: FIXTURE_START.toISOString(),
  auditNotBefore: '2026-09-26T04:28:36.000Z',
  cadence: 'P5D',
  scope: 'project-logs',
};

export interface StagedEpoch {
  node: EpochHost;
  project: EpochProject;
  environment: NodeEpochEnvironment;
}

/**
 * A staged node and a checkout holding the active fixture journal plus three closed ones.
 * The node holds the baseline that journal declares unless `baseline` is `null`;
 * a partial one changes those fields, which is how a mismatch is staged.
 */
export async function stageFixtureEpoch(
  options: { baseline?: Partial<EpochOpenRequest> | null } = {},
): Promise<StagedEpoch> {
  const node = await createEpochHost();
  const project = await createEpochProject({
    journals: [ACTIVE_JOURNAL, ...CLOSED_JOURNALS],
  });
  if (options.baseline !== null) {
    const written = await callNodeEpoch(
      stagedNodeEnvironment(node, { now: () => FIXTURE_START }),
      {
        op: 'baseline-write',
        request: { ...FIXTURE_REQUEST, ...options.baseline, subject: identity },
      },
    );
    if (written.response.schema !== 'node-epoch-baseline-write/v1')
      throw new Error(`staging the baseline: ${written.stdout}`);
  }
  return {
    node,
    project,
    environment: stagedNodeEnvironment(node),
  };
}
