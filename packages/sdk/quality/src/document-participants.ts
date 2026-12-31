import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../../src/bounded-file.ts';
import { splitFrontmatter } from '../../src/frontmatter.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import { effectiveDocumentParticipantPolicy } from './backlog-outbox.ts';
import type { BacklogStage } from './backlog-reference.ts';
import { documentPassportAt, type GoverningPassport } from './document-passport.ts';
import { documentStamp, headerOrderOf, stampFrontmatter } from './document-stamp.ts';
import {
  openJournal,
  participantEntry,
  refuseUnbackedImplemented,
  repeatsLastEdit,
} from './document-stamp-journal.ts';
import {
  resolveDocumentStampZone,
  type StampEnvironment,
  type StampZone,
} from './document-stamp-zone.ts';
import { rewriteDocument } from './document-transaction.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { stripJsonc } from './jsonc.ts';
import { participantForPolicy } from './participant-identity.ts';
import { participantPolicyOptionsForStamp } from './participant-identity-audit.ts';
import { declaredLayout } from './passport-content.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import type { RepositoryPolicy } from './repository-content-contract.ts';
import { resolveBacklogRoots, resolveDocumentationRoots } from './repository-layout.ts';

const JournalHeaderSchema = z.object({ participants: z.unknown().optional() });
const CallerPassportProjectSchema = z.object({
  identity: z.object({ project: z.string().trim().min(1) }),
});

/**
 * Read `identity.project` from the calling checkout's `.passport.json` without failing on unrelated
 * git remotes. Distinguishes "no caller passport found" from "caller passport exists without
 * `identity.project`" so cross-project callers never inherit the target document's project key.
 */
export async function readCallerPassportProject(
  directory: string,
): Promise<{ found: true; project: string | undefined } | { found: false }> {
  let current = path.resolve(directory);
  for (;;) {
    const candidate = path.join(current, PASSPORT_FILE);
    let text: string | null = null;
    try {
      text = await readBoundedRegularFileOrNull(candidate);
    } catch {
      // tolerates: an unreadable ambient passport outside the document checkout falls back to the document passport.
      return { found: false };
    }
    if (text !== null) {
      const parsed = CallerPassportProjectSchema.safeParse(
        parseJsonOrNull(stripJsonc(text)),
      );
      return {
        found: true,
        project: parsed.success ? parsed.data.identity.project : undefined,
      };
    }
    const parent = path.dirname(current);
    if (parent === current) return { found: false };
    current = parent;
  }
}

/** What the passport around a document says of the document itself. */
async function documentDeclaration(input: {
  /** The document by its real path. */
  file: string;
  source: string;
  governing: GoverningPassport;
}) {
  const { governing } = input;
  if (governing === null) return null;
  const declaration = governing.passport;
  const layout = declaredLayout(declaration);
  const relative = path.relative(governing.directory, input.file);
  const { roots } = await resolveDocumentationRoots(
    governing.directory,
    layout.documentationRoots,
  );
  const policy = effectiveDocumentParticipantPolicy({
    file: relative,
    text: input.source,
    documentationRoots: roots,
    repositoryPolicy: declaredRepositoryPolicy(declaration),
    outboxRecipientPolicies: declaration.rules?.outboxRecipientPolicies,
    sourceRepository: declaration.source,
  });
  return { directory: governing.directory, layout, relative, policy };
}

/** Whether a passport governs a document, and the identity policy it declares or derives for it. */
export async function documentParticipantPolicy(
  file: string,
): Promise<{ governed: boolean; policy: RepositoryPolicy | undefined }> {
  const real = await realpath(file);
  const declared = await documentDeclaration({
    file: real,
    source: await readFile(real, 'utf8'),
    governing: await documentPassportAt(real),
  });
  return { governed: declared !== null, policy: declared?.policy };
}

/** One row a writer asks for, and what the row is judged by. */
export interface ParticipantRow {
  fields: Record<string, string>;
  now?: Date;
  /** Where the owner file is found when the document's passport declares no zone; `null` offers none. */
  environment: StampEnvironment;
  /** Supplied by a caller that already holds it; otherwise read from the document's repository. */
  fieldOrder?: readonly string[];
  /** Required without a passport; cannot override the document's declared policy. */
  policy?: RepositoryPolicy;
  /** Explicit project key override for cross-project tools (e.g. `--project <key>`). */
  project?: string;
  /** Calling checkout directory used to auto-populate `project` from its `.passport.json`. */
  callerDirectory?: string;
  /** The stage the task is on its way to; otherwise the one it lies in. */
  stage?: BacklogStage;
}

