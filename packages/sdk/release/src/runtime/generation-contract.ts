import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import { CanonicalJsonLimitError } from '../../../src/canonical-serialization.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { joinPosixPaths } from '../contract/paths.ts';
import { ReleaseProcessSchema } from '../contract/release-process.ts';
import { RuntimeOsIdentitySchema } from '../contract/runtime-os-identity.ts';
import { SingleInstancePolicySchema } from '../contract/single-instance.ts';
import {
  WireKitServiceSchema,
  WireServiceSchema,
} from '../contract/wire-service-contract.ts';

const RuntimeGenerationBootShape = {
  executable: AbsolutePathSchema,
  interpreter: AbsolutePathSchema.optional(),
  /** SHA-256 of the node-installed launcher binary bound to this generation. */
  launcherSha256: Sha256HexSchema.optional(),
  /** Exact command spelling from authenticated historical supervisor source. */
  interpreterCommand: z.string().min(1).optional(),
  interpreterArgs: z.array(z.string()).max(256).optional(),
  /** Retained optional launch mode field for reading historical sealed generations. */
  launch: z.literal('command').optional(),
  args: z.array(z.string()).max(256),
  cwd: AbsolutePathSchema,
};

const RuntimeGenerationBootSchema = z.strictObject(RuntimeGenerationBootShape);

const ContentCommonShape = {
  schema: z.literal('runtime-generation/v1'),
  sha: GitShaSchema,
  declarationDigest: Sha256HexSchema,
  releaseRoot: AbsolutePathSchema,
  stateRoot: AbsolutePathSchema,
  databaseNames: z.array(z.string()).max(32),
  managedIdentity: z.boolean(),
};

export const ContentSchema = z.strictObject({
  ...ContentCommonShape,
  process: ReleaseProcessSchema,
  boot: RuntimeGenerationBootSchema,
});

function refineRuntimeGeneration(
  value: {
    digest: string;
    releaseRoot: string;
    process: { cwd: string };
    boot: { cwd: string; launcherSha256?: string; interpreter?: string };
  },
  context: z.RefinementCtx,
): void {
  const { digest, ...content } = value;
  let computedDigest: string;
  try {
    computedDigest = canonicalDigestPure(content);
  } catch (error) {
    if (error instanceof CanonicalJsonLimitError) {
      context.addIssue({
        code: 'custom',
        path: ['digest'],
        message: `Runtime generation content is not canonical JSON: ${error.reason}`,
      });
      return;
    }
    throw error;
  }
  if (computedDigest !== digest)
    context.addIssue({
      code: 'custom',
      path: ['digest'],
      message: 'Runtime generation digest differs',
    });
  if (value.boot.cwd !== joinPosixPaths(value.releaseRoot, value.process.cwd)) {
    context.addIssue({
      code: 'custom',
      path: ['boot', 'cwd'],
      message: 'Generation cwd differs from its declaration',
    });
  }
  if (value.boot.launcherSha256 !== undefined && value.boot.interpreter === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['boot', 'launcherSha256'],
      message: 'Generation launcher digest requires an interpreter path',
    });
  }
}

const SealedHistoricalStopExitPolicySchema = z.strictObject({
  kind: z.literal('signal-exit-code'),
  codes: z
    .array(z.union([z.literal(130), z.literal(143)]))
    .min(1)
    .max(2)
    .refine(
      (codes) => new Set(codes).size === codes.length,
      'signal exit codes must be unique',
    ),
});

const SealedHistoricalRestartPolicySchema = z.strictObject({
  maxMemoryBytes: z.number().int().positive().optional(),
  minUptimeMs: z.number().int().nonnegative().optional(),
  maxRestarts: z.number().int().nonnegative().optional(),
  backoffMs: z.number().int().positive().optional(),
});

const HistoricalSealedReleaseProcessSchema = z.strictObject({
  ...ReleaseProcessSchema.shape,
  stopExitPolicy: SealedHistoricalStopExitPolicySchema.optional(),
  interpreterArgs: z.array(z.string()).max(256).optional(),
  restart: SealedHistoricalRestartPolicySchema.optional(),
});

export const RuntimeGenerationSchema = ContentSchema.extend({
  digest: Sha256HexSchema,
})
  .strict()
  .superRefine(refineRuntimeGeneration);
export type RuntimeGeneration = z.infer<typeof RuntimeGenerationSchema>;

/**
 * Strict read schema for sealed `runtime-generation/v1` records preserved in historical
 * `predecessorBindings` of serving receipts written before retired process fields left
 * production predecessors. Retains only the closed set of retired `0.309.x` process fields so
 * `canonicalDigestPure` verifies the original sealed bytes while refusing unknown keys and
 * tampering; active bindings and new declarations continue to pass `RuntimeGenerationSchema`.
 */
export const HistoricalRuntimeGenerationSchema = z
  .strictObject({
    ...ContentCommonShape,
    process: HistoricalSealedReleaseProcessSchema,
    boot: RuntimeGenerationBootSchema,
    digest: Sha256HexSchema,
  })
  .superRefine(refineRuntimeGeneration);

const ObservationWireServiceRequestSchema = z.union([
  z.object(WireServiceSchema.shape).catchall(z.json()),
  z.object(WireKitServiceSchema.shape).catchall(z.json()),
]);

