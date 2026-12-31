import { z } from 'zod';
import { SemanticVersionSchema } from '../../src/semantic-version.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../src/wire-primitives.ts';
import { parseBacklogReference } from './backlog-reference.ts';
import { DocumentIdSchema } from './document-id-schema.ts';

const CoordinateSchema = z.string().regex(/^\S+$/).max(214);
/** The `id` of a task, or the UUID a task had before the documents were numbered: publications still name those. */
const WorkItemIdSchema = z.union([DocumentIdSchema, z.uuid()]);
export const TaskResultTaskIdentitySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('work-item'), id: WorkItemIdSchema }),
  z.strictObject({
    kind: z.literal('task-address'),
    address: z
      .string()
      .max(512)
      .refine((value) => {
        const parsed = parseBacklogReference(value);
        return (
          parsed.ok &&
          (parsed.reference.kind === 'task' || parsed.reference.kind === 'foreign-task')
        );
      }, 'task identity must be a stage-free canonical task address'),
  }),
]);
export type TaskResultTaskIdentity = z.infer<typeof TaskResultTaskIdentitySchema>;
/** Allocated once for one accepted implementation; reopening requires a new UUID. */
export const TaskResultIdentitySchema = z.strictObject({
  task: TaskResultTaskIdentitySchema,
  implementationId: z.uuid(),
});
export type TaskResultIdentity = z.infer<typeof TaskResultIdentitySchema>;
export const TaskResultIncludedFileSchema = z.strictObject({
  path: z
    .string()
    .max(512)
    .refine(
      (value) =>
        /^[A-Za-z0-9._@+/-]+$/.test(value) &&
        !value.startsWith('/') &&
        value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    ),
  digest: Sha256HexSchema,
});
const IncludedFilesSchema = z
  .array(TaskResultIncludedFileSchema)
  .min(1)
  .max(256)
  .refine(
    (values) => new Set(values.map((item) => item.path)).size === values.length,
    'included files must be unique',
  );
export const TaskResultBuildProofSchema = z.strictObject({
  schema: z.literal('task-result-package-build/v1'),
  result: TaskResultIdentitySchema,
  project: CoordinateSchema,
  registry: CoordinateSchema,
  package: CoordinateSchema,
  version: SemanticVersionSchema,
  acceptedSourceSha: GitShaSchema,
  acceptedAt: UtcInstantSchema,
  sourceSha: GitShaSchema,
  archiveDigest: Sha256HexSchema,
  includedFiles: IncludedFilesSchema,
  /** Optional producer seal of the complete accepted set, including other packages. */
  ownerCompositionDigest: Sha256HexSchema.optional(),
  verification: z.strictObject({
    artifactDigest: Sha256HexSchema,
    gates: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/))
      .min(1)
      .max(64)
      .refine(
        (values) => values.join('\0') === [...new Set(values)].sort().join('\0'),
        'gates must be unique and sorted',
      ),
    ranOn: z.strictObject({
      platform: z.string().min(1),
      arch: z.string().min(1),
      runtimeVersion: z.string().min(1),
    }),
    completedAt: UtcInstantSchema,
  }),
  frozenAt: UtcInstantSchema,
  digest: Sha256HexSchema,
});
export type TaskResultBuildProof = z.infer<typeof TaskResultBuildProofSchema>;
const RegistryReceiptFields = {
  authority: CoordinateSchema,
  receiptId: z.string().min(1).max(256),
  registry: CoordinateSchema,
  package: CoordinateSchema,
  version: SemanticVersionSchema,
  sourceSha: GitShaSchema,
  archiveDigest: Sha256HexSchema,
  publishedAt: UtcInstantSchema,
  observedAt: UtcInstantSchema,
};
export const TaskResultHttpRegistryReceiptSchema = z.strictObject({
  schema: z.literal('task-result-registry-receipt/v1'),
  ...RegistryReceiptFields,
  url: z.url({ protocol: /^https?$/ }).max(1024),
});
/** A content address in a signed origin; no private filesystem path is published. */
export const TaskResultOriginReceiptSchema = z
  .strictObject({
    schema: z.literal('task-result-origin-receipt/v1'),
    ...RegistryReceiptFields,
    url: z.string().regex(/^release-origin:sha256:[0-9a-f]{64}$/),
    releaseDigest: Sha256HexSchema,
    suiteDigest: Sha256HexSchema,
    producerKeyId: Sha256HexSchema,
  })
  .superRefine((value, context) => {
    if (value.url !== `release-origin:sha256:${value.releaseDigest}`)
      context.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'origin address must name the verified release digest',
      });
  });
