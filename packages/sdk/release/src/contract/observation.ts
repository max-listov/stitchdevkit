import { z } from 'zod';
import { BuildModeSchema } from '../build/build-mode.ts';
import { ProjectRunDeclarationSchema } from './project-run.ts';

/** Operator-owned correlation identity. It is evidence only, never release policy. */
export const ReleaseInvocationIdSchema = z.uuid();
export type ReleaseInvocationId = z.infer<typeof ReleaseInvocationIdSchema>;

/**
 * Which of the three a deployment is. Declared here because it is a property of
 * the deployment declaration itself; `deployment/profile.ts` carries the
 * behaviour that hangs off it.
 */
export const DeploymentProfileSchema = z.enum(['production', 'development', 'preview']);
export type DeploymentProfile = z.infer<typeof DeploymentProfileSchema>;

/** The stable consumer-owned identifier already present as `project.id`. */
export const ProjectIdSchema = z.string().regex(/^[a-z0-9-]+$/);
export type ProjectId = z.infer<typeof ProjectIdSchema>;

/** Explicit opt-in prevents historical projects from acquiring a fictional identity. */
export const ReleaseObservationDeclarationSchema = z.discriminatedUnion('enabled', [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({
    enabled: z.literal(true),
    deploymentId: z.string().regex(/^[a-z0-9-]+$/),
    environment: z.string().regex(/^[a-z0-9-]+$/),
  }),
]);
export type ReleaseObservationDeclaration = z.infer<
  typeof ReleaseObservationDeclarationSchema
>;

export const ReleaseObservationIdentitySchema = z.object({
  schemaVersion: z.literal(1),
  projectId: ProjectIdSchema,
  deploymentId: z.string().regex(/^[a-z0-9-]+$/),
  environment: z.string().regex(/^[a-z0-9-]+$/),
});
export type ReleaseObservationIdentity = z.infer<typeof ReleaseObservationIdentitySchema>;

/**
 * Where a publication happened, which is not a place anything was put.
 *
 * The deployment identity is a triplet that presupposes somewhere to deploy to.
 * A publication has no such place: its coordinates are a registry and a package
 * name, and `environment` is not unknown for it — it is undefined. Putting
 * `deploymentId: 'npm'` into the triplet would type-check and read as a
 * deployment to a machine called npm, which is the lie the whole distinction
 * exists to remove. So the kind discriminates the identity itself rather than
 * riding beside it as a flag.
 */
const ReleasePublicationIdentityShape = {
  schemaVersion: z.literal(1),
  kind: z.literal('publication'),
  projectId: ProjectIdSchema,
  /** The registry that accepted it, named as the registry names itself. */
  registry: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.+-]*$/)
    .max(64),
  /** The name it was published under, which is the registry's key, not ours. */
  packageName: z.string().min(1).max(214),
};

export const ReleasePublicationIdentitySchema = z.object(ReleasePublicationIdentityShape);
export const StrictReleasePublicationIdentitySchema = z.strictObject(
  ReleasePublicationIdentityShape,
);
export type ReleasePublicationIdentity = z.infer<typeof ReleasePublicationIdentitySchema>;

/**
 * Either kind of run, for the journal that carries both.
 *
 * Ordered deployment-first and matched by shape rather than by a discriminant,
 * because every record already on disk was written without one: a historical
 * deployment identity still parses as exactly what it always meant, and a
 * publication identity — which carries no `deploymentId` — cannot be mistaken
 * for one.
 */
export const ReleaseRunIdentitySchema = z.union([
  ReleaseObservationIdentitySchema,
  ReleasePublicationIdentitySchema,
]);
export type ReleaseRunIdentity = z.infer<typeof ReleaseRunIdentitySchema>;

/**
 * The name of one deployment, independent of whether anybody is watching it.
 *
 * These two facts were fused: the identity `projectId × deploymentId ×
 * environment` existed only inside an opt-in observation declaration, so a
 * project that did not want a journal had no name — and without a name there is
 * no runtime manifest, no catalog row, and nothing a node can own on its
 * behalf. Naming a deployment and recording its history are different decisions, so
 * they are now declared separately. The historical fused form still parses and
 * still names the deployment.
 */
export const ReleaseDeploymentDeclarationSchema = z
  .strictObject({
    deploymentId: z.string().regex(/^[a-z0-9-]+$/),
    environment: z.string().regex(/^[a-z0-9-]+$/),
    /**
     * Which of the three this deployment is. Absent reads as `production`,
     * because that is what every existing declaration meant, and a profile the
     * node infers from the environment name is a guess where a declaration
     * should be.
     */
    profile: DeploymentProfileSchema.optional(),
    /** Only a preview expires; the node takes its bindings back at the deadline. */
    ttlMs: z.number().int().positive().optional(),
    /**
     * How this deployment gets its bytes, when that differs from the project's
     * own answer. Portability is not a property of source alone: the same
     * repository is built once and transferred to one machine, and built in
     * place on another that holds the data it renders from. Absent reads as
     * the project's declaration, which is the only thing it ever meant.
     */
    buildMode: BuildModeSchema.optional(),
    /**
     * What a development deployment runs instead of the built entry point.
     *
     * Declared by the repository, launched by the node — the same border every
     * other command in this program sits on. It lives here, beside `profile`,
     * because a second place to declare it is a second thing to disagree with:
     * it was previously written into a schema no file in `src/` ever read, so
     * "the node lets you develop here" had a declaration and no behaviour.
     *
     * A development deployment that declares none is refused rather than
     * quietly started from the built entry point: that would be dev and
     * production diverging by omission, which is the exact thing profiles exist
     * to prevent.
     */
    run: ProjectRunDeclarationSchema.optional(),
  })
  .superRefine((value, context) => {
    if (value.run && value.profile !== 'development' && value.profile !== 'preview') {
      context.addIssue({
        code: 'custom',
        path: ['run'],
        message:
          'only development and preview deployments expose interactive run commands: production changes only through release authority',
      });
    }
    if (value.profile === 'development' && !value.run) {
      context.addIssue({
        code: 'custom',
        path: ['run'],
        message:
          'a development deployment declares the stable command ids it may run: starting an undeclared command would move authority to the caller',
      });
    }
    if (value.ttlMs !== undefined && value.profile !== 'preview') {
      context.addIssue({
        code: 'custom',
        path: ['ttlMs'],
        message:
          'only a preview deployment expires: a production or development deployment that vanished on a timer would be an outage with a schedule',
      });
    }
  });
type ReleaseDeploymentDeclaration = z.infer<typeof ReleaseDeploymentDeclarationSchema>;

/**
 * The only normalization point. `project.id` is the canonical projectId;
 * neither a path nor a presentation/transport environment participates.
 */
export function resolveReleaseObservationIdentity(input: {
  id: ProjectId;
  deployment?: ReleaseDeploymentDeclaration | undefined;
  observation?: ReleaseObservationDeclaration;
}): ReleaseObservationIdentity | null {
  const named =
    input.deployment ??
    (input.observation?.enabled
      ? {
          deploymentId: input.observation.deploymentId,
          environment: input.observation.environment,
        }
      : null);
  if (!named) return null;
  return ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId: input.id,
    deploymentId: named.deploymentId,
    environment: named.environment,
  });
}
