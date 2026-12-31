import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { BuildResourcePolicySchema } from '../../build/build-resource-contract.ts';
import { RuntimeResourceBudgetSchema } from '../../contract/runtime-manifest.ts';
import { PortRangeSchema } from '../../deployment/reservation-contract.ts';
import { DevStandHostDefaultsSchema } from '../../dev-stand/host-defaults-contract.ts';
import { DevStandRecoverablePathsSchema } from '../../dev-stand/lifecycle-contract.ts';
import { ReleaseLifecycleTopicSchema } from '../../release/lifecycle-topic.ts';
import { RunBudgetSchema, RunSliceSchema } from '../../run/envelope-contract.ts';
import { ResourceLocksSettingSchema } from '../../run/run-needs.ts';
import { TrafficSwitchNodePolicySchema } from '../../traffic-switch/node-layout.ts';
import { WorkBackupSettingSchema } from '../../work-backup/contract.ts';
import { ReleaseNodeIdSchema } from '../identity.ts';

/*
 * The value of every setting of a node, by the name it has in `settings.json`.
 *
 * Several versions of DevKit read one node: its own and the one in each project. A version refuses a
 * value it does not know and still reads the others, so a new fact becomes a new setting and never a
 * new key inside an object that an older version already reads.
 */

const ReasonSchema = z.string().min(1).max(500).regex(/\S/, 'say why');
const SystemdServiceSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/,
    'must be a valid systemd .service unit name',
  )
  .refine(
    (unit) => !unit.endsWith('@.service'),
    'systemd template unit (@.service) is not a concrete service instance',
  );
/** Services and why each is in the list, in the order they are written. */
const StandListSchema = z
  .record(SystemdServiceSchema, ReasonSchema)
  .refine((stands) => Object.keys(stands).length <= 32, 'at most 32 services');

const CanonicalRootSchema = AbsolutePathSchema.refine(
  (value) =>
    value !== '/' &&
    !value.endsWith('/') &&
    value
      .slice(1)
      .split('/')
      .every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
  { error: 'must be a canonical absolute directory other than "/"' },
);

/** A name the owner of the machine holds, without a star: every name under it is meant with it. */
const SiteZoneSchema = z
  .string()
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
    'must be a domain in lower case, such as apps.example.com',
  );

const AccountNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/);

/**
 * `DeploymentReaderSchema` as one object, so that `user` and `group` are entries a command names:
 * an entry of a union has no name the command could take.
 */
const WebServerAccountSchema = z
  .strictObject({
    user: AccountNameSchema.optional(),
    group: AccountNameSchema.optional(),
  })
  .refine(
    ({ user, group }) => (user === undefined) !== (group === undefined),
    'name the user or the group of the web server, one of the two',
  );

/** What counts as heavy work beside the run queue. */
export const OutsideQueuePolicySchema = z.strictObject({
  /**
   * CPU one cgroup outside the queue uses over the window before it is named; 100 is one core. On a
   * node whose queue has no cgroups (macOS) it is the CPU of one build with everything it started, and
   * it goes down with the share each process gets while there is more work than cores.
   */
  cpuPercent: z.number().int().min(1),
  /** Memory one cgroup or build outside the queue holds before it is named, when set. */
  memoryMb: z.number().int().min(1).optional(),
  windowSeconds: z.number().int().min(1).max(60),
  /**
   * Cgroups the node runs on purpose and counts apart, as path prefixes: its own DEV stands, which
   * run admission pauses for memory, are residents rather than work started beside the queue.
   */
  exemptCgroups: z.array(z.string().min(1)).optional(),
});
export type OutsideQueuePolicy = z.infer<typeof OutsideQueuePolicySchema>;

