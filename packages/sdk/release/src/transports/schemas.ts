import { z } from 'zod';
import { GitShaSchema } from '../../../src/index.ts';
import {
  parseReleaseActorSpec,
  type ReleaseActor,
  ReleaseActorSchema,
} from '../../../src/release-actor.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import { RequestedComponentsSchema } from '../plan/component-selection.ts';
import { SiteAddressSchema } from '../probes/static-site.ts';
import { ReleaseUsageError } from '../runner/release-usage-error.ts';

/*
 * `actions`, `direct` and `local` are operator transports. `dispatched` is the
 * server half of the `actions` transport: the workflow run that Actions
 * dispatched calls the same deploy entry with `--dispatched` after executing
 * the source gates on its own checkout. An operator never selects it by hand
 * and a transport declaration cannot name it as a default.
 */
const DeployModeSchema = z.enum(['actions', 'direct', 'local', 'dispatched']);
export type DeployMode = z.infer<typeof DeployModeSchema>;

export const OperatorDeployModeSchema = z.enum(['actions', 'direct', 'local']);
export type OperatorDeployMode = z.infer<typeof OperatorDeployModeSchema>;

export const DeployRequestSchema = z
  .strictObject({
    mode: DeployModeSchema.default('direct'),
    gateEvidencePath: z.string().min(1).optional(),
    prewarmEvidencePath: z.string().min(1).optional(),
    resultFile: z.string().min(1).optional(),
    progressFile: z.string().min(1).optional(),
    releaseIntentFile: z.string().min(1).optional(),
    predecessorReplacementsFile: z.string().min(1).optional(),
    rollbackSha: GitShaSchema.optional(),
    expectedSourceSha: GitShaSchema.optional(),
    forceFull: z.boolean().default(false),
    components: RequestedComponentsSchema.optional(),
    contentOverwriteScopes: z
      .array(z.string().regex(/^[a-z0-9-]+$/))
      .superRefine((values, context) => {
        const canonical = [...new Set(values)].sort();
        if (canonical.some((value, index) => value !== values[index])) {
          context.addIssue({
            code: 'custom',
            message: 'content overwrite scopes must be canonical',
          });
        }
      })
      .optional(),
    retiredAddresses: z
      .array(SiteAddressSchema)
      .superRefine((values, context) => {
        const canonical = [...new Set(values)].sort();
        if (canonical.some((value, index) => value !== values[index])) {
          context.addIssue({
            code: 'custom',
            message: 'retired addresses must be canonical',
          });
        }
      })
      .optional(),
    dirty: z.boolean().default(false),
    repairHistory: z.boolean().default(false),
    reanchorHistory: z
      .object({
        oldSha: GitShaSchema,
        replacementSha: GitShaSchema,
      })
      .optional(),
    json: z.boolean().default(false),
    invocationId: ReleaseInvocationIdSchema.optional(),
    actor: ReleaseActorSchema.optional(),
  })
  .superRefine((request, context) => {
    if (request.components && request.forceFull)
      context.addIssue({
        code: 'custom',
        path: ['components'],
        message: 'an explicit set cannot combine with --force-full',
      });
    if (
      (request.repairHistory || request.reanchorHistory) &&
      (request.rollbackSha ||
        request.dirty ||
        request.forceFull ||
        request.components ||
        request.contentOverwriteScopes ||
        request.retiredAddresses ||
        request.gateEvidencePath ||
        request.prewarmEvidencePath ||
        request.releaseIntentFile ||
        request.predecessorReplacementsFile ||
        request.mode === 'actions' ||
        request.mode === 'dispatched')
    ) {
      context.addIssue({
        code: 'custom',
        path: [request.reanchorHistory ? 'reanchorHistory' : 'repairHistory'],
        message:
          'a history maintenance operation runs over direct or local transport and combines with nothing else',
      });
    }
    if (request.repairHistory && request.reanchorHistory) {
      context.addIssue({
        code: 'custom',
        path: ['reanchorHistory'],
        message:
          'history repair and equivalent-history re-anchor are separate operations',
      });
    }
    if (
      request.predecessorReplacementsFile &&
      (request.mode === 'actions' || request.mode === 'dispatched' || request.rollbackSha)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['predecessorReplacementsFile'],
        message: 'predecessor replacements require a direct or local forward deploy',
      });
    }
    if (request.gateEvidencePath && request.mode !== 'dispatched') {
      context.addIssue({
        code: 'custom',
        path: ['gateEvidencePath'],
        message: 'gate evidence accompanies only a dispatched deploy',
      });
    }
    if (request.prewarmEvidencePath && request.mode !== 'dispatched') {
      context.addIssue({
        code: 'custom',
        path: ['prewarmEvidencePath'],
        message: 'prewarm evidence accompanies only a dispatched deploy',
      });
    }
    if (
      request.rollbackSha &&
      (request.forceFull || request.components || request.retiredAddresses)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['rollbackSha'],
        message: 'a rollback re-activates a retained release; plan intent does not apply',
      });
    }
    if (request.dirty && request.rollbackSha) {
      context.addIssue({
        code: 'custom',
        path: ['dirty'],
        message:
          'a rollback re-activates a retained release; the working tree is not involved',
      });
    }
    /*
     * The reason belongs to one of the two modes this used to cover.
     *
     * `dispatched` executes inside the workflow run, which has no working tree
     * to snapshot — true, and the refusal stays. `actions` runs on the
     * operator's machine, which has the same tree `direct` snapshots and the
     * same code to snapshot it with, so the sentence was borrowed rather than
     * earned, and it closed the hosted path for exactly the operator who needs
     * it: after an update leaves the tree dirty, `--dirty` existed only on
     * `direct`, so a machine that could not reach production had no escape on
     * either path.
     *
     * The guessed reason — that a synthetic working-tree commit must not reach
     * the shared forge — is contradicted by this repository: publication pushes
     * a snapshot to `refs/devkit/snapshots/<sha>`, a namespace built for it, and
     * `direct --dirty` has been doing so all along. Measured against real
     * GitHub afterwards, from a clone holding none of the objects: the default
     * refspec brings no snapshot ref, and a fetch of the bare SHA is served
     * anyway, because the object is reachable from a ref even though no branch
     * advertises it. The server may refuse an unadvertised object and did not.
     */
    if (request.dirty && request.mode === 'dispatched') {
      context.addIssue({
        code: 'custom',
        path: ['dirty'],
        message:
          'a snapshot deploy runs only over direct, local or actions transport: a workflow run has no working tree to snapshot',
      });
    }
  });