export const TaskResultRegistryReceiptSchema = z.discriminatedUnion('schema', [
  TaskResultHttpRegistryReceiptSchema,
  TaskResultOriginReceiptSchema,
]);
export type TaskResultRegistryReceipt = z.infer<typeof TaskResultRegistryReceiptSchema>;
export const TaskResultPublicationProofSchema = z
  .strictObject({
    schema: z.literal('task-result-publication/v1'),
    buildEventId: z.string().regex(/^release-publication-[0-9a-f]{64}$/),
    publicationEventId: z.string().regex(/^release-publication-[0-9a-f]{64}$/),
    build: TaskResultBuildProofSchema,
    registryReceipt: TaskResultRegistryReceiptSchema,
    verifiedAt: UtcInstantSchema,
    digest: Sha256HexSchema,
  })
  .superRefine((value, context) => {
    for (const field of z.enum([
      'registry',
      'package',
      'version',
      'sourceSha',
      'archiveDigest',
    ]).options) {
      if (value.build[field] !== value.registryReceipt[field])
        context.addIssue({
          code: 'custom',
          path: ['registryReceipt', field],
          message: 'registry receipt must cover the exact frozen package build',
        });
    }
    if (
      Date.parse(value.build.acceptedAt) > Date.parse(value.build.frozenAt) ||
      Date.parse(value.registryReceipt.publishedAt) < Date.parse(value.build.frozenAt) ||
      Date.parse(value.registryReceipt.observedAt) <
        Date.parse(value.registryReceipt.publishedAt) ||
      Date.parse(value.verifiedAt) < Date.parse(value.registryReceipt.observedAt)
    )
      context.addIssue({
        code: 'custom',
        message:
          'accepted, frozen, published, observed and verified timestamps must be causal',
      });
  });
export type TaskResultPublicationProof = z.infer<typeof TaskResultPublicationProofSchema>;
export const TaskResultPublicationPageSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    schema: z.literal('task-result-publications/v1'),
    publications: z.array(
      z.strictObject({
        project: CoordinateSchema,
        registry: CoordinateSchema,
        package: CoordinateSchema,
        version: SemanticVersionSchema,
        sourceSha: GitShaSchema,
        taskResults: z.array(TaskResultPublicationProofSchema).max(64).optional(),
        /** Resolved work items sealed in a terminal verified publication's `releaseIntent`. */
        workItems: z.array(TaskResultTaskIdentitySchema).max(256).optional(),
      }),
    ),
    nextCursor: z.string().nullable(),
    complete: z.boolean(),
    historyComplete: z.boolean(),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    schema: z.literal('task-result-publications/v1'),
    reason: z.enum([
      'history-unavailable',
      'history-expired',
      'history-corrupt',
      'unsupported-schema',
      'incomplete-link',
    ]),
    detail: z.string().max(512),
  }),
]);
export type TaskResultPublicationPage = z.infer<typeof TaskResultPublicationPageSchema>;

/** A task of a release by each of the names it can be asked for: its number, and its file without a stage. */
export function publishedTaskIdentities(item: {
  readonly repositoryId: string;
  readonly workItemId: string;
  readonly file: string | null;
}): TaskResultTaskIdentity[] {
  const { repositoryId, workItemId, file } = item;
  const numbered = WorkItemIdSchema.safeParse(workItemId).success;
  /* A task without a number is published under the name of its file. */
  const name = file ?? (numbered ? null : `${workItemId}.md`);
  const identities = [
    ...(numbered ? [{ kind: 'work-item', id: workItemId }] : []),
    ...(name === null
      ? []
      : [{ kind: 'task-address', address: `${repositoryId}:${name}` }]),
  ];
  return identities.flatMap((identity) => {
    const parsed = TaskResultTaskIdentitySchema.safeParse(identity);
    return parsed.success ? [parsed.data] : [];
  });
}

export function sameTaskIdentity(
  left: TaskResultTaskIdentity,
  right: TaskResultTaskIdentity,
): boolean {
  return (
    left.kind === right.kind &&
    (left.kind === 'work-item' && right.kind === 'work-item'
      ? left.id === right.id
      : left.kind === 'task-address' &&
        right.kind === 'task-address' &&
        left.address === right.address)
  );
}

export function sameTaskResult(
  left: TaskResultIdentity,
  right: TaskResultIdentity,
): boolean {
  return (
    left.implementationId === right.implementationId &&
    sameTaskIdentity(left.task, right.task)
  );
}
/** SemVer precedence, including prereleases; build metadata never changes precedence. */
export function releaseVersionAfter(version: string, baseline: string): boolean {
  const parts = (value: string) =>
    SemanticVersionSchema.parse(value).split('+')[0]?.split('-') ?? [];
  const [leftCore, ...leftPre] = parts(version);
  const [rightCore, ...rightPre] = parts(baseline);
  const left = (leftCore ?? '').split('.').map(BigInt);
  const right = (rightCore ?? '').split('.').map(BigInt);
  for (let index = 0; index < 3; index++) {
    if ((left[index] ?? 0n) !== (right[index] ?? 0n))
      return (left[index] ?? 0n) > (right[index] ?? 0n);
  }
  if (!leftPre.length || !rightPre.length) return !leftPre.length && rightPre.length > 0;
  const a = leftPre.join('-').split('.');
  const b = rightPre.join('-').split('.');
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const x = a[index];
    const y = b[index];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x !== undefined;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return BigInt(x) > BigInt(y);
    if (xn !== yn) return !xn;
    return x > y;
  }
  return false;
}
