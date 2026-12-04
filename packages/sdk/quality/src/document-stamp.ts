import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../../src/bounded-file.ts';
import { splitFrontmatter } from '../../src/frontmatter.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import { effectiveDocumentParticipantPolicy } from './backlog-outbox.ts';
import { documentPassportAt, type GoverningPassport } from './document-passport.ts';
import {
  openJournal,
  participantEntry,
  placeField,
  refuseUnbackedImplemented,
  repeatsLastEdit,
} from './document-stamp-journal.ts';
import {
  resolveDocumentStampZone,
  type StampEnvironment,
  type StampZone,
} from './document-stamp-zone.ts';
import { zoneOffset } from './document-time.ts';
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
import { DEFAULT_FIELD_ORDER } from './repository-layout-schema.ts';

/**
 * Stamp a document's time fields, with one program reading the clock and writing
 * it so no hand types a number.
 *
 * It ships here rather than as a script in each repository because it already was
 * a script in each repository: three copies of the same eighty lines across the
 * fleet, which is the defect this suite exists to refuse — copies do not disagree
 * about their names, they disagree about their behaviour, and a stamp that rounds
 * differently in one repository is a corpus with two shapes and no way to see it.
 *
 * The tool exists at all because the rule did not work. The global rule against
 * inventing a timestamp is written in its strongest form, names the scripted-edit
 * case literally, and was still broken four times in one session — 07:22 for
 * 07:21, 10:04 for 10:02, 10:22 for 10:17, and one more. Every miss was a minute
 * or five: too small to catch by eye, and produced the same way each time — a
 * field edited by a script, with no clock in front of the writer, and a hand
 * filling in "about now" from the last time it saw one.
 */

/** The fields this tool will write, and nothing else in a frontmatter. */
export const StampableFieldSchema = z.enum(['updated', 'completed', 'created']);
const JournalHeaderSchema = z.object({ participants: z.unknown().optional() });
const CallerPassportProjectSchema = z.object({
  identity: z.object({ project: z.string().trim().min(1) }),
});
export type StampableField = z.infer<typeof StampableFieldSchema>;

/**
 * Read `identity.project` from the calling checkout's `.passport.json` without failing on unrelated
 * git remotes. Distinguishes "no caller passport found" from "caller passport exists without
 * `identity.project`" so cross-project callers never inherit the target document's project key.
 */
