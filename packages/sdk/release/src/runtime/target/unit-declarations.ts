import path from 'node:path';
import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import {
  type RuntimeAttribution,
  RuntimeProductSchema,
} from '../../contract/runtime-attribution.ts';
import { DeploymentRepositoryKeySchema } from '../../contract/runtime-manifest.ts';
import { RuntimeTargetSchema, SYSTEMD_UNIT_NAME } from '../../contract/runtime-owner.ts';
import { createDeclarationStore } from './declaration-store.ts';

/**
 * «This unit on this node is ours», and nothing more.
 *
 * A product installer that puts a timer oneshot or a tunnel on a node had no way to
 * say so. The deployment catalog turns a unit into something the engine manages —
 * a drop-in, a stop on retirement — and demands a process binding; a runtime
 * definition carries a `desired` state a oneshot does not have and is registered by
 * a remote caller, not by the root installer running on the node; the installation
 * inventory speaks of cron and timers and never reaches the `.service` a listing
 * shows. So every such unit was `unknown`, beside hundreds that really are.
 *
 * A declaration here is attribution only: it grants no control, creates no
 * definition, writes nothing into the unit and is read by nothing that stops or
 * starts. It is node data under the state root, one file per repository, so it
 * lives outside the version of the node surface and survives its reinstall.
 */
const DeclaredUnitTargetSchema = RuntimeTargetSchema.refine(
  (target) => target.kind === 'systemd' || target.kind === 'launchd',
  {
    error:
      'only a systemd unit or a launchd job is declared as a target; a PM2 process is a `process`, a container a `container`',
  },
);

/**
 * A PM2 process, by what survives its recreation.
 *
 * A PM2 target is addressed by `pmId`, and a development stand is recreated
 * with `pm2 delete` and `pm2 start` as a matter of course — the id changes and
 * a declaration keyed on it is stale after the first restart. What does not
 * change is the manager, the process name and the directory it runs in, so
 * those are the coordinates. The directory matches at or below the declared
 * one: a process of the same name started from another checkout is somebody
 * else's and stays `unknown`.
 */
const DeclaredProcessSchema = z.strictObject({
  manager: z.literal('pm2'),
  /** The `PM2_HOME` the process lives in, as the node reports it. */
  managerScope: z.string().min(1).max(256).startsWith('/'),
  osUid: z.number().int().nonnegative(),
  name: z.string().min(1).max(256),
  workingDirectory: z.string().min(1).max(4_096).startsWith('/'),
});

/**
 * A container, by what survives its recreation.
 *
 * The target carries a container id, and `docker compose up --force-recreate` or
 * a `docker run` after `docker rm` hands out a new one. What stays is the engine
 * and its scope, and either the name the container was given or the compose
 * project directory it was created from — the same coordinate a PM2 process has
 * in its working directory. Both may be named, and then both must hold. A
 * container of the same name under another engine or scope, or one created from
 * another directory, is somebody else's and stays `unknown`.
 */
const DeclaredContainerSchema = z
  .strictObject({
    engine: z.enum(['docker', 'podman']),
    /** The engine context or connection, as the node reports it; usually `default`. */
    managerScope: z.string().min(1).max(256),
    name: z.string().min(1).max(256).optional(),
    compose: z
      .strictObject({
        /** `com.docker.compose.project.working_dir`: matched at or below this directory. */
        workingDirectory: z.string().min(1).max(4_096).startsWith('/'),
        /** `com.docker.compose.service`; absent covers every service of the project. */
        service: z.string().min(1).max(256).optional(),
      })
      .optional(),
  })
  .refine(
    (container) => container.name !== undefined || container.compose !== undefined,
    {
      error:
        'names a container by its name, its compose project, or both; an engine alone is every container on it',
    },
  );

/**
 * Non-root absolute directory boundary used to scope declared transient units.
 *
 * Rejects `/` (and normalized equivalents such as `//` or `/.`), NUL bytes and
 * `..` segments so a declaration cannot silently cover the whole filesystem.
 */
const DeclaredDirectoryRootSchema = z
  .string()
  .min(2)
  .max(4_096)
  .startsWith('/')
  .refine(
    (value) =>
      !value.includes('\0') &&
      !value.split('/').includes('..') &&
      path.posix.normalize(value) !== '/',
    {
      error:
        'directory boundary must be a clean non-root absolute path without parent segments',
    },
  );

/**
 * A transient systemd unit started at runtime (for example via `systemd-run`),
 * where each invocation receives a unique suffix such as a PID.
 *
 * Matches only when systemd itself reports `Transient=yes`, so a persistent unit
 * sharing the same prefix never matches. Requires at least one boundary (`slice`,
 * `programRoot` or `workingDirectory`) in addition to `unitPrefix`, because a
 * prefix alone can hide unrelated transient runs. `system.slice` is systemd's
 * default slice for system transient units, so operators should pair `slice`
 * with `programRoot` or `workingDirectory` or place the workload in a dedicated
 * slice.
 */
