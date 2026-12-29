import { z } from 'zod';
import { OffsetInstantSchema } from '../../src/wire-primitives.ts';
import { WRITTEN_TIMESTAMP } from './document-time.ts';
import { readyVocabularies } from './document-vocabulary.ts';
import {
  type RepositoryPolicy,
  RepositoryPolicySchema,
} from './repository-content-contract.ts';

/** Raw fields are shared with the historical reader; completeness belongs to validation. */
export const ParticipantFieldsSchema = z.strictObject({
  role: z.string(),
  event: z.string().optional(),
  name: z.string().optional(),
  harness: z.string().optional(),
  model: z.string().nullable().optional(),
  address: z.string().optional(),
  title: z.string().optional(),
  project: z.string().optional(),
  at: z.string(),
});

export type Participant = z.infer<typeof ParticipantFieldsSchema>;

/** Valid epoch lifecycle event values carried by `participants[].event`. */
export const EPOCH_PARTICIPANT_EVENT = /^(?:open|close|slice:[1-9]\d*)$/;

/** Slice number for a valid `slice:<N>` epoch participant event, or `null` otherwise. */
export function parseEpochSliceEvent(event: string): number | null {
  if (!EPOCH_PARTICIPANT_EVENT.test(event) || !event.startsWith('slice:')) return null;
  return Number(event.slice('slice:'.length));
}

/**
 * What a session did with the work, the one vocabulary every writer and reader takes.
 * `edited` changed the text without executing it; `implemented` did the work of the task.
 */
export const PARTICIPANT_ROLES: readonly string[] = [
  'authored',
  'edited',
  'implemented',
  'validated',
  'led',
  'handed-over',
];

const roles = new Set(PARTICIPANT_ROLES);
const agentFields = ['harness', 'model', 'address', 'title', 'project'];
const ParticipantArgumentSchema = z.record(z.string(), z.string());

/**
 * The phrases that report a model as unknown, from every ready vocabulary.
 *
 * A model is a runtime signal, read without the document around it, so it is judged by every
 * vocabulary this package ships rather than by the one a repository declares.
 */
const ABSENT_MODEL = readyVocabularies().flatMap((vocabulary) => vocabulary.absentModel);

/** Whether `phrase` occurs in `text` at the start of a word. */
function startsAWord(text: string, phrase: string): boolean {
  for (let at = text.indexOf(phrase); at !== -1; at = text.indexOf(phrase, at + 1))
    if (at === 0 || !/[\p{L}\p{M}\p{N}]/u.test(text.charAt(at - 1))) return true;
  return false;
}

/** True for non-empty prose reporting absence rather than an exact runtime name. */
export function isModelPlaceholder(model: string): boolean {
  const text = model.trim();
  if (text === '') return false;
  if (/^[\s\p{P}\p{S}]*$/u.test(text)) return true;
  const folded = text.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ');
  return ABSENT_MODEL.some((phrase) => startsAWord(folded, phrase));
}

/** One model contract for participant writers, raw audits and consumer ingress. */
export const ParticipantModelSchema = z
  .string({
    error:
      "model is required for an AI participant; an unknown runtime model is the explicit empty string `model: ''`, a known one is the exact runtime signal; a missing key or a `model:` with no value says neither",
  })
  .superRefine((model, context) => {
    if (model !== '' && model.trim() === '')
      context.addIssue({
        code: 'custom',
        message: 'model must be an exact runtime signal or an explicit empty string',
      });
    else if (isModelPlaceholder(model))
      context.addIssue({
        code: 'custom',
        message:
          "model is placeholder prose, not a runtime signal; an unknown model is the explicit empty string `model: ''`",
      });
  });

export type ParticipantModel = z.infer<typeof ParticipantModelSchema>;

/** Absence is not explicit unknown; null and malformed spellings are invalid. */
export function participantModelStateOf(value: unknown): 'absent' | 'unknown' | 'known' {
  if (value === undefined) return 'absent';
  return ParticipantModelSchema.parse(value) === '' ? 'unknown' : 'known';
}

/**
 * A route key records a machine/session address: `<machine>:<session>`, such as
 * `host-a:session-a`, `host-b:project-x` or `host-a:app/<native-id>`. The machine and named
 * sessions are lowercase. A named session may carry its permanent id, `host-a:session-a#k7f3q2xd`:
 * a name can change or pass to another session, the id does neither. Native app IDs are UUIDs or case-sensitive OpenCode `ses_` IDs.
 * A UUID may carry lowercase subagent marker segments; these record provenance under the
 * parent, not an independently addressable native child session.
 * No address carries a second `:`, so a
 * thread id (`node:thread:local:<uuid>`) and prose (`Host A - Session`, `router host-a:session-a`,
 * `Session worker · HOST-A`) are not route keys. The router's own name is not part of the key.
 * Shape validation does not certify a registered session or a working delivery route.
 */
