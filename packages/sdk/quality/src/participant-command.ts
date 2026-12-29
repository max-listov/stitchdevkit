import { shellQuote } from '../../src/shell-quote.ts';
import {
  documentParticipantPolicy,
  readCallerPassportProject,
} from './document-participants.ts';
import { PARTICIPANT_ROLES, parseParticipantArgument } from './participant-identity.ts';
import { RepositoryPolicySchema } from './repository-content-contract.ts';

/** `stamp --participant` as the command line gave it, before anything is written. */
export interface ParticipantRequest {
  /** The document as the caller spelled it, and the file it is. */
  readonly document: string;
  readonly file: string;
  /** The value of `--participant`. */
  readonly argument: string;
  readonly policy: string | undefined;
  readonly project: string | undefined;
  /** The date switches given beside it. */
  readonly dates: readonly string[];
  readonly callerDirectory: string;
}

/** A part of the command: what a refusal calls it, and what stands in the command until it is known. */
const OWED = {
  role: `<${PARTICIPANT_ROLES.join('|')}>`,
  harness: '<harness>',
  model: '<runtime-model>',
  address: '<machine>:<session>',
  '--project': '<project-key>',
  '--participant-policy': `<${RepositoryPolicySchema.options.join('|')}>`,
} as const;
type Owed = keyof typeof OWED;

/**
 * What can be read of an argument the parser refused, so the command of the refusal repeats what the
 * caller has given. A lone role (`--participant authored`) is read as the role it names.
 */
function readableFields(argument: string): Record<string, string> {
  const fields: Record<string, string> = {};
  if (argument.trimStart().startsWith('{')) return fields;
  for (const token of argument.split(',')) {
    const at = token.indexOf('=');
    if (at > 0) fields[token.slice(0, at).trim()] = token.slice(at + 1);
    else if (PARTICIPANT_ROLES.includes(token.trim())) fields.role = token.trim();
  }
  return fields;
}

function parsedFields(argument: string): {
  fields: Record<string, string>;
  problem: string | null;
} {
  try {
    return { fields: parseParticipantArgument(argument), problem: null };
  } catch {
    // tolerates: the refusal says what an argument looks like and shows a whole command of it.
    return {
      fields: readableFields(argument),
      problem: '--participant takes unique key=value pairs or a JSON object of strings',
    };
  }
}

/** The whole command: what was given as it was given, what is owed in angle brackets. */
function wholeCommand(
  request: ParticipantRequest,
  fields: Readonly<Record<string, string>>,
  owed: readonly Owed[],
): string {
  const flag = (name: '--project' | '--participant-policy', value: string | undefined) =>
    owed.includes(name)
      ? [`${name} ${shellQuote(OWED[name])}`]
      : value !== undefined
        ? [`${name} ${shellQuote(value)}`]
        : [];
  const row: Record<string, string> = {};
  for (const field of ['role', 'harness', 'model', 'address'] as const)
    if (owed.includes(field)) row[field] = OWED[field];
    else if (fields[field] !== undefined) row[field] = fields[field];
  const whole = { ...row, ...fields };
  const pairs = Object.entries(whole);
  const argument = pairs.some(([, value]) => value.includes(','))
    ? JSON.stringify(whole)
    : pairs.map(([field, value]) => `${field}=${value}`).join(',');
  return [
    'devkit quality stamp',
    ...request.dates,
    `--participant ${shellQuote(argument)}`,
    ...flag('--project', request.project),
    ...flag('--participant-policy', request.policy),
    shellQuote(request.document),
  ].join(' ');
}

/**
 * Everything a participant command still owes, in one refusal with the command that would pass; `null`
 * when nothing is missing.
 *
 * Each missing part used to be refused alone, so a draft written outside every repository took five
 * refusals before it was signed. A document no passport governs owes two parts more: its policy, which is
 * declared and never guessed from a path, and the project a private row comes from, which no passport
 * says and the project that receives the draft asks for.
 */
export async function participantRefusal(
  request: ParticipantRequest,
): Promise<string | null> {
  const { fields, problem } = parsedFields(request.argument);
  const declared = await documentParticipantPolicy(request.file);
  const known =
    request.policy === undefined ||
    RepositoryPolicySchema.safeParse(request.policy).success;
  const policy = declared.policy ?? (known ? request.policy : undefined);
  const owed: Owed[] = [];
  if (fields.role === undefined) owed.push('role');
  if (fields.name === undefined) {
    if (fields.harness === undefined) owed.push('harness');
    if (fields.model === undefined) owed.push('model');
    const mayBePrivate = policy === undefined || policy === 'own-private';
    if (mayBePrivate && fields.address === undefined && fields.title === undefined)
      owed.push('address');
    if (
      mayBePrivate &&
      !declared.governed &&
      request.project === undefined &&
      fields.project === undefined
    ) {
      const caller = await readCallerPassportProject(request.callerDirectory);
      if (!caller.found || caller.project === undefined) owed.push('--project');
    }
  }
  if (policy === undefined || !known) owed.push('--participant-policy');
  if (problem === null && owed.length === 0) return null;
  return [
    `participant-command-incomplete: ${[
      ...(problem === null ? [] : [problem]),
      ...(owed.length === 0 ? [] : [`missing ${owed.join(', ')}`]),
    ].join('; ')}`,
    `  ${wholeCommand(request, fields, owed)}`,
  ].join('\n');
}