export type DeployRequest = z.infer<typeof DeployRequestSchema>;

const PlanRequestSchema = z
  .strictObject({
    mode: z.enum(['direct', 'local']).default('direct'),
    forceFull: z.boolean().default(false),
    components: RequestedComponentsSchema.optional(),
    contentOverwriteScopes: z.array(z.string().regex(/^[a-z0-9-]+$/)).optional(),
    dirty: z.boolean().default(false),
    out: z.string().min(1).optional(),
  })
  .refine(
    (request) => !(request.components && request.forceFull),
    'an explicit set cannot combine with --force-full',
  );
type PlanRequest = z.infer<typeof PlanRequestSchema>;

/** Arguments of `deploy.ts plan`: the deploy intent flags plus an output file. */
export function parsePlanRequest(argv: string[]): PlanRequest {
  let forceFull = false;
  const components: string[] = [];
  let out: string | undefined;
  let local = false;
  let dirty = false;
  const contentOverwriteScopes: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--force-full') forceFull = true;
    else if (argument === '--local') local = true;
    else if (argument === '--dirty') dirty = true;
    else if (
      argument === '--component' ||
      argument === '--out' ||
      argument === '--content-overwrite'
    ) {
      const value = argv[index + 1];
      if (!value) throw new Error(`${argument} requires a value`);
      if (argument === '--component') components.push(value);
      else if (argument === '--content-overwrite') contentOverwriteScopes.push(value);
      else out = value;
      index += 1;
    } else {
      throw new Error(`Unknown plan option: ${argument}`);
    }
  }
  return PlanRequestSchema.parse({
    mode: local ? 'local' : 'direct',
    forceFull,
    ...(components.length > 0 ? { components: [...new Set(components)].sort() } : {}),
    dirty,
    ...(contentOverwriteScopes.length > 0
      ? { contentOverwriteScopes: [...new Set(contentOverwriteScopes)].sort() }
      : {}),
    ...(out ? { out } : {}),
  });
}

