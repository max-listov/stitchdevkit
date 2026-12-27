import { z } from 'zod';
import {
  DEFAULT_BUILD_DIRECTORY_QUOTA_GB,
  NODE_SETTING_SCHEMAS,
  type NodeSettings,
} from './contract.ts';

/*
 * The files the settings of a node lay in before `settings.json`.
 *
 * Copies of DevKit in the projects of a node read them until each project takes this version, so the
 * node writes them from its settings after every change. This version reads them once, when it moves
 * them (`change.ts`), and to notice what an older copy wrote into one of them afterwards.
 */

/** A value one of the older files gives a setting. */
export interface OlderValue {
  readonly name: keyof NodeSettings & string;
  readonly key?: string;
  readonly value: unknown;
  /** The reason the file gave for it. */
  readonly why?: string;
}

export interface OlderFile {
  readonly name: string;
  /** Read beside the policy of the queue, wherever that lies. */
  readonly ofQueue?: true;
  /** What the file says, or a refusal with the reason the document is not one of these. */
  valuesOf(document: unknown): OlderValue[];
  /** The document an older copy has to read, or `null` when the settings give it nothing to say. */
  documentOf(settings: NodeSettings): object | null;
}

const reasonOf = (reasons: { unit: string; reason: string }[]) =>
  Object.fromEntries(reasons.map(({ unit, reason }) => [unit, reason]));
const standsOf = (stands: Readonly<Record<string, string>>) =>
  Object.entries(stands).map(([unit, reason]) => ({ unit, reason }));

/** The settings a document names; a member it leaves out is a setting nobody gave. */
function named(values: Partial<Record<keyof NodeSettings, unknown>>): OlderValue[] {
  const given: OlderValue[] = [];
  for (const [name, value] of Object.entries(values))
    if (value !== undefined && isSettingName(name)) given.push({ name, value });
  return given;
}

function isSettingName(name: string): name is keyof NodeSettings & string {
  return Object.hasOwn(NODE_SETTING_SCHEMAS, name);
}

const EnvelopeSchema = z.strictObject({
  schema: z.literal('node-run-envelope/v2'),
  policy: z.strictObject({
    budget: z.unknown(),
    concurrentRuns: z.unknown(),
    oomScoreAdjust: z.unknown().optional(),
    diskReserveBytes: z.unknown().optional(),
    installCacheRoot: z.unknown().optional(),
    admissionRoot: z.unknown().optional(),
    placement: z.looseObject({ manager: z.literal('system') }).optional(),
  }),
});
const QueueSchema = z.strictObject({
  schema: z.literal('node-run-queue/v1'),
  concurrentRuns: z.unknown().optional(),
  stateRoot: z.unknown().optional(),
});
const PrioritiesSchema = z.strictObject({
  schema: z.literal('node-run-priorities/v1'),
  projects: z.array(
    z.strictObject({ project: z.string(), priority: z.unknown(), reason: z.string() }),
  ),
});
const StandSchema = z.strictObject({ unit: z.string(), reason: z.string() });
const MemorySchema = z.strictObject({
  schema: z.literal('release-memory/v1'),
  pauseSystemd: z.array(StandSchema),
  keepSystemd: z.array(StandSchema).optional(),
  systemdSlice: z.unknown().optional(),
});
const DiskSchema = z.strictObject({
  schema: z.literal('node-disk-guard/v1'),
  minFreeGb: z.unknown(),
  buildDirectoryQuotaGb: z.unknown().optional(),
});
const RetentionSchema = z.strictObject({
  schema: z.literal('release-retention/v1'),
  maxGenerations: z.unknown(),
});
const NodeProfileSchema = z.strictObject({
  schema: z.literal('node-profile/v1'),
  appsRoot: z.unknown(),
  envRoot: z.unknown(),
  service: z.unknown().optional(),
  defaults: z.unknown().optional(),
  ports: z.unknown().optional(),
  webServer: z.unknown().optional(),
});

/** A file whose document, without its schema name, is the value of one setting. */
function wholeFile(
  file: string,
  tag: string,
  setting: 'outside-queue' | 'stand-defaults' | 'stand-parking' | 'traffic-switch',
): OlderFile {
  const schema = z.looseObject({ schema: z.literal(tag) });
  return {
    name: file,
    valuesOf(document) {
      const { schema: _tag, ...value } = schema.parse(document);
      return [{ name: setting, value }];
    },
    documentOf(settings) {
      const value = settings[setting];
      return value === undefined ? null : { schema: tag, ...value };
    },
  };
}

/** The file that says a node has a queue without an envelope; the queue's other files lie beside it. */
export const OLDER_QUEUE_FILE = 'run-queue-policy.json';