const ObservationSingleInstanceSchema = z.union([
  z.literal(true),
  z.object(SingleInstancePolicySchema.shape).catchall(z.json()),
]);

const ObservationSealedReleaseProcessSchema = z
  .object({
    ...ReleaseProcessSchema.shape,
    osIdentity: z.object(RuntimeOsIdentitySchema.shape).catchall(z.json()).optional(),
    wireServices: z.array(ObservationWireServiceRequestSchema).min(1).max(16).optional(),
    singleInstance: ObservationSingleInstanceSchema.optional(),
    logs: z.object(ReleaseProcessSchema.shape.logs.shape).catchall(z.json()),
  })
  .catchall(z.json());

/**
 * Forward-compatible read projection for sealed `runtime-generation/v1` records inside
 * release observation feeds: preserves unknown additive JSON fields written by newer releases
 * so `canonicalDigestPure` still verifies the full object cryptographically across re-parses.
 */
export const ObservationRuntimeGenerationSchema: z.ZodType<RuntimeGeneration> = z
  .object({
    ...ContentCommonShape,
    process: ObservationSealedReleaseProcessSchema,
    boot: z.object(RuntimeGenerationBootShape).catchall(z.json()),
    digest: Sha256HexSchema,
  })
  .catchall(z.json())
  .superRefine(refineRuntimeGeneration);

const KNOWN_GENERATION_KEYS = new Set([...Object.keys(ContentSchema.shape), 'digest']);
const KNOWN_BOOT_KEYS = new Set(Object.keys(RuntimeGenerationBootSchema.shape));
const KNOWN_PROCESS_KEYS = new Set(Object.keys(ReleaseProcessSchema.shape));
const KNOWN_HISTORICAL_PROCESS_KEYS = new Set(
  Object.keys(HistoricalSealedReleaseProcessSchema.shape),
);
const KNOWN_LOGS_KEYS = new Set(Object.keys(ReleaseProcessSchema.shape.logs.shape));
const KNOWN_OS_IDENTITY_KEYS = new Set(Object.keys(RuntimeOsIdentitySchema.shape));
const KNOWN_WIRE_SERVICE_KEYS = new Set(Object.keys(WireServiceSchema.shape));
const KNOWN_WIRE_KIT_SERVICE_KEYS = new Set(Object.keys(WireKitServiceSchema.shape));
const KNOWN_SINGLE_INSTANCE_KEYS = new Set(Object.keys(SingleInstancePolicySchema.shape));
const KNOWN_STOP_EXIT_KEYS = new Set(
  Object.keys(SealedHistoricalStopExitPolicySchema.shape),
);
const KNOWN_RESTART_KEYS = new Set(
  Object.keys(SealedHistoricalRestartPolicySchema.shape),
);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function recordUnknownObjectKeys(
  value: unknown,
  knownKeys: ReadonlySet<string>,
  prefix: string,
  found: Set<string>,
): void {
  if (!isPlainRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined && !knownKeys.has(key)) found.add(`${prefix}.${key}`);
  }
}

/** Collect canonical dotted paths of unknown additive keys inside a parsed runtime generation. */
export function collectUnknownRuntimeGenerationKeys(
  generation: unknown,
  prefix: string,
  found: Set<string>,
  options?: { readonly allowHistoricalPredecessorFields?: boolean },
): void {
  if (!isPlainRecord(generation)) return;
  recordUnknownObjectKeys(generation, KNOWN_GENERATION_KEYS, prefix, found);
  recordUnknownObjectKeys(generation.boot, KNOWN_BOOT_KEYS, `${prefix}.boot`, found);
  const proc = generation.process;
  if (!isPlainRecord(proc)) return;
  const processPrefix = `${prefix}.process`;
  const allowHistorical = options?.allowHistoricalPredecessorFields === true;
  recordUnknownObjectKeys(
    proc,
    allowHistorical ? KNOWN_HISTORICAL_PROCESS_KEYS : KNOWN_PROCESS_KEYS,
    processPrefix,
    found,
  );
  recordUnknownObjectKeys(proc.logs, KNOWN_LOGS_KEYS, `${processPrefix}.logs`, found);
  recordUnknownObjectKeys(
    proc.osIdentity,
    KNOWN_OS_IDENTITY_KEYS,
    `${processPrefix}.osIdentity`,
    found,
  );
  if (Array.isArray(proc.wireServices)) {
    for (const service of proc.wireServices) {
      if (!isPlainRecord(service)) continue;
      recordUnknownObjectKeys(
        service,
        'id' in service ? KNOWN_WIRE_SERVICE_KEYS : KNOWN_WIRE_KIT_SERVICE_KEYS,
        `${processPrefix}.wireServices.*`,
        found,
      );
    }
  }
  if (isPlainRecord(proc.singleInstance)) {
    recordUnknownObjectKeys(
      proc.singleInstance,
      KNOWN_SINGLE_INSTANCE_KEYS,
      `${processPrefix}.singleInstance`,
      found,
    );
  }
  if (allowHistorical) {
    recordUnknownObjectKeys(
      proc.stopExitPolicy,
      KNOWN_STOP_EXIT_KEYS,
      `${processPrefix}.stopExitPolicy`,
      found,
    );
    recordUnknownObjectKeys(
      proc.restart,
      KNOWN_RESTART_KEYS,
      `${processPrefix}.restart`,
      found,
    );
  }
}