/**
 * The operator's plan intent, serialized for the workflow dispatch. The run
 * substitutes it into its plan and deploy commands after an allowlist check in
 * the workflow itself, so `--force-full` and `--component` shape the run's
 * plan exactly as they would a direct one.
 */
export function deployPlanIntentArgument(
  request: Pick<DeployRequest, 'forceFull' | 'components' | 'contentOverwriteScopes'>,
): string {
  return [
    ...(request.forceFull ? ['--force-full'] : []),
    ...(request.components ?? []).map((component) => `--component ${component}`),
    ...(request.contentOverwriteScopes ?? []).map(
      (scope) => `--content-overwrite ${scope}`,
    ),
  ].join(' ');
}

/**
 * Every option `deploy` accepts, with what it does.
 *
 * The parser recognises options in a chain of `else if`, so the list of what
 * exists was readable only by reading the chain — which is what an operator had
 * to do, branch by branch, because `--help` threw `Unknown deploy option`
 * instead of answering. One declaration is the list and the help text both, and
 * a test holds it to the branches, so the two cannot drift into the shape this
 * whole contract keeps finding: one fact stated twice and free to disagree.
 */
export const DEPLOY_OPTIONS: ReadonlyArray<{
  flag: string;
  takes?: string;
  does: string;
}> = Object.freeze([
  { flag: '--json', does: 'print the result as JSON' },
  {
    flag: '--invocation-id',
    takes: '<uuid>',
    does: 'reuse a caller-chosen invocation id',
  },
  {
    flag: '--actor',
    takes: '<spec>',
    does: 'identify the actor initiating this release (JSON, key=value, human:<name>, or unknown)',
  },
  { flag: '--actions', does: 'run through the hosted actions transport' },
  { flag: '--direct', does: 'run against the host directly' },
  { flag: '--local', does: 'run in this checkout' },
  { flag: '--dispatched', does: 'hand the release to a dispatcher' },
  { flag: '--gate-evidence', takes: '<file>', does: 'read gate evidence from a file' },
  {
    flag: '--prewarm-evidence',
    takes: '<file>',
    does: 'read prewarm evidence from a file',
  },
  { flag: '--result-file', takes: '<file>', does: 'write the result to a file' },
  {
    flag: '--progress-file',
    takes: '<file>',
    does: 'write the release-progress/v1 event stream to this file',
  },
  {
    flag: '--release-intent-file',
    takes: '<file>',
    does: 'read the release intent from a file',
  },
  {
    flag: '--predecessor-replacements-file',
    takes: '<file>',
    does: 'read exact invocation grants for a direct or local predecessor replacement',
  },
  { flag: '--rollback', takes: '<sha>', does: 'roll back to a retained release' },
  { flag: '--force-full', does: 'publish all enabled applications' },
  { flag: '--dirty', does: 'allow a working tree that is not clean' },
  { flag: '--repair-history', does: 'realign history without releasing' },
  {
    flag: '--reanchor-equivalent-history',
    takes: '<old-sha>:<new-sha>',
    does: 'move an anchor to an equivalent commit',
  },
  {
    flag: '--component',
    takes: '<name>',
    does: 'publish this component; repeat the flag for a strict set',
  },
  {
    flag: '--content-overwrite',
    takes: '<scope>',
    does: 'permit overwriting one content scope',
  },
  {
    flag: '--retire-address',
    takes: '<address>',
    does: 'retire one live static-site address for this release only; repeat for multiple',
  },
]);

