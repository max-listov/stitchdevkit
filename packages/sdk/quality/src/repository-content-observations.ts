import type {
  RepositoryContentDeclaration,
  RepositoryContentFinding,
  RepositoryContentReceipt,
  RepositoryObservation,
  RepositoryOperationEvidence,
} from './repository-content-contract.ts';
import type { RepositoryInventory } from './repository-content-inventory.ts';

function observation(
  status: RepositoryObservation['status'],
  reason: string,
  scope: string,
): RepositoryObservation {
  return { status, reason, scope, provenance: 'inspection', evidence: null };
}
function contains(root: string, file: string) {
  return root === file || file.startsWith(`${root}/`);
}

export function boundaryFindings(
  declaration: RepositoryContentDeclaration,
  inventory: RepositoryInventory,
): RepositoryContentFinding[] {
  const findings: RepositoryContentFinding[] = [];
  const surfaces = [...declaration.surfaces].sort(
    (a, b) => b.path.length - a.path.length,
  );
  for (const entry of inventory.entries) {
    const surface = surfaces.find((candidate) => contains(candidate.path, entry.path));
    if (
      !surface &&
      entry.kind === 'directory' &&
      surfaces.some((candidate) => contains(entry.path, candidate.path))
    )
      continue;
    if (!surface || surface.classification === 'unclassified')
      findings.push({ path: entry.path, reason: 'unclassified' });
    else if (
      surface.classification === 'internal' &&
      declaration.policy !== 'own-private'
    )
      findings.push({ path: entry.path, reason: 'internal-content' });
  }
  /*
   * A root is accused of being absent only when the walk could have found it.
   *
   * An inventory that stopped at its entry limit does not know what it did not
   * reach, and "not in the entries" then means "not looked at" rather than "not
   * there". Reported at a consumer: a working tree with dependencies installed
   * spent the whole budget inside `node_modules`, and the verdict accused the
   * repository of missing `docs` and `docs/backlog` — both present, both never
   * visited. The same run already says the inspection was incomplete, so the
   * accusation added nothing except a false one.
   */
  /*
   * A declared root may name a shape rather than a path, and this lane
   * compared strings. So a repository declaring the fractal layout this
   * package supports was accused by another lane of not holding the root it
   * had just been read from: the directories were all there, the literal
   * segment with a star was not, and the verdict named the one that cannot
   * exist. A refusal about a correct repository costs the reader more than
   * silence, and this one arrived from the feature that made the layout legal
   * in the first place.
   *
   * A star stands for one whole segment, exactly as it does where these roots
   * are expanded, so a literal root still matches itself and nothing else.
   */
  for (const root of [...declaration.documentationRoots, ...declaration.backlogRoots]) {
    const matched = inventory.entries.filter((candidate) =>
      matchesRoot(root, candidate.path),
    );
    if (matched.length === 0) {
      if (inventory.complete) findings.push({ path: root, reason: 'missing-root' });
      continue;
    }
    for (const entry of matched) {
      if (entry.kind !== 'directory')
        findings.push({ path: entry.path, reason: 'not-directory' });
    }
  }
  return findings;
}

/** Whether one inventory path is what a declared root names, star and all. */
export function matchesRoot(root: string, candidate: string): boolean {
  const wanted = root.split('/');
  const written = candidate.split('/');
  if (wanted.length !== written.length) return false;
  return wanted.every((segment, index) => segment === '*' || segment === written[index]);
}

function attestation(input: {
  operation: RepositoryOperationEvidence['operation'];
  evidence: RepositoryOperationEvidence[];
  inputDigest: string;
  repositoryId: string;
  now: string;
  complete: boolean;
}): RepositoryObservation {
  const candidates = input.evidence.filter(
    (entry) => entry.operation === input.operation,
  );
  const value = candidates.at(0);
  const unknown: RepositoryObservation = {
    status: 'unknown',
    reason: 'No current matching operation evidence',
    scope: input.operation,
    provenance: 'not-observed',
    evidence: null,
  };
  if (!input.complete || candidates.length !== 1 || !value) return unknown;
  if (
    value.repositoryId !== input.repositoryId ||
    value.inputDigest !== input.inputDigest ||
    Date.parse(value.observedAt) > Date.parse(input.now) ||
    Date.parse(value.expiresAt) <= Date.parse(input.now)
  )
    return unknown;
  return {
    status: value.status,
    reason: value.reason,
    scope: value.scope,
    provenance: 'caller-attestation',
    evidence: value,
  };
}

export function repositoryObservations(input: {
  declaration: RepositoryContentDeclaration;
  inventory: RepositoryInventory;
  findings: RepositoryContentFinding[];
  registeredRepositoryIds: string[];
  evidence: RepositoryOperationEvidence[];
  inputDigest: string;
  now: string;
}): RepositoryContentReceipt['observations'] {
  const { declaration, inventory, findings } = input;
  const occurrences = input.registeredRepositoryIds.filter(
    (id) => id === declaration.repositoryId,
  ).length;
  const identity =
    occurrences > 1
      ? observation(
          'violation',
          'Duplicate repository identity in supplied logical repository registry',
          'repository-registry',
        )
      : occurrences === 1
        ? observation(
            'conforms',
            'One matching logical repository identity in supplied registry',
            'repository-registry',
          )
        : observation(
            'unknown',
            'Identity is declared; registry uniqueness is not observed',
            'repository-registry',
          );
  const layout = findings.some(
    (entry) => entry.reason === 'missing-root' || entry.reason === 'not-directory',
  );
  const contentViolation = findings.some((entry) =>
    ['internal-content', 'symlink', 'special-file'].includes(entry.reason),
  );
  const unclassified = findings.some((entry) => entry.reason === 'unclassified');
  const external = (operation: RepositoryOperationEvidence['operation']) =>
    attestation({
      ...input,
      operation,
      repositoryId: declaration.repositoryId,
      complete: inventory.complete,
    });
  return {
    identity,
    documentation: observation(
      !inventory.complete ? 'unknown' : layout ? 'violation' : 'conforms',
      !inventory.complete
        ? 'Checkout inspection is incomplete'
        : layout
          ? 'Declared documentation root is missing or not a directory'
          : 'Declared documentation roots are directories; prose is not classified',
      'declared-documentation-roots',
    ),
    contentBoundary: observation(
      contentViolation
        ? 'violation'
        : !inventory.complete || unclassified
          ? 'unknown'
          : 'conforms',
      contentViolation
        ? 'Declared content boundary is violated'
        : !inventory.complete
          ? 'Checkout inspection is incomplete'
          : unclassified
            ? 'Unclassified paths require explicit review'
            : 'All inspected paths satisfy declared classifications; not a secret or prose audit',
      'checkout-content-excluding-git-metadata',
    ),
    buildIndependence: external('repository.build-independence/v1'),
    publicationHistory: external('repository.publication-history/v1'),
    backup: external('repository.backup/v1'),
  };
}
