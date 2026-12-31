import { z } from 'zod';
import { PackageScriptNameSchema } from '../package-scripts.ts';
import { Sha256HexSchema } from '../wire-primitives.ts';

export const CONSUMER_RECEIPT_PATH = '.devkit/dependencies.json';

/** Where a consumer states its gate, relative to its root. */
export const CONSUMER_GATE_DECLARATION_PATH = '.devkit/gate.json';

/** Where a consumer writes its local gate attestation by default, relative to its root. */
export const DEFAULT_GATE_ATTESTATION_PATH = '.devkit/gates.json';

/**
 * Which files are allowed not to affect the gate result.
 *
 * Stated as exclusions on purpose: a path nobody classified is gate-impacting,
 * so forgetting to describe a new directory costs a re-run, not a false pass.
 */
const GateImpactSchema = z.object({
  excludedPaths: z.array(z.string().min(1)).default([]),
});

function isSafeRelativeGlob(pattern: string): boolean {
  if (pattern.length === 0 || pattern.startsWith('!') || pattern.startsWith('/'))
    return false;
  if (pattern.includes('\\')) return false;
  return !pattern.split('/').some((segment) => segment === '.' || segment === '..');
}

function isCatchAllGlob(pattern: string): boolean {
  const normalized = pattern.replace(/\/+$/u, '');
  if (
    normalized === '' ||
    normalized === '**' ||
    normalized === '**/*' ||
    normalized === '*'
  )
    return true;
  return normalized.split('/').every((segment) => segment === '**' || segment === '*');
}

const SharedInputPatternSchema = z
  .string()
  .min(1)
  .refine(
    isSafeRelativeGlob,
    'gate input pattern must be a non-negated POSIX relative path without leading "/", "\\", "." or ".." segments',
  );

const GateInputPatternSchema = SharedInputPatternSchema.refine(
  (pattern) => !isCatchAllGlob(pattern),
  'scoped step.inputs must not use catch-all patterns ("**", "**/*", "*"); omit inputs for whole-tree steps',
);

const ConsumerGateStepSchema = z.strictObject({
  name: z.string().min(1).max(200),
  command: z.string().min(1),
  wave: z.int().min(1).max(1000).optional(),
  inputs: z.array(GateInputPatternSchema).min(1).optional(),
});
export type ConsumerGateStep = z.infer<typeof ConsumerGateStepSchema>;

/**
 * The consumer's own statement of its gate, read from its repository.
 *
 * Exactly one declaration belongs to the gate's owner, preventing parallel
 * sources from disagreeing about commands or impact.
 */
export const ConsumerGateDeclarationSchema = z
  .object({
    schemaVersion: z.literal(1),
    commands: z.array(z.string().min(1)).min(1).optional(),
    steps: z.array(ConsumerGateStepSchema).min(1).optional(),
    maxConcurrency: z.int().min(1).max(32).optional(),
    sharedInputs: z.array(SharedInputPatternSchema).min(1).optional(),
    impact: GateImpactSchema.default({ excludedPaths: [] }),
    attestationPath: z.string().min(1).default(DEFAULT_GATE_ATTESTATION_PATH),
    runtimeProbe: z.string().min(1).optional(),
    /** Historical records outside the canonical documentation roles, without excluding them from gates. */
    referencePurposes: z
      .array(
        z.strictObject({
          paths: z.array(z.string().min(1)).min(1),
          purpose: z.literal('historical'),
          reason: z.string().min(1),
          /**
           * The paths hold source kept as it ran (a reproduction of an old incident), not code the
           * project runs: the glob then covers executable files too, and no update rewrites them.
           */
          recordedSource: z.boolean().default(false),
        }),
      )
      .default([]),
  })
  .superRefine((data, context) => {
    if (data.commands === undefined && data.steps === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['commands'],
        message: 'gate declaration must specify commands or steps',
      });
      return;
    }
    if (data.steps === undefined) {
      if (data.maxConcurrency !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['maxConcurrency'],
          message: 'maxConcurrency requires steps',
        });
      }
      if (data.sharedInputs !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['sharedInputs'],
          message: 'sharedInputs requires steps',
        });
      }
      return;
    }
    if (data.commands !== undefined) {
      const derived = data.steps.map((step) => step.command);
      const matches =
        data.commands.length === derived.length &&
        data.commands.every((command, index) => command === derived[index]);
      if (!matches) {
        context.addIssue({
          code: 'custom',
          path: ['commands'],
          message:
            'when both commands and steps are present, commands must match steps.map(step => step.command) identically',
        });
      }
    }
    const seenNames = new Set<string>();
    let hasWave = false;
    let missingWave = false;
    let previousWave = 0;
    for (const [index, step] of data.steps.entries()) {
      if (seenNames.has(step.name)) {
        context.addIssue({
          code: 'custom',
          path: ['steps', index, 'name'],
          message: `duplicate gate step name: ${step.name}`,
        });
      }
      seenNames.add(step.name);
      if (step.wave === undefined) {
        missingWave = true;
      } else {
        hasWave = true;
        if (step.wave < previousWave) {
          context.addIssue({
            code: 'custom',
            path: ['steps', index, 'wave'],
            message: `gate step wave ${step.wave} must not decrease after wave ${previousWave}`,
          });
        }
        previousWave = step.wave;
      }
    }
    if (hasWave && missingWave) {
      context.addIssue({
        code: 'custom',
        path: ['steps'],
        message: 'either every gate step declares wave or none do',
      });
    }
  })
  .transform((data) => ({
    ...data,
    commands: data.commands ?? (data.steps ?? []).map((step) => step.command),
  }));
