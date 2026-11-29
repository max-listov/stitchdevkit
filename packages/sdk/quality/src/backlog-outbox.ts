import path from 'node:path';
import { fieldOf, frontmatterOf } from './backlog-contract-corpus.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import type {
  BacklogContractSettings,
  BacklogFinding,
} from './backlog-contract-schema.ts';
import { outboxDraftLocation } from './backlog-file-location.ts';
import { FLEET_NODE_IDENTITY_SOURCE } from './fleet-node-identity.ts';
import {
  type RepositoryPolicy,
  RepositoryPolicySchema,
} from './repository-content-contract.ts';

/**
 * Canonical outbox hygiene: the retired `<backlogRoot>/outbox/` location, recipient visibility
 * policy and private references in drafts addressed to public or client repositories.
 *
 * Public-outbox privacy checks use purely structural shapes (home paths, tilde paths,
 * fleet-style node identities, credentials in URLs, routing metadata, private `-dev`
 * repository keys) — never a compiled-in list of private names.
 */

type ExternalRepositoryPolicy = Extract<
  RepositoryPolicy,
  'public-source' | 'client-source'
>;

const PRIVATE_PATTERNS: readonly { pattern: RegExp; trimLeading?: boolean }[] = [
  {
    pattern:
      /(?:^|[\s(`"'=:,]|file:\/\/)\/(?:home|Users)\/[A-Za-z0-9._-]+\/[^\s`"')>,;]*/g,
    trimLeading: true,
  },
  {
    pattern: /(?:^|[\s(`"'=:,]|file:\/\/)\/root\/[^\s`"')>,;]*/g,
    trimLeading: true,
  },
  {
    pattern: /(?:^|[\s(`"'=:,])~\/[A-Za-z0-9._-]+(?:\/[^\s`"')>,;]*)?/g,
    trimLeading: true,
  },
  {
    pattern: new RegExp(FLEET_NODE_IDENTITY_SOURCE, 'g'),
  },
  {
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/g,
  },
  {
    pattern:
      /\b[a-z0-9][a-z0-9_-]*:app\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|ses_[a-zA-Z0-9]+)\b/g,
  },
  {
    pattern: /^(?:responsible|target-repo):/gi,
  },
  {
    pattern:
      /(?<![A-Za-z0-9._/-])(?!(?:packages|scripts|src|apps|docs|test|tests|origin|refs|node_modules|dist|build)\/)[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*-dev(?::[A-Za-z0-9._/-]+|(?![A-Za-z0-9._/-]))/g,
  },
];

function isExternalPolicy(
  policy: string | null | undefined,
): policy is ExternalRepositoryPolicy {
  return policy === 'public-source' || policy === 'client-source';
}

/** Canonical refusal for the retired `<backlogRoot>/outbox/` location. */
export function outboxCanonicalPathFinding(
  file: string,
  backlogRoot: string,
  documentationRoots: readonly string[],
): BacklogFinding {
  const preferredDocRoot = documentationRoots[0] ?? 'docs';
  return {
    file,
    line: 1,
    token: path.relative(backlogRoot, file) || 'outbox',
    reason: 'outbox-canonical-path',
    hint: `\`${backlogRoot}/outbox/\` is not a canonical outbox path: move transfer drafts to \`${preferredDocRoot}/outbox/<recipient>/<slug>.md\``,
    repairable: false,
  };
}

type OutboxPolicyResolution =
  | { status: 'external'; policy: ExternalRepositoryPolicy }
  | { status: 'private' }
  | { status: 'invalid'; value: string };

/**
 * Resolves whether an outbox document targets an external (`public-source`/`client-source`)
 * repository or a private one.
 *
 * Precedence:
 * 1. If the hosting repository itself is external, every file inside it is external.
 * 2. Explicit `rules.outboxRecipientPolicies[recipient]` (including `own-private` override).
 * 3. Frontmatter `recipient-policy` (refused explicitly when misspelled).
 * 4. Paired `source` repository policy when recipient matches its short name or `implementation-repository`.
 */
export function resolveOutboxRecipientPolicy(input: {
  recipient: string;
  text: string;
  repositoryPolicy?: RepositoryPolicy;
  outboxRecipientPolicies?: Readonly<Record<string, RepositoryPolicy>>;
  sourceRepository?: { repositoryId: string; policy: RepositoryPolicy };
}): OutboxPolicyResolution {
  const declaredInDraft = fieldOf(input.text, 'recipient-policy');
  if (
    declaredInDraft !== null &&
    !RepositoryPolicySchema.safeParse(declaredInDraft).success
  ) {
    return { status: 'invalid', value: declaredInDraft };
  }
  if (isExternalPolicy(input.repositoryPolicy)) {
    return { status: 'external', policy: input.repositoryPolicy };
  }
  const configured = input.outboxRecipientPolicies?.[input.recipient];
  if (configured !== undefined) {
    return isExternalPolicy(configured)
      ? { status: 'external', policy: configured }
      : { status: 'private' };
  }
  if (declaredInDraft !== null) {
    return isExternalPolicy(declaredInDraft)
      ? { status: 'external', policy: declaredInDraft }
      : { status: 'private' };
  }
  const source = input.sourceRepository;
  if (source !== undefined && isExternalPolicy(source.policy)) {
    const shortName = source.repositoryId.split('/').pop();
    const implementationRepo = fieldOf(input.text, 'implementation-repository');
    if (input.recipient === shortName || implementationRepo === source.repositoryId) {
      return { status: 'external', policy: source.policy };
    }
  }
  return { status: 'private' };
}

/**
 * Effective participant-identity policy for one document.
 *
 * An outbox draft addressed to a `public-source` or `client-source` recipient must omit
 * private routing metadata (`address`/`title`/`project`) even when staged inside an `own-private`
 * repository; both the participant audit and `stamp --participant` share this resolver so
 * the two gates never contradict each other.
 */
export function effectiveDocumentParticipantPolicy(input: {
  file: string;
  text: string;
  documentationRoots: readonly string[];
  repositoryPolicy?: RepositoryPolicy;
  outboxRecipientPolicies?: Readonly<Record<string, RepositoryPolicy>>;
  sourceRepository?: { repositoryId: string; policy: RepositoryPolicy };
}): RepositoryPolicy | undefined {
  const located = outboxDraftLocation(input.file, input.documentationRoots);
  if (located === null) return input.repositoryPolicy;
  const resolved = resolveOutboxRecipientPolicy({
    recipient: located.recipient,
    text: input.text,
    repositoryPolicy: input.repositoryPolicy,
    outboxRecipientPolicies: input.outboxRecipientPolicies,
    sourceRepository: input.sourceRepository,
  });
  return resolved.status === 'external' ? resolved.policy : input.repositoryPolicy;
}

/**
 * The repository keys a public draft must not name: this repository's own key when it is
 * private, and every paired repository declared private (`policy: own-private`, or a
 * `private-workspace` relation, which is private by definition). A private key need not end
 * in `-dev`; the declaration, not the spelling, says it is private.
 */
function privateRepositoryKeys(settings: BacklogContractSettings): string[] {
  const keys = new Set<string>();
  if (
    settings.participantPolicy === 'own-private' &&
    settings.repositoryKey !== undefined
  )
    keys.add(settings.repositoryKey);
  for (const paired of settings.pairedRepos ?? []) {
    if (paired.policy === 'own-private' || paired.relation === 'private-workspace')
      keys.add(paired.repositoryId);
  }
  return [...keys];
}

/** Whether a line names a key as a whole key, not as the prefix of a longer one. */
function mentionsKey(line: string, key: string): boolean {
  for (let at = line.indexOf(key); at !== -1; at = line.indexOf(key, at + 1)) {
    const before = line[at - 1] ?? '';
    const after = line[at + key.length] ?? '';
    if (!/[A-Za-z0-9._/-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) return true;
  }
  return false;
}

function cleanMatchedToken(raw: string, trimLeading: boolean): string {
  if (!trimLeading) return raw;
  return raw.replace(/^[\s(`"'=:,]+/, '').replace(/^file:\/\//, '');
}

/**
 * Checks all Markdown files under `<documentationRoot>/outbox/<recipient>/` addressed to
 * public or client repositories for private references and participant routing metadata.
 */
export function inspectOutboxPrivateReferences(input: {
  outboxTexts: ReadonlyMap<string, string>;
  documentationRoots: readonly string[];
  settings: BacklogContractSettings;
}): BacklogFinding[] {
  const findings: BacklogFinding[] = [];
  const privateKeys = privateRepositoryKeys(input.settings);
  for (const [file, text] of input.outboxTexts) {
    const located = outboxDraftLocation(file, input.documentationRoots);
    if (located === null) continue;
    const { recipient } = located;
    const resolved = resolveOutboxRecipientPolicy({
      recipient,
      text,
      repositoryPolicy: input.settings.participantPolicy,
      outboxRecipientPolicies: input.settings.outboxRecipientPolicies,
      sourceRepository: input.settings.sourceRepository,
    });
    if (resolved.status === 'invalid') {
      findings.push({
        file,
        line: 1,
        token: resolved.value,
        reason: 'invalid-outbox-recipient-policy',
        hint: `\`recipient-policy: ${resolved.value}\` is not a valid repository policy (expected own-private, public-source or client-source)`,
        repairable: false,
      });
      continue;
    }
    if (resolved.status !== 'external') continue;
    const { policy } = resolved;

    for (const entry of participantsOf(frontmatterOf(text))) {
      const privateMetadata: ReadonlyArray<{
        field: 'address' | 'title' | 'project';
        label: string;
        value: string;
      }> = [
        { field: 'address', label: 'routing metadata', value: entry.address },
        { field: 'title', label: 'session title', value: entry.title },
        { field: 'project', label: 'project key', value: entry.project },
      ];
      for (const item of privateMetadata) {
        if (item.value === '') continue;
        findings.push({
          file,
          line: 1,
          token: `participants.${item.field}`,
          reason: 'outbox-private-reference',
          hint: `outbox draft for ${policy} recipient \`${recipient}\` carries private participant ${item.label} (\`${item.field}\`); strip private routing fields before publishing`,
          repairable: false,
        });
      }
    }

    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      const lineNumber = index + 1;
      const seenOnLine = new Set<string>();
      const record = (token: string, hint: string) => {
        if (seenOnLine.has(token)) return;
        seenOnLine.add(token);
        findings.push({
          file,
          line: lineNumber,
          token,
          reason: 'outbox-private-reference',
          hint,
          repairable: false,
        });
      };
      for (const key of privateKeys) {
        if (!mentionsKey(line, key)) continue;
        record(
          key,
          `outbox draft for ${policy} recipient \`${recipient}\` references private repository \`${key}\``,
        );
      }
      for (const { pattern, trimLeading } of PRIVATE_PATTERNS) {
        for (const match of line.matchAll(pattern)) {
          const token = cleanMatchedToken(match[0] ?? '', trimLeading === true);
          if (token === '') continue;
          if (privateKeys.some((key) => token.startsWith(key))) continue;
          record(
            token,
            `outbox draft for ${policy} recipient \`${recipient}\` contains private reference \`${token}\`; replace with a public, repo-neutral description`,
          );
        }
      }
    }
  }
  return findings;
}