const DeclaredTransientUnitSchema = z
  .strictObject({
    kind: z.literal('systemd'),
    /* A node lists transient units of its system manager only; a user-manager unit would never match. */
    domain: z.literal('system', {
      error:
        'a transient unit is observed in the system manager only; declare domain: "system"',
    }),
    osUid: z.null({
      error: 'a system systemd transient declaration must have osUid: null',
    }),
    unitPrefix: z
      .string()
      .min(3)
      .max(200)
      .regex(new RegExp(`^${SYSTEMD_UNIT_NAME}$`))
      .refine((value) => !/\.(service|socket)$/.test(value), {
        error: 'unitPrefix names a prefix, not a complete .service or .socket unit name',
      }),
    slice: z
      .string()
      .max(256)
      .regex(new RegExp(`^${SYSTEMD_UNIT_NAME}\\.slice$`))
      .optional(),
    programRoot: DeclaredDirectoryRootSchema.optional(),
    workingDirectory: DeclaredDirectoryRootSchema.optional(),
  })
  .superRefine((declared, context) => {
    if (
      declared.slice === undefined &&
      declared.programRoot === undefined &&
      declared.workingDirectory === undefined
    )
      context.addIssue({
        code: 'custom',
        message:
          'a transient unit declaration requires slice, programRoot or workingDirectory in addition to unitPrefix',
      });
  });

export const NodeUnitDeclarationSchema = z.strictObject({
  schema: z.literal('node-unit-declaration/v1'),
  repositoryId: DeploymentRepositoryKeySchema,
  identity: ReleaseObservationIdentitySchema,
  releaseSha: RuntimeProductSchema.shape.releaseSha.optional(),
  units: z
    .array(
      z.union([
        z.strictObject({
          target: DeclaredUnitTargetSchema,
          role: RuntimeProductSchema.shape.role,
        }),
        z.strictObject({
          process: DeclaredProcessSchema,
          role: RuntimeProductSchema.shape.role,
        }),
        z.strictObject({
          container: DeclaredContainerSchema,
          role: RuntimeProductSchema.shape.role,
        }),
        z.strictObject({
          transient: DeclaredTransientUnitSchema,
          role: RuntimeProductSchema.shape.role,
        }),
      ]),
    )
    .min(1)
    .max(64),
});
export type NodeUnitDeclaration = z.infer<typeof NodeUnitDeclarationSchema>;

const store = createDeclarationStore({
  directory: 'unit-declarations',
  schema: NodeUnitDeclarationSchema,
  keyOf: (declaration) => declaration.repositoryId,
});

export function nodeUnitDeclarationFile(stateRoot: string, repositoryId: string): string {
  return store.file(stateRoot, repositoryId);
}

export function writeNodeUnitDeclaration(
  stateRoot: string,
  declaration: NodeUnitDeclaration,
): Promise<string> {
  return store.write(stateRoot, declaration);
}

export function removeNodeUnitDeclaration(
  stateRoot: string,
  repositoryId: string,
): Promise<{ file: string; removed: boolean }> {
  return store.remove(stateRoot, repositoryId);
}

/**
 * Every declaration this node holds, and every file that is not one, named.
 *
 * A damaged file is refused on its own; its units stay `unknown`, which is what
 * they were before anybody declared them.
 */
export function readNodeUnitDeclarations(stateRoot: string) {
  return store.read(stateRoot);
}

function templateOf(unit: string): string | null {
  const match = /^([^@]+)@[^@]+(\.service|\.socket)$/.exec(unit);
  return match ? `${match[1]}@${match[2]}` : null;
}