export type ConsumerGateDeclaration = z.infer<typeof ConsumerGateDeclarationSchema>;

/** The quality step of the default gate, owed when the passport declares rules. */
export const QUALITY_CHECK_COMMAND = 'bun devkit quality check';

/** The form of a gate command a release runs as a step of its own: a `package.json` script. */
const PACKAGE_SCRIPT_GATE = /^bun run (\S+)$/u;

/** A gate command as a release runs it: `bun` with `args`, under the step name `name`. */
interface GateCommandStep {
  /** The `package.json` script, or `quality` for the quality step. */
  readonly name: string;
  readonly args: readonly string[];
}

/**
 * How a release runs a gate command, or a refusal naming the command.
 *
 * The declaration's commands are shell text, run by `bash -c` when DevKit updates; a release runs
 * each of them as its own step on the producer and plans the same steps on the node, so it reads
 * them as the two commands a gate is made of: a `package.json` script (`bun run <script>`) and the
 * default gate's quality step (`bun devkit quality check`). One reading for every place that does:
 * the gates of a site and the check that the site's gates are the repository's.
 */
export function gateCommandStep(command: string): GateCommandStep {
  const text = command.trim();
  if (text === QUALITY_CHECK_COMMAND)
    return { name: 'quality', args: ['devkit', 'quality', 'check'] };
  const script = PACKAGE_SCRIPT_GATE.exec(text)?.[1];
  if (script === undefined || !PackageScriptNameSchema.safeParse(script).success)
    throw new Error(
      `gate-command-unsupported: ${JSON.stringify(command)} is neither \`bun run <script>\` nor \`${QUALITY_CHECK_COMMAND}\`; a release runs each gate of ${CONSUMER_GATE_DECLARATION_PATH} as a package.json script or as the quality step`,
    );
  return { name: script, args: ['run', script] };
}

/** Where the installed archive of the current layout lives, relative to the consumer root. */
export const DEVKIT_ARCHIVE_DIRECTORY = '.devkit/archives';

/** Where a release writes the runner, the bundle and the built bytes it sends: the project's tree. */
export const RELEASE_ARTIFACT_DIRECTORY = '.release-artifacts';

/** Subdirectory under `.release-artifacts` holding per-runner deployment bundles. */
export const RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY = 'deployments';

/**
 * Everything DevKit writes into a consumer's tree that is not source, and so is ignored by Git:
 * an installation writes each line into `.gitignore`, so the first release does not refuse on a
 * directory nobody told the project about.
 */
export const DEVKIT_TREE_IGNORED: readonly string[] = [
  DEVKIT_ARCHIVE_DIRECTORY,
  RELEASE_ARTIFACT_DIRECTORY,
];

/**
 * Schema 6: what is installed and nothing else.
 *
 * The signed record of the release is the one pin: the machine verifies it against the key it
 * approved, and the record names the archive's digest, so no manifest, no suite file and no
 * literal in a test repeats it. The archive is restored from the machine's origin and is not in git.
 * What an update replaced is not remembered here; the previous identity is read from `HEAD`.
 */
export const ConsumerReceiptSchema = z.object({
  schemaVersion: z.literal(6),
  /** The signed origin record exactly as written, so its digest and signature still verify. */
  release: z.record(z.string(), z.unknown()),
  /** The archive the package files point at. */
  archive: z.string().min(1),
  packageFiles: z.array(z.string().min(1)).min(1),
  /**
   * What an application runs of this release (`stitchdevkit/runtime`, `stitchdevkit/release-transition`
   * and the packages they import), as the archive states it. Two releases with the same digest differ
   * only in tooling; null is an archive that does not say, and is read as "may differ".
   */
  runtimeGraphDigest: Sha256HexSchema.nullable().default(null),
});
export type ConsumerReceipt = z.infer<typeof ConsumerReceiptSchema>;

export type ConsumerState =
  'verified' | 'unverified' | 'stale' | 'needs-update' | 'invalid';
