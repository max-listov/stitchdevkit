import { z } from 'zod';
import { PackageScriptNameSchema } from '../package-scripts.ts';
import { Sha256HexSchema } from '../wire-primitives.ts';

export const CONSUMER_RECEIPT_PATH = '.devkit/dependencies.json';

/** Where a consumer states its gate, relative to its root. */
export const CONSUMER_GATE_DECLARATION_PATH = '.devkit/gate.json';

/**
 * Which files are allowed not to affect the gate result.
 *
 * Stated as exclusions on purpose: a path nobody classified is gate-impacting,
 * so forgetting to describe a new directory costs a re-run, not a false pass.
 */
export const GateImpactSchema = z.object({
  excludedPaths: z.array(z.string().min(1)).default([]),
});

/**
 * The consumer's own statement of its gate, read from its repository.
 *
 * Exactly one declaration belongs to the gate's owner, preventing parallel
 * sources from disagreeing about commands or impact.
 */
export const ConsumerGateDeclarationSchema = z.object({
  schemaVersion: z.literal(1),
  commands: z.array(z.string().min(1)).min(1),
  impact: GateImpactSchema.default({ excludedPaths: [] }),
  attestationPath: z.string().min(1).default('.devkit/gates.json'),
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
});
export type ConsumerGateDeclaration = z.infer<typeof ConsumerGateDeclarationSchema>;

/** The one form of a gate command a release can run as a step of its own: a `package.json` script. */
const PACKAGE_SCRIPT_GATE = /^bun run (\S+)$/u;

/**
 * The `package.json` script a gate command runs, or a refusal naming the command.
 *
 * The declaration's commands are shell text, run by `bash -c` when DevKit updates; a release runs
 * each of them as its own step on the producer and plans the same steps on the node, so it reads
 * them as scripts. One reading for every place that does: the gates of a site, the check that the
 * site's gates are the declaration's, and the command that writes the declaration
 * (`devkit gate-declaration`).
 */
export function gateCommandScript(command: string): string {
  const script = PACKAGE_SCRIPT_GATE.exec(command.trim())?.[1];
  if (script === undefined || !PackageScriptNameSchema.safeParse(script).success)
    throw new Error(
      `gate-command-unsupported: ${JSON.stringify(command)} is not of the form \`bun run <script>\`; a release runs each gate of ${CONSUMER_GATE_DECLARATION_PATH} as a package.json script`,
    );
  return script;
}

/** Where the installed archive of the current layout lives, relative to the consumer root. */
export const DEVKIT_ARCHIVE_DIRECTORY = '.devkit/archives';

/** Where a release writes the runner, the bundle and the built bytes it sends: the project's tree. */
export const RELEASE_ARTIFACT_DIRECTORY = '.release-artifacts';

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
  | 'verified'
  | 'unverified'
  | 'stale'
  | 'needs-update'
  | 'invalid';