/** When stands nobody uses are put to sleep, and which ones never are. */
export const DevStandParkingPolicySchema = z.strictObject({
  autoPark: z
    .strictObject({
      enabled: z.boolean().default(false),
      defaultIdleAfterSeconds: z
        .number()
        .int()
        .min(1)
        .max(30 * 86_400)
        .default(3_600),
    })
    .optional(),
  permanentServices: z
    .strictObject({
      projects: z.array(z.string().min(1).max(128)).max(128).default([]),
      units: z.array(z.string().min(1).max(256)).max(128).default([]),
    })
    .optional(),
  /**
   * Checkouts the node parks like stands without roles: every Git checkout with a `package.json` at
   * or up to two directories below one of `roots`, other than a stand's root. After
   * `idleAfterSeconds` without a source change, and with no process working in its tree, auto-parking
   * removes its `recoverablePaths`, so dependencies a migration or a check installed into a project
   * nobody works in do not stay on the disk.
   */
  checkouts: z
    .strictObject({
      roots: z.array(AbsolutePathSchema).min(1).max(16),
      idleAfterSeconds: z
        .number()
        .int()
        .min(60)
        .max(30 * 86_400)
        .default(43_200),
      recoverablePaths: DevStandRecoverablePathsSchema.min(1).default(['node_modules']),
    })
    .optional(),
});
export type DevStandParkingPolicy = z.infer<typeof DevStandParkingPolicySchema>;
export type DevStandCheckoutsPolicy = NonNullable<DevStandParkingPolicy['checkouts']>;

const count = z.number().int().positive();

export const NODE_SETTING_SCHEMAS = {
  places: count.optional(),
  'short-places': z.number().int().min(0).max(8),
  'short-place-cores': z.number().min(0).max(1_024),
  'load-limit': z.number().min(0).max(100),
  'swap-limit': z.number().min(0).max(1_024),
  'run-memory-limit': z.number().min(0).max(4_096),
  'delivery-wait-limit': z.number().int().min(1).max(1_440),
  'run-budget': RunBudgetSchema.optional(),
  'run-slice': RunSliceSchema.optional(),
  'run-oom-score': z.number().int().min(0).max(1000).optional(),
  'run-disk-reserve': z.number().int().nonnegative().optional(),
  'install-cache': AbsolutePathSchema.optional(),
  'release-install-cache-limit': count,
  'queue-folder': AbsolutePathSchema.optional(),
  priorities: z.record(z.string().min(1), z.number().int().min(1).max(100)),
  'resource-locks': ResourceLocksSettingSchema,
  'outside-queue': OutsideQueuePolicySchema.optional(),
  'pause-stands': StandListSchema,
  'keep-stands': StandListSchema,
  'stand-slice': z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9_.-]*\.slice$/,
      'must be a valid systemd .slice unit name',
    )
    .optional(),
  'free-disk': count.optional(),
  'build-directory-quota': count,
  'kept-releases': z.number().int().min(1).max(10).optional(),
  'build-resources': BuildResourcePolicySchema.optional(),
  'stand-defaults': DevStandHostDefaultsSchema.optional(),
  'stand-parking': DevStandParkingPolicySchema.optional(),
  'apps-root': CanonicalRootSchema,
  'env-root': CanonicalRootSchema,
  'app-account': z
    .union([
      z.literal('dynamic'),
      z.strictObject({ user: AccountNameSchema, group: AccountNameSchema }),
    ])
    .optional(),
  'app-budget': RuntimeResourceBudgetSchema.optional(),
  'app-ports': PortRangeSchema.optional(),
  'web-server': WebServerAccountSchema.optional(),
  'site-zones': z.array(SiteZoneSchema).max(64),
  'take-releases-from': z
    .record(ReleaseNodeIdSchema, ReleaseLifecycleTopicSchema)
    .refine((nodes) => Object.keys(nodes).length <= 64, 'at most 64 machines'),
  'work-backup': WorkBackupSettingSchema.optional(),
  'work-backup-leave-out': z
    .record(z.string().min(1).max(200), ReasonSchema)
    .refine((folders) => Object.keys(folders).length <= 200, 'at most 200 folders'),
  'traffic-switch': TrafficSwitchNodePolicySchema.optional(),
} satisfies Record<string, z.ZodType>;

export type NodeSettingSchemas = typeof NODE_SETTING_SCHEMAS;
/** Every setting of a node as a program reads it. */
export type NodeSettings = {
  readonly [N in keyof NodeSettingSchemas]: z.output<NodeSettingSchemas[N]>;
};

/**
 * What the packages kept between disposable installs may take when the node names no limit. Seven lockfiles
 * of different projects were measured at 2.3 GB.
 */
export const DEFAULT_RELEASE_INSTALL_CACHE_LIMIT_GB = 2;

/** The quota of a build directory when neither the project nor the node names one. */
export const DEFAULT_BUILD_DIRECTORY_QUOTA_GB = 20;