const ROUTE_KEY = /^[a-z0-9][a-z0-9_-]*:([a-zA-Z0-9][a-zA-Z0-9._/#-]*)$/;
const NAMED_SESSION = /^[a-z0-9][a-z0-9._/-]*$/;
/** `<session>#<id>`, and after it the marker of a subagent, which has no id of its own. */
const IDENTIFIED_SESSION =
  /^([a-z0-9][a-z0-9._-]*)#([a-z][a-z0-9]{7})((?:\/[a-z0-9][a-z0-9._-]*)*)$/;
const UUID_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPENCODE_SESSION = /^ses_[a-zA-Z0-9]+$/;
const SUBAGENT_MARKER = /^[a-z0-9][a-z0-9._-]*$/;

function routeSessionOf(address: string): string | null {
  const matched = ROUTE_KEY.exec(address);
  return matched?.[0] === address ? (matched[1] ?? null) : null;
}

function appSessionOf(address: string): string | null {
  const session = routeSessionOf(address);
  return session?.startsWith('app/') ? session.slice(4) : null;
}

function isUuidAppSession(session: string): boolean {
  const [parent, ...markers] = session.split('/');
  return (
    parent !== undefined &&
    UUID_SESSION.test(parent) &&
    markers.every((marker) => SUBAGENT_MARKER.test(marker))
  );
}

/** True when `address` is shaped like a route key; the one predicate writers and audit share. */
export function isRouteKey(address: string): boolean {
  const session = routeSessionOf(address);
  if (session === null) return false;
  const native = appSessionOf(address);
  return native === null
    ? NAMED_SESSION.test(session) || IDENTIFIED_SESSION.test(session)
    : isUuidAppSession(native) || OPENCODE_SESSION.test(native);
}

/**
 * The name of the session an address stands for, when the address itself carries one.
 *
 * For a route key `<machine>:<session>` the session part is the name, without the permanent id
 * that may follow it (`sessionIdOf`). An address that names no session by
 * itself (`host-a:app/<uuid>`, `host-a:base/<uuid>`: the part after the machine is a path to a
 * thread whose name lives elsewhere and changes), a string that is not a route key and the
 * empty string have none: `null`. The one predicate that writers, readers and audit share.
 */
export function sessionNameOf(address: string): string | null {
  if (!isRouteKey(address)) return null;
  const session = address.slice(address.indexOf(':') + 1);
  return session.includes('/') ? null : session.replace(/#.*$/, '');
}

/**
 * The permanent id of the session an address belongs to, or `null` when the address carries none.
 * The address of a subagent (`host-a:session-a#k7f3q2xd/worker`) answers with the id of its session.
 */
export function sessionIdOf(address: string): string | null {
  return IDENTIFIED_SESSION.exec(routeSessionOf(address) ?? '')?.[2] ?? null;
}

/**
 * The session an address belongs to: the address without its subagent marker segments.
 *
 * A marker (`<machine>:<session>/<worker>`, `<machine>:app/<uuid>/<worker>`) records provenance
 * under the parent session and is not a session of its own (`isRouteKey`). So a marker alone
 * does not make a second executor: one session signing `…/w1`, `…/w2` is still one session.
 * An address that is not a route key is its own parent.
 */
export function parentSessionAddress(address: string): string {
  if (!isRouteKey(address)) return address;
  const colon = address.indexOf(':');
  const segments = address.slice(colon + 1).split('/');
  const kept = segments[0] === 'app' ? segments.slice(0, 2) : segments.slice(0, 1);
  return `${address.slice(0, colon + 1)}${kept.join('/')}`;
}

/**
 * What two addresses of one session have in common: its permanent id, whatever the session was
 * called when each was written, and the address itself where none was written. An address with an id
 * and one without are two keys even under one name, because the name may have passed to another session.
 */
export function sessionKeyOf(address: string): string {
  const id = sessionIdOf(address);
  return id === null ? parentSessionAddress(address) : `#${id}`;
}

/** `sessionKeyOf` with the marker of a subagent kept: the one who signed, not only its session. */
export function participantKeyOf(address: string): string {
  return `${sessionKeyOf(address)}${address.slice(parentSessionAddress(address).length)}`;
}

/** JSON preserves punctuation in exact runtime names; simple key=value rows remain convenient. */
export function parseParticipantArgument(value: string): Record<string, string> {
  if (value.trimStart().startsWith('{'))
    return ParticipantArgumentSchema.parse(JSON.parse(value));
  const fields: Record<string, string> = {};
  for (const pair of value.split(',')) {
    const at = pair.indexOf('=');
    const key = pair.slice(0, at).trim();
    if (at <= 0 || key === '' || Object.hasOwn(fields, key))
      throw new Error(
        'participant-argument-invalid: expected unique key=value pairs or a JSON object',
      );
    Object.defineProperty(fields, key, { value: pair.slice(at + 1), enumerable: true });
  }
  return fields;
}

/** One predicate for writers, consumers and audit; never infer a model or session from a name. */
export function participantSchema(
  policy: RepositoryPolicy,
  options: {
    sessionName?: boolean;
    requireModel?: boolean;
    requireProject?: boolean;
  } = {},
) {
  RepositoryPolicySchema.parse(policy);
  return ParticipantFieldsSchema.superRefine((entry, context) => {
    const issue = (field: string, message: string) =>
      context.addIssue({ code: 'custom', path: [field], message });
    if (!roles.has(entry.role))
      issue('role', 'role must name a declared participant role');
    if (entry.event !== undefined && !EPOCH_PARTICIPANT_EVENT.test(entry.event))
      issue('event', 'event must be open, slice:<N> (N >= 1), or close');
    const instant = `${entry.at.slice(0, 10)}T${entry.at.slice(11, 16)}:00${entry.at.slice(17)}`;
    if (
      !WRITTEN_TIMESTAMP.test(entry.at) ||
      !OffsetInstantSchema.safeParse(instant).success
    )
      issue('at', 'at must be a timestamp with time and numeric timezone');
    if (entry.name !== undefined) {
      if (entry.name.trim() === '') issue('name', 'name is required for a human');
      for (const field of agentFields) {
        if (Object.hasOwn(entry, field))
          issue(field, `${field} is not a human identity field`);
      }
      return;
    }
    if (entry.harness === undefined || entry.harness.trim() === '')
      issue('harness', 'harness is required for an AI participant');
    const model = ParticipantModelSchema.safeParse(entry.model);
    if (!model.success)
      for (const finding of model.error.issues) issue('model', finding.message);
    else if (options.requireModel === true && model.data === '')
      issue(
        'model',
        'model must be a non-empty exact runtime signal from the declared participantModelRequiredSince hour',
      );
    if (policy === 'own-private' && !entry.address?.trim() && !entry.title?.trim())
      issue('address', 'address or title is required for a private AI participant');
    if (
      policy === 'own-private' &&
      entry.address !== undefined &&
      entry.address.trim() !== '' &&
      !isRouteKey(entry.address)
    )
      issue(
        'address',
        'address must be a route key <machine>:<session> or <machine>:<session>#<id>, such as host-a:session-a or host-a:session-a#k7f3q2xd; a session title belongs in `title`',
      );
    if (policy === 'own-private' && entry.address && isRouteKey(entry.address)) {
      const native = appSessionOf(entry.address);
      if (native !== null) {
        if (OPENCODE_SESSION.test(native) && entry.harness !== 'OpenCode')
          issue('harness', 'an OpenCode native ses_ address requires harness: OpenCode');
        if (entry.harness === 'OpenCode' && !OPENCODE_SESSION.test(native))
          issue('address', 'an OpenCode native app address requires its exact ses_ ID');
      }
    }
    if (
      options.sessionName === true &&
      policy === 'own-private' &&
      entry.address?.trim() &&
      isRouteKey(entry.address)
    ) {
      /* A named address already says the session's name; a second spelling is a copy or a guess. */
      const named = sessionNameOf(entry.address);
      if (named !== null && entry.title !== undefined)
        issue(
          'title',
          `title must not appear beside a named address: ${entry.address} already names the session ${named}`,
        );
      if (named === null && !entry.title?.trim())
        issue(
          'title',
          `title is required: ${entry.address} names no session by itself, so the thread's name is written in title`,
        );
    }
    if (
      options.sessionName === true &&
      policy === 'own-private' &&
      !entry.address?.trim()
    )
      issue(
        'address',
        'address is required and must be a route key <machine>:<session>: a row with only a title cannot be answered or opened',
      );
    if (policy === 'own-private' && entry.project !== undefined && !entry.project.trim())
      issue('project', 'project must be a non-empty project key');
    else if (
      options.requireProject === true &&
      policy === 'own-private' &&
      !entry.project?.trim()
    )
      issue(
        'project',
        'project is required for a private AI participant from the declared participantProjectSince hour',
      );
    if (
      options.requireProject === true &&
      policy === 'own-private' &&
      options.sessionName !== true &&
      entry.address?.trim() &&
      isRouteKey(entry.address) &&
      appSessionOf(entry.address) !== null &&
      !entry.title?.trim()
    )
      issue(
        'title',
        `title is required: ${entry.address} is an opaque app address, so the thread's name must be written in title`,
      );
    const privateFields: readonly ('address' | 'title' | 'project')[] = [
      'address',
      'title',
      'project',
    ];
    for (const field of privateFields) {
      if (policy !== 'own-private' && entry[field] !== undefined) {
        issue(field, `${field} must not appear in a public or client participant record`);
      }
    }
  });
}

/** Public output has no routing metadata, even when its caller knows the full session. */
export function participantForPolicy(
  fields: Record<string, string>,
  policy: RepositoryPolicy,
  at: string,
  options: {
    sessionName?: boolean;
    requireModel?: boolean;
    requireProject?: boolean;
  } = {},
): Participant {
  const { address, title, project, ...redacted } = fields;
  const parsed = participantSchema(policy, options).safeParse({
    ...(policy === 'own-private' ? fields : redacted),
    at,
  });
  if (!parsed.success)
    throw new Error(
      `participant-identity-invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'entry'}: ${issue.message}`)
        .join('; ')}`,
    );
  return parsed.data;
}