/** The help text, rendered from the same declaration the parser is held to. */
export function deployUsage(): string {
  const width = Math.max(
    ...DEPLOY_OPTIONS.map(
      (option) => `${option.flag} ${option.takes ?? ''}`.trim().length,
    ),
  );
  return [
    'Usage: deploy [options]',
    '       deploy prepare [--component <id> ... | --force-full] [--local] [--out <file>]   name the final candidate before capture, once devkit-verify --gate . proved its commit',
    '       deploy result --sha <SHA> --attempt <UUID> --invocation-id <UUID> [--direct|--local] [--json]',
    '       deploy cancel --sha <40-hex SHA>',
    '       deploy deployment-install --help   plan or apply a published deployment on a prepared empty node',
    '       deploy verify   prove the serving release and record it as serving',
    '       deploy recover-deployment-reservations --sha <serving SHA> --request <UUID> --expected-revision <revision> --expected-digest <registry SHA256>',
    '       deploy recover-database-maintenance --sha <failed SHA> --attempt <failed attempt UUID> [--serving-sha <restored predecessor SHA>] [--release-retired --release-root <directory rebuilt from the failed commit>] [--acknowledge-operator-recovery --operator-receipt <private relative path> --operator-receipt-sha256 <SHA256>] [--dry-run]',
    '       deploy gc       reclaim what the node holds beyond its retention',
    '',
    ...DEPLOY_OPTIONS.map((option) => {
      const left = `${option.flag} ${option.takes ?? ''}`.trim();
      return `  ${left.padEnd(width)}  ${option.does}`;
    }),
  ].join('\n');
}