/** The text of a document with one more row of its journal, for a writer that already holds its lock. */
export async function withParticipantRow(
  { real, source }: { real: string; source: string },
  input: ParticipantRow,
): Promise<{ source: string; at: string; zone: StampZone; collapsed?: true }> {
  const order = [
    'role',
    'event',
    'name',
    'harness',
    'model',
    'address',
    'title',
    'project',
  ];
  const named = Object.keys(input.fields);
  if (named.length === 0) throw new Error('participant-entry-empty');
  const unknown = named.filter((key) => !order.includes(key));
  if (unknown.length > 0)
    throw new Error(`participant-field-unknown: ${unknown.join(', ')}`);
  if (input.fields.role === undefined) throw new Error('participant-role-required');
  const governing = await documentPassportAt(real);
  const zone = await resolveDocumentStampZone({
    file: real,
    governing,
    environment: input.environment,
  });
  const fieldOrder = input.fieldOrder ?? headerOrderOf(governing);
  const declaration = governing?.passport;
  const declared = await documentDeclaration({ file: real, source, governing });
  const declaredPolicy = declared?.policy;
  if (
    input.policy !== undefined &&
    declaredPolicy !== undefined &&
    input.policy !== declaredPolicy
  )
    throw new Error(
      'participant-policy-conflict: explicit policy cannot override the document passport',
    );
  const policy = declaredPolicy ?? input.policy;
  if (policy === undefined)
    throw new Error(
      'participant-policy-required: declare identity.policy in the document passport or supply policy explicitly',
    );
  const split = splitFrontmatter(source);
  if (split.status === 'absent' || (split.status === 'present' && split.crlf))
    throw new Error('document-has-no-frontmatter');
  if (split.status === 'unclosed') throw new Error('document-frontmatter-unclosed');
  const lines = [...split.lines];
  const { end } = split;
  const header = lines.slice(1, end);
  const parsedHeader = JournalHeaderSchema.parse(Bun.YAML.parse(header.join('\n')));
  const { last, indent } = openJournal({
    header,
    fieldOrder,
    declared: Object.hasOwn(parsedHeader, 'participants'),
  });
  const stamp = documentStamp(input.now ?? new Date(), zone.zone);
  let resolvedFields = input.fields;
  if (input.project !== undefined) {
    if (input.fields.project !== undefined && input.fields.project !== input.project)
      throw new Error(
        'participant-project-conflict: explicit project conflicts with project in participant fields',
      );
    resolvedFields = { ...input.fields, project: input.project };
  } else if (
    policy === 'own-private' &&
    input.fields.name === undefined &&
    input.fields.project === undefined
  ) {
    let autoProject: string | undefined;
    if (input.callerDirectory !== undefined) {
      const caller = await readCallerPassportProject(input.callerDirectory);
      autoProject = caller.found ? caller.project : declaration?.identity.project;
    } else {
      autoProject = declaration?.identity.project;
    }
    if (autoProject !== undefined) {
      resolvedFields = { ...input.fields, project: autoProject };
    }
  }
  /* From the declared hour the row names its session once; before it, the earlier rule stands. */
  const identity = participantForPolicy(
    resolvedFields,
    policy,
    stamp,
    participantPolicyOptionsForStamp(stamp, {
      ...(declaration?.rules?.participantSessionNameSince === undefined
        ? {}
        : { sessionNameSince: declaration.rules.participantSessionNameSince }),
      ...(declaration?.rules?.participantModelRequiredSince === undefined
        ? {}
        : { modelRequiredSince: declaration.rules.participantModelRequiredSince }),
      ...(declaration?.rules?.participantProjectSince === undefined
        ? {}
        : { projectSince: declaration.rules.participantProjectSince }),
    }),
  );
  const location =
    declared === null
      ? null
      : backlogFileLocation(
          declared.relative,
          (await resolveBacklogRoots(declared.directory, declared.layout.backlogRoots))
            .roots,
        );
  const stage = input.stage ?? (location?.kind === 'task' ? location.stage : undefined);
  refuseUnbackedImplemented({
    role: identity.role,
    stamp,
    stage,
    since: declaration?.rules?.implementedRoleSince,
    source,
    vocabulary: declaredVocabulary(declaration?.rules?.vocabulary),
  });
  const thresholds = [
    declaration?.rules?.taskBodySince,
    declaration?.rules?.taskEvidenceSince,
    declaration?.rules?.participantIdentitySince,
    declaration?.rules?.participantSessionNameSince,
    declaration?.rules?.participantModelRequiredSince,
    declaration?.rules?.participantProjectSince,
    declaration?.rules?.epochParticipantSince,
    declaration?.rules?.implementedRoleSince,
  ].flatMap((since) => (since === undefined ? [] : [since]));
  /*
   * A pass of text edits by one session is one fact. A row per pass was the noise: one file
   * held a line for each run of the agents, and the time of the latest lives in `updated`.
   */ if (
    repeatsLastEdit(participantsOf(header.join('\n')).at(-1), identity, stamp, thresholds)
  ) {
    return {
      source: stampFrontmatter({
        source,
        fields: ['updated'],
        stamp,
        fieldOrder,
      }),
      at: stamp,
      zone,
      collapsed: true,
    };
  }
  const entry = participantEntry(identity, stamp, indent);
  const next = [
    lines[0],
    ...header.slice(0, last + 1),
    ...entry,
    ...header.slice(last + 1),
    ...lines.slice(end),
  ];
  /* A new row is an edit of the document, so `updated` reads the same hour as the row. */
  const stamped = stampFrontmatter({
    source: next.join('\n'),
    fields: ['updated'],
    stamp,
    fieldOrder,
  });
  return { source: stamped, at: stamp, zone };
}

/**
 * Append one `participants` entry, with the time read here.
 *
 * The same failure as the header fields, in the one place the header tool could
 * not reach: a journal row carries an `at`, the row is written by hand while the
 * clock is not on screen, and the number comes out of a feeling about how long
 * ago the last one was seen. Caught writing `13:45` when the clock said `13:43` —
 * two minutes, invisible to the eye, and the same class as any invented number.
 *
 * The row's fields are given by the caller and the time never is. The block form
 * is the one the corpus uses; a document whose `participants` is written in flow
 * form is refused rather than rewritten, because reshaping somebody's journal to
 * suit this writer changes a document in order to append to it.
 */
export async function appendParticipant(
  input: ParticipantRow & {
    file: string;
    /** Cancels a queued write; an admitted transaction finishes atomically. */
    signal?: AbortSignal;
  },
): Promise<{ file: string; at: string; zone: StampZone; collapsed?: true }> {
  return rewriteDocument(input, async (document) => {
    const { source, ...written } = await withParticipantRow(document, input);
    return { source, result: { file: input.file, ...written } };
  });
}