async function readCallerPassportProject(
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

/**
 * The fields a caller named, or a refusal that names the one this tool does not write.
 *
 * The type stops a typed caller; a command line and a script hand over strings. A misspelt name
 * written as given leaves a line no reader looks for and the intended field absent, which reads
 * as a document that was never stamped.
 */
function stampableFields(fields: readonly string[]): StampableField[] {
  const known: StampableField[] = [];
  const unknown: string[] = [];
  for (const field of fields) {
    const parsed = StampableFieldSchema.safeParse(field);
    if (parsed.success) known.push(parsed.data);
    else unknown.push(field);
  }
  if (unknown.length > 0)
    throw new Error(
      `document-stamp-field-unknown: ${unknown.join(', ')}. This tool stamps ${StampableFieldSchema.options.join(', ')}, and nothing was written.`,
    );
  return known;
}

/**
 * The clock, formatted the one way the corpus is written.
 *
 * The zone is the one the document's declarations name (`resolveDocumentStampZone`),
 * and the offset is read from the same instant in that zone rather than written
 * beside it, so a zone with summer time gives each stamp the offset of its own
 * moment. `+07:00` and not `+0700`, because a corpus with one stamp in the other
 * shape is a corpus with two shapes — which is exactly how it was once broken.
 */
export function documentStamp(at: Date, zone: string): string {
  /*
   * A zone this runtime cannot read is refused by the same name as a zone that
   * gives no numeric offset, because a caller has one question — can this zone
   * produce a stamp — and two different errors for one answer send the reader
   * looking for two different causes.
   */
  const read = zoneOffset(zone, at);
  if ('problem' in read)
    throw new Error(
      `document-stamp-zone-unreadable: ${read.problem}, and a stamp without a place states a time that is true in no place.`,
    );
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(at);
  const field = (type: string): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  const hour = field('hour') === '24' ? '00' : field('hour');
  return `${field('year')}-${field('month')}-${field('day')} ${hour}:${field('minute')} ${read.offset}`;
}

/**
 * Rewrite the named fields of one document's frontmatter, and nothing else in it.
 *
 * Pure, and separated from the file for one reason: the failure this tool is
 * supposed to remove is a wrong *number*, so the part that decides what the
 * document ends up saying has to be provable without a clock and without a disk.
 *
 * Only the frontmatter is touched. The same string in the body is prose — usually
 * a quotation of an earlier stamp — and rewriting it would change what a document
 * says about the past in order to record the present.
 */
export function stampFrontmatter(input: {
  source: string;
  fields: readonly StampableField[];
  stamp: string;
  /**
   * The order this repository declares its header in, when it declares one.
   *
   * Needed because a missing field has to be *placed*, and the only honest place
   * is the one the repository's own checker expects. Appended before the closing
   * marker it was always last, so closing a task with this tool earned a
   * `field-order` finding from the same release: measured at a consumer, ten of
   * eleven findings were headers this tool had just written.
   */
  fieldOrder?: readonly string[];
}): string {
  const fields = stampableFields(input.fields);
  const split = splitFrontmatter(input.source);
  if (split.status === 'absent' || (split.status === 'present' && split.crlf))
    throw new Error(
      'document-has-no-frontmatter: there is no header to stamp, so the time would land in the prose',
    );
  if (split.status === 'unclosed') throw new Error('document-frontmatter-unclosed');
  const lines = [...split.lines];
  const { end } = split;
  const keys = lines
    .slice(1, end)
    .map((line) => /^([A-Za-z][\w-]*):/.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
  const repeated = [...new Set(keys.filter((key, at) => keys.indexOf(key) !== at))];
  /*
   * A repeated key is refused rather than half-edited. YAML takes the last one,
   * so a document carrying `updated` twice answers with whichever came second
   * while the other line sits invisibly above it — and a tool that edited one of
   * the two would make that invisible state permanent instead of naming it.
   */
  if (repeated.length > 0)
    throw new Error(
      `document-frontmatter-repeats-key: ${repeated.join(', ')}. ` +
        'YAML takes the last one, so the document answers with whichever came second — fix it by hand.',
    );
  const next = [...lines];
  let close = end;
  for (const field of fields) {
    const at = next.findIndex(
      (line, index) => index >= 1 && index < close && line.startsWith(`${field}:`),
    );
    if (at !== -1) {
      /* An existing field is rewritten where it stands: the order is not this
       * tool's to change, only the number is. */
      next[at] = `${field}: ${input.stamp}`;
      continue;
    }
    const insertAt = placeField({
      header: next.slice(1, close),
      field,
      order: input.fieldOrder ?? DEFAULT_FIELD_ORDER,
    });
    next.splice(insertAt + 1, 0, `${field}: ${input.stamp}`);
    close += 1;
  }
  return next.join('\n');
}

/**
 * Stamp one document on disk, preserving what the file already is.
 *
 * The path is resolved first, because a rename over a symlink replaces the link
 * with an ordinary file and the document the reader opens would keep the old
 * bytes. The mode is carried across for the same reason every atomic write in
 * this suite carries it: a fresh temporary file is 0600 and the document was not.
 */
export async function stampDocument(input: {
  file: string;
  /** Cancels a queued write; an admitted transaction finishes atomically. */
  signal?: AbortSignal;
  fields?: readonly StampableField[];
  now?: Date;
  /** Where the owner file is found when the document's passport declares no zone; `null` offers none. */
  environment: StampEnvironment;
  /** Supplied by a caller that already holds it; otherwise read from the document's repository. */
  fieldOrder?: readonly string[];
}): Promise<{ file: string; fields: StampableField[]; stamp: string; zone: StampZone }> {
  /* Before the document is opened: a refused name leaves the file as it was. */
  const fields = stampableFields(input.fields ?? ['updated']);
  return rewriteDocument(input, async ({ real, source }) => {
    const governing = await documentPassportAt(real);
    const zone = await resolveDocumentStampZone({
      file: real,
      governing,
      environment: input.environment,
    });
    const stamp = documentStamp(input.now ?? new Date(), zone.zone);
    const fieldOrder = input.fieldOrder ?? headerOrderOf(governing);
    return {
      source: stampFrontmatter({ source, fields, stamp, fieldOrder }),
      result: { file: input.file, fields, stamp, zone },
    };
  });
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
export async function appendParticipant(input: {
  file: string;
  /** Cancels a queued write; an admitted transaction finishes atomically. */
  signal?: AbortSignal;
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
}): Promise<{ file: string; at: string; zone: StampZone; collapsed?: true }> {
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
  return rewriteDocument<{ file: string; at: string; zone: StampZone; collapsed?: true }>(
    input,
    async ({ real, source }) => {
      const governing = await documentPassportAt(real);
      const zone = await resolveDocumentStampZone({
        file: real,
        governing,
        environment: input.environment,
      });
      const fieldOrder = input.fieldOrder ?? headerOrderOf(governing);
      const declaration = governing?.passport;
      const layout = declaration === undefined ? null : declaredLayout(declaration);
      const relativeToPassport =
        governing === null ? null : path.relative(governing.directory, real);
      const documentationRoots =
        governing === null || layout === null
          ? []
          : (
              await resolveDocumentationRoots(
                governing.directory,
                layout.documentationRoots,
              )
            ).roots;
      const repositoryPolicy =
        declaration === undefined ? undefined : declaredRepositoryPolicy(declaration);
      const declaredPolicy =
        governing === null || relativeToPassport === null
          ? repositoryPolicy
          : effectiveDocumentParticipantPolicy({
              file: relativeToPassport,
              text: source,
              documentationRoots,
              repositoryPolicy,
              outboxRecipientPolicies: declaration?.rules?.outboxRecipientPolicies,
              sourceRepository: declaration?.source,
            });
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
      const { last } = openJournal({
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
        governing === null || layout === null || relativeToPassport === null
          ? null
          : backlogFileLocation(
              relativeToPassport,
              (await resolveBacklogRoots(governing.directory, layout.backlogRoots)).roots,
            );
      const stage = location?.kind === 'task' ? location.stage : undefined;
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
        repeatsLastEdit(
          participantsOf(header.join('\n')).at(-1),
          identity,
          stamp,
          thresholds,
        )
      ) {
        return {
          source: stampFrontmatter({
            source,
            fields: ['updated'],
            stamp,
            fieldOrder,
          }),
          result: { file: input.file, at: stamp, zone, collapsed: true },
        };
      }
      const entry = participantEntry(identity, stamp);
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
      return { source: stamped, result: { file: input.file, at: stamp, zone } };
    },
  );
}

/**
 * The header order the document's own repository declares, or the suite's.
 *
 * Found by walking up from the document rather than from the working directory:
 * this tool is called with paths, often from a sibling checkout, and reading the
 * caller's declaration would place a field by somebody else's convention.
 *
 * An absent declaration means the suite order — a repository that has declared
 * nothing still has one, and it is the one its checker uses. An unreadable one is
 * refused rather than defaulted: silently answering with the suite order would
 * write a header in the wrong place for exactly the repository that took the
 * trouble to say where fields go.
 */
export async function declaredHeaderOrder(from: string): Promise<string[]> {
  return headerOrderOf(await documentPassportAt(from));
}

/** The header order of a passport a writer has already read for its document. */
function headerOrderOf(governing: GoverningPassport): string[] {
  return governing === null
    ? [...DEFAULT_FIELD_ORDER]
    : declaredLayout(governing.passport).fieldOrder;
}