/** The older files, the queue's own first: the policy of the queue says where the others of it lie. */
export const OLDER_FILES: readonly OlderFile[] = [
  {
    name: 'run-envelope.json',
    valuesOf(document) {
      const { policy } = EnvelopeSchema.parse(document);
      const { manager: _manager, ...slice } = policy.placement ?? {};
      return named({
        places: policy.concurrentRuns,
        'run-budget': policy.budget,
        'run-slice': policy.placement === undefined ? undefined : slice,
        'run-oom-score': policy.oomScoreAdjust,
        'run-disk-reserve': policy.diskReserveBytes,
        'install-cache': policy.installCacheRoot,
        'queue-folder': policy.admissionRoot,
      });
    },
    documentOf(settings) {
      if (settings.places === undefined || settings['run-budget'] === undefined)
        return null;
      return {
        schema: 'node-run-envelope/v2',
        policy: {
          budget: settings['run-budget'],
          oomScoreAdjust: settings['run-oom-score'],
          concurrentRuns: settings.places,
          diskReserveBytes: settings['run-disk-reserve'],
          installCacheRoot: settings['install-cache'],
          admissionRoot: settings['queue-folder'],
          placement:
            settings['run-slice'] === undefined
              ? undefined
              : { manager: 'system', ...settings['run-slice'] },
        },
      };
    },
  },
  {
    name: OLDER_QUEUE_FILE,
    ofQueue: true,
    valuesOf(document) {
      const { concurrentRuns = 1, stateRoot } = QueueSchema.parse(document);
      return named({ places: concurrentRuns, 'queue-folder': stateRoot });
    },
    documentOf(settings) {
      if (settings.places === undefined || settings['run-budget'] !== undefined)
        return null;
      return {
        schema: 'node-run-queue/v1',
        concurrentRuns: settings.places,
        stateRoot: settings['queue-folder'],
      };
    },
  },
  {
    name: 'run-priorities.json',
    ofQueue: true,
    valuesOf(document) {
      return PrioritiesSchema.parse(document).projects.map(
        ({ project, priority, reason }) => ({
          name: 'priorities',
          key: project,
          value: priority,
          why: reason,
        }),
      );
    },
    documentOf(settings) {
      const projects = Object.entries(settings.priorities);
      if (projects.length === 0) return null;
      return {
        schema: 'node-run-priorities/v1',
        projects: projects.map(([project, priority]) => ({
          project,
          priority,
          reason: 'the settings of the node say why: devkit settings priorities',
        })),
      };
    },
  },
  {
    ...wholeFile('outside-queue.json', 'node-outside-queue/v1', 'outside-queue'),
    ofQueue: true,
  },
  {
    name: 'release-memory.json',
    valuesOf(document) {
      const memory = MemorySchema.parse(document);
      return named({
        'pause-stands': reasonOf(memory.pauseSystemd),
        'keep-stands':
          memory.keepSystemd === undefined ? undefined : reasonOf(memory.keepSystemd),
        'stand-slice': memory.systemdSlice,
      });
    },
    documentOf(settings) {
      const pauseSystemd = standsOf(settings['pause-stands']);
      const keepSystemd = standsOf(settings['keep-stands']);
      /* An older reader refuses a list with nothing to pause. */
      if (pauseSystemd.length === 0) return null;
      return {
        schema: 'release-memory/v1',
        pauseSystemd,
        ...(keepSystemd.length === 0 ? {} : { keepSystemd }),
        systemdSlice: settings['stand-slice'],
      };
    },
  },
  {
    name: 'disk-guard.json',
    valuesOf(document) {
      const guard = DiskSchema.parse(document);
      return named({
        'free-disk': guard.minFreeGb,
        'build-directory-quota': guard.buildDirectoryQuotaGb,
      });
    },
    documentOf(settings) {
      return settings['free-disk'] === undefined
        ? null
        : {
            schema: 'node-disk-guard/v1',
            minFreeGb: settings['free-disk'],
            ...(settings['build-directory-quota'] === DEFAULT_BUILD_DIRECTORY_QUOTA_GB
              ? {}
              : { buildDirectoryQuotaGb: settings['build-directory-quota'] }),
          };
    },
  },
  {
    name: 'release-retention.json',
    valuesOf(document) {
      return named({ 'kept-releases': RetentionSchema.parse(document).maxGenerations });
    },
    documentOf(settings) {
      return settings['kept-releases'] === undefined
        ? null
        : { schema: 'release-retention/v1', maxGenerations: settings['kept-releases'] };
    },
  },
  {
    name: 'build-resources.json',
    valuesOf: (document) => [{ name: 'build-resources', value: document }],
    documentOf: (settings) => settings['build-resources'] ?? null,
  },
  wholeFile('dev-stand-defaults.json', 'dev-stand-host-defaults/v1', 'stand-defaults'),
  wholeFile('dev-stand-parking.json', 'dev-stand-parking/v1', 'stand-parking'),
  {
    name: 'node-profile.json',
    valuesOf(document) {
      const profile = NodeProfileSchema.parse(document);
      return named({
        'apps-root': profile.appsRoot,
        'env-root': profile.envRoot,
        'app-account': profile.service,
        'app-budget': profile.defaults,
        'app-ports': profile.ports,
        'web-server': profile.webServer,
      });
    },
    documentOf: (settings) => ({
      schema: 'node-profile/v1',
      appsRoot: settings['apps-root'],
      envRoot: settings['env-root'],
      service: settings['app-account'],
      defaults: settings['app-budget'],
      ports: settings['app-ports'],
      webServer: settings['web-server'],
    }),
  },
  wholeFile('traffic-switch.json', 'node-traffic-switch/v1', 'traffic-switch'),
];