function atOrInside(root: string, directory: string): boolean {
  if (!path.isAbsolute(root) || !path.isAbsolute(directory)) return false;
  const relative = path.relative(root, directory);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

function containerMatches(
  declared: z.infer<typeof DeclaredContainerSchema>,
  target: Extract<z.infer<typeof RuntimeTargetSchema>, { kind: 'container' }>,
  sighting:
    | {
        identity: string;
        compose?: { workingDirectory: string; service?: string | undefined } | undefined;
      }
    | undefined,
): boolean {
  if (declared.engine !== target.engine || declared.managerScope !== target.managerScope)
    return false;
  if (declared.name !== undefined && sighting?.identity !== declared.name) return false;
  if (declared.compose !== undefined) {
    const compose = sighting?.compose;
    if (compose === undefined) return false;
    if (!atOrInside(declared.compose.workingDirectory, compose.workingDirectory))
      return false;
    if (
      declared.compose.service !== undefined &&
      compose.service !== declared.compose.service
    )
      return false;
  }
  return true;
}

/**
 * Manager-reported metadata for a transient systemd unit (`Transient=yes`).
 *
 * Evidence for attribution only; never published on `ObservedTargetsPage`.
 */
export type ObservedTransientUnit = {
  slice?: string | undefined;
  programs: readonly string[];
};

function transientMatches(
  declared: z.infer<typeof DeclaredTransientUnitSchema>,
  target: Extract<z.infer<typeof RuntimeTargetSchema>, { kind: 'systemd' }>,
  sighting: DeclaredUnitSighting | undefined,
): boolean {
  const transient = sighting?.transient;
  if (transient === undefined) return false;
  if (declared.domain !== target.domain || declared.osUid !== target.osUid) return false;
  if (!target.unit.startsWith(declared.unitPrefix)) return false;
  if (declared.slice !== undefined && transient.slice !== declared.slice) return false;
  const { programRoot, workingDirectory } = declared;
  if (
    programRoot !== undefined &&
    (transient.programs.length === 0 ||
      !transient.programs.every((program) => atOrInside(programRoot, program)))
  )
    return false;
  if (
    workingDirectory !== undefined &&
    (sighting?.workingDirectory === undefined ||
      !atOrInside(workingDirectory, sighting.workingDirectory))
  )
    return false;
  return true;
}

/**
 * Where a unit is, in one of the four shapes a declaration names it by.
 *
 * Shared by every declaration that names units — a product's and an operator's —
 * so «this entry is that target» has one answer whoever is speaking.
 */
export const DeclaredUnitSchema = z.union([
  /**
   * Exact coordinates. A systemd template (`name@.service`) covers every instance
   * of it, which is what an installer that enables `name@<id>.timer` per
   * configured id actually owns.
   */
  z.strictObject({ target: DeclaredUnitTargetSchema }),
  z.strictObject({ process: DeclaredProcessSchema }),
  z.strictObject({ container: DeclaredContainerSchema }),
  z.strictObject({ transient: DeclaredTransientUnitSchema }),
]);
type DeclaredUnit = z.infer<typeof DeclaredUnitSchema>;

/** What the manager reported about a sighting that a declaration can be matched on. */
export type DeclaredUnitSighting = {
  identity: string;
  workingDirectory?: string | undefined;
  compose?: { workingDirectory: string; service?: string | undefined } | undefined;
  transient?: ObservedTransientUnit | undefined;
};

/** Whether a declared unit is this target, and which of the four shapes it is. */
export function declaredUnitMatch(
  unit: DeclaredUnit,
  target: z.infer<typeof RuntimeTargetSchema>,
  sighting?: DeclaredUnitSighting,
): 'container' | 'process' | 'transient' | 'unit' | null {
  if ('container' in unit)
    return target.kind === 'container' &&
      containerMatches(unit.container, target, sighting)
      ? 'container'
      : null;
  if ('transient' in unit)
    return target.kind === 'systemd' && transientMatches(unit.transient, target, sighting)
      ? 'transient'
      : null;
  if ('process' in unit) {
    const declared = unit.process;
    const workingDirectory = sighting?.workingDirectory;
    return target.kind === 'pm2' &&
      target.managerScope === declared.managerScope &&
      target.osUid === declared.osUid &&
      sighting?.identity === declared.name &&
      workingDirectory !== undefined &&
      atOrInside(declared.workingDirectory, workingDirectory)
      ? 'process'
      : null;
  }
  const declared = unit.target;
  const matches =
    declared.kind === 'systemd' && target.kind === 'systemd'
      ? declared.domain === target.domain &&
        declared.osUid === target.osUid &&
        (declared.unit === target.unit || declared.unit === templateOf(target.unit))
      : declared.kind === 'launchd' && target.kind === 'launchd'
        ? declared.domain === target.domain &&
          declared.osUid === target.osUid &&
          declared.label === target.label
        : false;
  return matches ? 'unit' : null;
}

/** The claims these declarations make about one target, in the attribution vocabulary. */
export function unitDeclarationClaims(
  declarations: readonly NodeUnitDeclaration[],
  target: z.infer<typeof RuntimeTargetSchema>,
  sighting?: DeclaredUnitSighting,
): RuntimeAttribution[] {
  const claims: RuntimeAttribution[] = [];
  for (const declaration of declarations) {
    for (const { role, ...unit } of declaration.units) {
      const shape = declaredUnitMatch(unit, target, sighting);
      if (shape === null) continue;
      claims.push(
        declarationClaim(
          declaration,
          role,
          `${shape}:${declaration.repositoryId}/${role}`,
        ),
      );
    }
  }
  return claims;
}

function declarationClaim(
  declaration: NodeUnitDeclaration,
  role: string,
  identity: string,
): RuntimeAttribution {
  return {
    status: 'declared',
    product: {
      repositoryId: declaration.repositoryId,
      identity: declaration.identity,
      role,
      releaseSha: declaration.releaseSha ?? null,
    },
    provenance: [{ source: 'installation-declaration', identity, revision: null }],
  };
}