export function parseDeployRequest(
  argv: string[],
  defaultMode: OperatorDeployMode = 'direct',
): DeployRequest {
  let mode: DeployMode = defaultMode;
  let transportSelected = false;
  let gateEvidencePath: string | undefined;
  let prewarmEvidencePath: string | undefined;
  let resultFile: string | undefined;
  let progressFile: string | undefined;
  let releaseIntentFile: string | undefined;
  let predecessorReplacementsFile: string | undefined;
  let rollbackSha: string | undefined;
  let forceFull = false;
  const components: string[] = [];
  let dirty = false;
  let repairHistory = false;
  const contentOverwriteScopes: string[] = [];
  const retiredAddresses: string[] = [];
  let reanchorHistory: { oldSha: string; replacementSha: string } | undefined;
  let json = false;
  let invocationId: string | undefined;
  let actor: ReleaseActor | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--json') {
      json = true;
    } else if (argument === '--invocation-id') {
      const value = argv[index + 1];
      if (!value) throw new Error('--invocation-id requires a UUID');
      invocationId = ReleaseInvocationIdSchema.parse(value);
      index += 1;
    } else if (argument === '--actor') {
      const value = argv[index + 1];
      if (!value) throw new Error('--actor requires an actor specification');
      actor = parseReleaseActorSpec(value);
      index += 1;
    } else if (
      argument === '--actions' ||
      argument === '--direct' ||
      argument === '--local' ||
      argument === '--dispatched'
    ) {
      if (transportSelected) throw new Error('Deploy accepts one transport mode');
      mode = DeployModeSchema.parse(argument.slice(2));
      transportSelected = true;
    } else if (argument === '--gate-evidence') {
      const value = argv[index + 1];
      if (!value) throw new Error('--gate-evidence requires a file path');
      gateEvidencePath = value;
      index += 1;
    } else if (argument === '--prewarm-evidence') {
      const value = argv[index + 1];
      if (!value) throw new Error('--prewarm-evidence requires a file path');
      prewarmEvidencePath = value;
      index += 1;
    } else if (argument === '--result-file') {
      const value = argv[index + 1];
      if (!value) throw new Error('--result-file requires a file path');
      resultFile = value;
      index += 1;
    } else if (argument === '--progress-file') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--'))
        throw new Error('--progress-file requires a file path');
      progressFile = value;
      index += 1;
    } else if (argument === '--release-intent-file') {
      const value = argv[index + 1];
      if (!value) throw new Error('--release-intent-file requires a file path');
      releaseIntentFile = value;
      index += 1;
    } else if (argument === '--predecessor-replacements-file') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--'))
        throw new Error('--predecessor-replacements-file requires a file path');
      predecessorReplacementsFile = value;
      index += 1;
    } else if (argument === '--rollback') {
      const value = argv[index + 1];
      if (!value) throw new Error('--rollback requires a 40-hex release SHA');
      rollbackSha = value;
      index += 1;
    } else if (argument === '--force-full') {
      forceFull = true;
    } else if (argument === '--dirty') {
      dirty = true;
    } else if (argument === '--repair-history') {
      repairHistory = true;
    } else if (argument === '--reanchor-equivalent-history') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error(
          '--reanchor-equivalent-history requires <old-sha>:<replacement-sha>',
        );
      }
      const [oldSha, replacementSha, extra] = value.split(':');
      if (!oldSha || !replacementSha || extra !== undefined) {
        throw new Error(
          '--reanchor-equivalent-history requires <old-sha>:<replacement-sha>',
        );
      }
      reanchorHistory = { oldSha, replacementSha };
      index += 1;
    } else if (argument === '--component') {
      const value = argv[index + 1];
      if (!value) throw new Error('--component requires a value');
      components.push(
        z
          .string()
          .regex(/^[a-z0-9-]+$/)
          .parse(value),
      );
      index += 1;
    } else if (argument === '--content-overwrite') {
      const value = argv[index + 1];
      if (!value) throw new Error('--content-overwrite requires a scope');
      contentOverwriteScopes.push(
        z
          .string()
          .regex(/^[a-z0-9-]+$/)
          .parse(value),
      );
      index += 1;
    } else if (argument === '--retire-address') {
      const value = argv[index + 1];
      if (!value) throw new Error('--retire-address requires a site address path');
      retiredAddresses.push(SiteAddressSchema.parse(value));
      index += 1;
    } else if (/^[0-9a-f]{7,40}$/i.test(argument ?? '')) {
      /*
       * `deploy <sha>` reads as "release this commit", and deploy does not: it releases the
       * committed HEAD of this checkout. Saying so is the answer, not an unknown option.
       */
      throw new ReleaseUsageError(
        `deploy releases the committed HEAD of this checkout and takes no SHA (${argument}); check out that commit and run deploy, or return a retained release with deploy --rollback <SHA>`,
        deployUsage(),
      );
    } else {
      throw new ReleaseUsageError(`Unknown deploy option: ${argument}`, deployUsage());
    }
  }
  return DeployRequestSchema.parse({
    mode,
    ...(gateEvidencePath ? { gateEvidencePath } : {}),
    ...(prewarmEvidencePath ? { prewarmEvidencePath } : {}),
    ...(resultFile ? { resultFile } : {}),
    ...(progressFile ? { progressFile } : {}),
    ...(releaseIntentFile ? { releaseIntentFile } : {}),
    ...(predecessorReplacementsFile ? { predecessorReplacementsFile } : {}),
    ...(rollbackSha ? { rollbackSha } : {}),
    forceFull,
    ...(components.length > 0 ? { components: [...new Set(components)].sort() } : {}),
    ...(contentOverwriteScopes.length > 0
      ? { contentOverwriteScopes: [...new Set(contentOverwriteScopes)].sort() }
      : {}),
    ...(retiredAddresses.length > 0
      ? { retiredAddresses: [...new Set(retiredAddresses)].sort() }
      : {}),
    dirty,
    repairHistory,
    ...(reanchorHistory ? { reanchorHistory } : {}),
    json,
    ...(invocationId ? { invocationId } : {}),
    ...(actor ? { actor } : {}),
  });
}
