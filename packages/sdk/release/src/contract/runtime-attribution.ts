import { z } from 'zod';
import { GitShaSchema } from '../../../src/index.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { ReleaseObservationIdentitySchema } from './observation.ts';
import { RuntimeCheckReferencesSchema } from './runtime-check-reference.ts';

/** Product identity is declaration data; an OS controller or account is not a product. */
export const RuntimeProductSchema = z.strictObject({
  repositoryId: z.string().min(1).max(256),
  identity: ReleaseObservationIdentitySchema,
  role: z.string().min(1).max(128),
  releaseSha: GitShaSchema.nullable(),
});

/**
 * Why a target belongs to the operating system rather than to a product, as evidence.
 *
 * `dpkg-package`: the package manager records the unit file this unit was loaded
 * from as a file of the named package(s). `dpkg-runtime-unit`: the unit was written
 * under `/run/systemd` at boot — by a generator, not by an installer — and every
 * program it runs is a file of the named package(s); `path` is the unit file.
 * `pm2-startup`: the unit `pm2 startup` wrote to resurrect a PM2 home this node
 * enumerates, recognised by its PID file inside that home. `pm2-module`: a module
 * PM2 itself runs from its home's `modules` directory; `packages` names the module.
 * `macos-system-volume`: the job's plist or program is on the sealed system volume,
 * where nothing but the OS can put one. `macos-application`: the job launchd made
 * for an application a person opened; `packages` is its bundle id, `path` the
 * bundle.
 * A name is never evidence: `ssh.service` written by hand into a system directory
 * is still somebody's product that did not declare itself.
 */
const RuntimePlatformOwnerSchema = z.strictObject({
  evidence: z.enum([
    'dpkg-package',
    'dpkg-runtime-unit',
    'pm2-startup',
    'pm2-module',
    'macos-system-volume',
    'macos-application',
  ]),
  packages: z.array(z.string().min(1).max(256)).max(16),
  path: z.string().startsWith('/').max(1_024),
});
export type RuntimePlatformOwner = z.infer<typeof RuntimePlatformOwnerSchema>;

/**
 * Software somebody else wrote, put on the node by its operator.
 *
 * Neither the platform nor a product of this fleet: a menu-bar agent an
 * installer placed in `/Library/LaunchAgents`, a Postgres from Homebrew, a
 * vendor's container an operator runs. It starts by itself and holds memory with
 * nobody's project behind it, so it is counted as work — and it is not a gap in
 * any project's declarations, which is what `unknown` says.
 *
 * `operator-declaration`: the node's operator declared it (`declaredBy` names
 * who). `macos-signed-bundle`: the job's program lies in an application bundle
 * outside the system volume and the bundle's code signature names its team;
 * `vendor` is the signing authority, `product` the bundle id. `homebrew-formula`:
 * the job's program resolves into a Homebrew keg with its install receipt;
 * `product` is the formula.
 */
const RuntimeThirdPartySchema = z.strictObject({
  evidence: z.enum(['operator-declaration', 'macos-signed-bundle', 'homebrew-formula']),
  vendor: z.string().min(1).max(256),
  product: z.string().min(1).max(256),
  path: z.string().startsWith('/').max(1_024).nullable(),
  teamId: z
    .string()
    .regex(/^[A-Z0-9]{10}$/)
    .nullable(),
  declaredBy: z.string().min(1).max(256).nullable(),
});
export type RuntimeThirdParty = z.infer<typeof RuntimeThirdPartySchema>;

/** Checkout evidence, never a deployment identity or a control grant. */
export const RuntimeRepositorySchema = z.strictObject({
  identity: PassportRepositoryIdentitySchema.strict(),
  root: z.string().startsWith('/').max(4_096),
  /** An explicit product declaration wins; a disagreement remains visible. */
  matchesDeclaration: z.boolean().nullable(),
});
export type RuntimeRepository = z.infer<typeof RuntimeRepositorySchema>;

export const RuntimeAttributionSchema = z
  .strictObject({
    status: z.enum([
      'declared',
      'repository',
      'unknown',
      'conflict',
      'platform',
      'third-party',
    ]),
    product: RuntimeProductSchema.nullable(),
    repository: RuntimeRepositorySchema.optional(),
    /** Missing files yield no evidence; refused or unreadable evidence is reported separately. */
    repositoryFinding: z.string().min(1).max(256).optional(),
    /** Present exactly when `status` is `platform`. */
    platform: RuntimePlatformOwnerSchema.optional(),
    /** Present exactly when `status` is `third-party`. */
    thirdParty: RuntimeThirdPartySchema.optional(),
    checks: RuntimeCheckReferencesSchema.optional(),
    provenance: z
      .array(
        z.strictObject({
          source: z.enum([
            'runtime-definition',
            'deployment-catalog',
            'installation-declaration',
            'repository-passport',
          ]),
          identity: z.string().min(1).max(512),
          revision: z.number().int().nonnegative().nullable(),
        }),
      )
      .max(128),
  })
  .superRefine((value, context) => {
    if (value.status === 'repository' && value.repository === undefined)
      context.addIssue({
        code: 'custom',
        message: 'repository attribution requires passport evidence',
      });
    if ((value.status === 'declared') !== (value.product !== null))
      context.addIssue({
        code: 'custom',
        message: 'only an unambiguous declaration has a product',
      });
    if ((value.status === 'platform') !== (value.platform !== undefined))
      context.addIssue({
        code: 'custom',
        message: 'only a platform attribution carries platform evidence',
      });
    if ((value.status === 'third-party') !== (value.thirdParty !== undefined))
      context.addIssue({
        code: 'custom',
        message: 'only a third-party attribution names its vendor',
      });
  });
export type RuntimeAttribution = z.infer<typeof RuntimeAttributionSchema>;

export const RuntimeProjectSchema = z.strictObject({
  repository: z.string().min(1).max(256).optional(),
  selector: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
    .optional(),
  identity: ReleaseObservationIdentitySchema.optional(),
  checks: RuntimeCheckReferencesSchema.optional(),
  releaseSha: GitShaSchema.optional(),
});
