import { z } from 'zod';
import packageMetadata from '../../package.json' with { type: 'json' };
import { BACKLOG_STAGES } from './backlog-reference.ts';
import { repositoryContentFromPassport } from './passport-content.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import { PassportSchema } from './passport-schema.ts';
import {
  type RepositoryContentReceipt,
  RepositoryContentReceiptSchema,
  RepositoryOperationEvidenceSchema,
  RepositoryPolicySchema,
} from './repository-content-contract.ts';
import { contentDigest, inventoryRepository } from './repository-content-inventory.ts';
import {
  RepositoryInspectionBudgetSchema,
  resolveRepositoryInspectionLimits,
} from './repository-content-limits.ts';
import {
  boundaryFindings,
  matchesRoot,
  repositoryObservations,
} from './repository-content-observations.ts';
import { backlogRootValues } from './repository-layout-schema.ts';

const InspectionSchema = z.strictObject({
  root: z.string().min(1),
  declaration: PassportSchema,
  policy: RepositoryPolicySchema.optional(),
  inputRevision: z.string().min(1).max(200).nullable().default(null),
  registeredRepositoryIds: z.array(z.string().min(1).max(200)).max(10_000).default([]),
  evidence: z.array(RepositoryOperationEvidenceSchema).max(16).default([]),
  budget: RepositoryInspectionBudgetSchema.optional(),
});
export type RepositoryContentInspectionInput = z.input<typeof InspectionSchema>;

/** Reads only: no build, shell, network, source mutation, receipt write or inferred membership. */
export async function inspectRepositoryContent(
  input: RepositoryContentInspectionInput,
): Promise<RepositoryContentReceipt> {
  const parsed = InspectionSchema.parse(input);
  const declaredContent = repositoryContentFromPassport(parsed.declaration, {
    ...(parsed.policy === undefined ? {} : { policy: parsed.policy }),
  });
  const limits = resolveRepositoryInspectionLimits(parsed.budget);
  const budget = {
    deadline: performance.now() + limits.milliseconds,
    entries: 0,
    bytes: 0,
  };
  const inventory = await inventoryRepository(parsed.root, limits, budget);
  if (inventory.complete) {
    const confirmation = await inventoryRepository(parsed.root, limits, budget);
    if (
      !confirmation.complete ||
      contentDigest(inventory.entries) !== contentDigest(confirmation.entries)
    ) {
      inventory.complete = false;
      if (confirmation.complete)
        inventory.findings.push({ path: '.', reason: 'changed' });
      else inventory.findings.push(...confirmation.findings);
      inventory.findingsTruncated ||= confirmation.findingsTruncated;
    }
  }
  const declaredBacklogRoots = parsed.declaration.layout?.backlogRoots;
  const directories = new Set(
    inventory.entries
      .filter((entry) => entry.kind === 'directory')
      .map((entry) => entry.path),
  );
  const resolvedBacklogRoots =
    declaredBacklogRoots === undefined
      ? undefined
      : backlogRootValues(declaredBacklogRoots).flatMap((pattern) => {
          if (!pattern.split('/').includes('*')) return [pattern];
          const roots = [...directories].filter(
            (entry) =>
              matchesRoot(pattern, entry) &&
              BACKLOG_STAGES.some((name) => directories.has(`${entry}/${name}`)),
          );
          if (roots.length === 0 && inventory.complete)
            inventory.findings.push({ path: pattern, reason: 'missing-root' });
          return roots;
        });
  const declaration = {
    ...declaredContent,
    ...(resolvedBacklogRoots === undefined ? {} : { backlogRoots: resolvedBacklogRoots }),
  };
  if (inventory.complete && performance.now() > budget.deadline) {
    inventory.complete = false;
    inventory.findings.push({ path: '.', reason: 'limit' });
  }
  const findings = [...inventory.findings, ...boundaryFindings(declaration, inventory)];
  const declaredPolicy = declaredRepositoryPolicy(parsed.declaration);
  const policyDigest =
    declaredPolicy !== undefined
      ? contentDigest(parsed.declaration)
      : contentDigest({
          declaration: parsed.declaration,
          policy: declaredContent.policy,
        });
  const inputDigest = contentDigest({
    validatorVersion: packageMetadata.version,
    policyDigest,
    limits,
    entries: inventory.entries,
  });
  const now = new Date().toISOString();
  const body = {
    schema: 'repository-content-receipt/v1',
    repositoryId: declaration.repositoryId,
    validatorVersion: packageMetadata.version,
    observedAt: now,
    inputRevision: parsed.inputRevision,
    inputDigest,
    policyDigest,
    complete: inventory.complete,
    limits,
    entries: inventory.entries.length,
    bytes: inventory.bytes,
    findings: findings.slice(0, limits.findings),
    findingsTruncated: inventory.findingsTruncated || findings.length > limits.findings,
    observations: repositoryObservations({
      ...parsed,
      declaration,
      inventory,
      findings,
      inputDigest,
      now,
    }),
  };
  return RepositoryContentReceiptSchema.parse({
    ...body,
    receiptDigest: contentDigest(body),
  });
}

/** Recompute, not just checksum. Attestation inputs and registry remain caller-owned. */
export async function verifyRepositoryContentReceipt(
  input: RepositoryContentInspectionInput,
  receipt: unknown,
): Promise<RepositoryContentReceipt> {
  const stored = RepositoryContentReceiptSchema.parse(receipt);
  const { receiptDigest, ...body } = stored;
  if (contentDigest(body) !== receiptDigest)
    throw new Error('Repository content receipt digest mismatch');
  if (Date.parse(stored.observedAt) > Date.now())
    throw new Error('Repository content receipt is future-dated');
  if (!stored.complete) throw new Error('Repository content inspection is incomplete');
  const current = await inspectRepositoryContent(input);
  const { receiptDigest: _currentDigest, ...currentBody } = current;
  if (
    !current.complete ||
    contentDigest({ ...currentBody, observedAt: stored.observedAt }) !== receiptDigest
  ) {
    throw new Error('Repository content receipt is stale or its observations differ');
  }
  return stored;
}
