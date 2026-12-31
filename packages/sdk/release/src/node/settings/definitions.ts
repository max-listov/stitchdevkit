import {
  defineSettings,
  type ProgramFolders,
  type ProgramSettings,
} from 'stitchkit/program';
import { DEFAULT_ISSUED_DEPLOYMENT_BASE } from '../../deployment/root-registry-file.ts';
import { DELIVERY_WAIT_LIMIT_MINUTES } from '../../run/delivery-turn-limit.ts';
import { type NodeSettingChecks, UNCHECKED_NODE_SETTINGS } from './checks.ts';
import {
  DEFAULT_BUILD_DIRECTORY_QUOTA_GB,
  DEFAULT_RELEASE_INSTALL_CACHE_LIMIT_GB,
  NODE_SETTING_SCHEMAS,
  type NodeSettingSchemas,
  type NodeSettings,
} from './contract.ts';

/**
 * Where a node keeps environment files when it has said nothing: `<env-root>/<id>/<env>.env`.
 * A running deployment keeps the file its link already names (`resolveReleaseNodeFacts`), so this
 * places only deployments the node has not run yet.
 */
const DEFAULT_ENVIRONMENT_ROOT = '/etc';

/** What the node does once its settings are written, before the change counts as made. */
type AfterChange = (
  values: NodeSettings,
) => string | undefined | Promise<string | undefined>;

/**
 * The settings of a node, each one described once: what it changes in plain words, its value while
 * nobody set one, and what the machine is asked before a new value is written.
 */
export function defineNodeSettings(input: {
  folders: ProgramFolders;
  checks?: NodeSettingChecks;
  confirm?: AfterChange;
}): ProgramSettings<NodeSettingSchemas> {
  const { folders, checks = UNCHECKED_NODE_SETTINGS, confirm } = input;
  return defineSettings<NodeSettingSchemas>({
    folders,
    ...(confirm ? { confirm } : {}),
    settings: {
      places: {
        schema: NODE_SETTING_SCHEMAS.places,
        changes: 'How many heavy runs work at once. Without a number runs are not queued',
        check: checks.runs,
      },
      'short-places': {
        schema: NODE_SETTING_SCHEMAS['short-places'],
        default: 1,
        changes:
          'How many runs known to take up to 3 minutes may work beside the full places, and go before long ones in the queue. 0: they wait in turn',
      },
      'short-place-cores': {
        schema: NODE_SETTING_SCHEMAS['short-place-cores'],
        default: 1.5,
        changes:
          'From how many processors on average a short run takes no place beside the full ones; it still goes before the long runs. 0: every short run may take it',
      },
      'load-limit': {
        schema: NODE_SETTING_SCHEMAS['load-limit'],
        default: 4,
        changes:
          'From what load average for each processor a new run waits while another one works. 0: the load is not asked',
      },
      'swap-limit': {
        schema: NODE_SETTING_SCHEMAS['swap-limit'],
        default: 0,
        changes:
          'From how many gigabytes of used swap a new run waits while another one works and the machine still writes to swap. 0: the swap is not asked',
      },
      'run-memory-limit': {
        schema: NODE_SETTING_SCHEMAS['run-memory-limit'],
        default: 0,
        changes:
          'How many gigabytes the processes of one run may hold before it is stopped, or what its --memory-mb names when that is more. macOS only: elsewhere run-budget holds it. 0: no run is stopped',
      },
      'delivery-wait-limit': {
        schema: NODE_SETTING_SCHEMAS['delivery-wait-limit'],
        default: DELIVERY_WAIT_LIMIT_MINUTES,
        changes:
          'After how many minutes in the queue a run takes the next place before a delivery that goes first (devkit delivery start --first)',
      },
      'run-budget': {
        schema: NODE_SETTING_SCHEMAS['run-budget'],
        changes:
          'The memory, processor share and scratch space of one run, held by the system. Linux only',
        check: checks.runs,
      },
      'run-slice': {
        schema: NODE_SETTING_SCHEMAS['run-slice'],
        changes: 'The systemd slice runs are placed in, and the part of it they may hold',
        check: checks.runs,
      },
      'run-oom-score': {
        schema: NODE_SETTING_SCHEMAS['run-oom-score'],
        changes:
          'How early the kernel ends a run when the machine is out of memory, 0 to 1000',
      },
      'run-disk-reserve': {
        schema: NODE_SETTING_SCHEMAS['run-disk-reserve'],
        changes: 'Bytes that stay free after every run has taken its scratch space',
      },
      'install-cache': {
        schema: NODE_SETTING_SCHEMAS['install-cache'],
        changes: 'The package cache of Bun that runs share',
      },
      'release-install-cache-limit': {
        schema: NODE_SETTING_SCHEMAS['release-install-cache-limit'],
        default: DEFAULT_RELEASE_INSTALL_CACHE_LIMIT_GB,
        changes:
          'Gigabytes of the disk the packages kept between local checks and release builds may take. Past it they are removed, and the next install downloads them again',
      },
      'queue-folder': {
        schema: NODE_SETTING_SCHEMAS['queue-folder'],
        changes:
          'The folder the queue is kept in. A run that waits in the previous folder is not moved',
      },
      priorities: {
        schema: NODE_SETTING_SCHEMAS.priorities,
        default: {},
        changes:
          'Which projects go first in the queue: 1 to 100, a higher number first, 0 for the others',
      },
      'resource-locks': {
        schema: NODE_SETTING_SCHEMAS['resource-locks'],
        default: {},
        changes:
          'External flock lock files probed before admitting runs that declare --needs <resource>',
      },
      'outside-queue': {
        schema: NODE_SETTING_SCHEMAS['outside-queue'],
        changes:
          'From what load work beside the queue is named, and what is left out of it',
      },
      'pause-stands': {
        schema: NODE_SETTING_SCHEMAS['pause-stands'],
        default: {},
        changes:
          'Services a run may stop while memory is short, and why. They are started again after it',
        check: checks.pauseStands,
      },
      'keep-stands': {
        schema: NODE_SETTING_SCHEMAS['keep-stands'],
        default: {},
        changes: 'Services no run stops, and why',
        check: checks.keepStands,
      },
      'stand-slice': {
        schema: NODE_SETTING_SCHEMAS['stand-slice'],
        changes:
          'The systemd slice of the stands. A service in it that neither list names is reported',
      },
      'free-disk': {
        schema: NODE_SETTING_SCHEMAS['free-disk'],
        changes: 'Gigabytes that have to be free before a heavy run starts',
      },
      'build-directory-quota': {
        schema: NODE_SETTING_SCHEMAS['build-directory-quota'],
        default: DEFAULT_BUILD_DIRECTORY_QUOTA_GB,
        changes: 'Gigabytes a build directory may hold when its project names no limit',
      },
      'kept-releases': {
        schema: NODE_SETTING_SCHEMAS['kept-releases'],
        changes:
          'The most releases of one project the node keeps, whatever the project asks',
      },
      'build-resources': {
        schema: NODE_SETTING_SCHEMAS['build-resources'],
        changes: 'What the build of a release may take from the machine',
      },
      'stand-defaults': {
        schema: NODE_SETTING_SCHEMAS['stand-defaults'],
        changes: 'The account and Bun of a stand that names none',
      },
      'stand-parking': {
        schema: NODE_SETTING_SCHEMAS['stand-parking'],
        changes: 'When a stand nobody uses is put to sleep, and which ones never are',
      },
      'apps-root': {
        schema: NODE_SETTING_SCHEMAS['apps-root'],
        default: DEFAULT_ISSUED_DEPLOYMENT_BASE,
        changes:
          'The folder new applications are put in. The ones that run stay where they are',
      },
      'env-root': {
        schema: NODE_SETTING_SCHEMAS['env-root'],
        default: DEFAULT_ENVIRONMENT_ROOT,
        changes: 'The folder of the environment files of new applications',
      },
      'app-account': {
        schema: NODE_SETTING_SCHEMAS['app-account'],
        changes:
          'The account a new application runs as, or "dynamic" for one the system makes for it',
      },
      'app-budget': {
        schema: NODE_SETTING_SCHEMAS['app-budget'],
        changes: 'The memory and processor share of an application that names none',
      },
      'app-ports': {
        schema: NODE_SETTING_SCHEMAS['app-ports'],
        changes: 'The ports the node gives to applications',
      },
      'web-server': {
        schema: NODE_SETTING_SCHEMAS['web-server'],
        changes: 'The account of the web server that reads the files of a static site',
      },
      'site-zones': {
        schema: NODE_SETTING_SCHEMAS['site-zones'],
        default: [],
        changes:
          'The domains a project may take a free name in by itself: `devkit setup` gives it that name with a certificate. Opening one agrees to the terms of the certificate authority for its names',
      },
      'take-releases-from': {
        schema: NODE_SETTING_SCHEMAS['take-releases-from'],
        default: {},
        changes:
          'The machines whose releases this one keeps copies of, by their StitchWire name, each with the topic it announces releases on. The copies stay when the machine is gone',
      },
      'work-backup': {
        schema: NODE_SETTING_SCHEMAS['work-backup'],
        changes:
          'Where `devkit backup` keeps the encrypted copy of the unpublished work of this machine, the age key that opens it, and how much it may hold',
      },
      'work-backup-leave-out': {
        schema: NODE_SETTING_SCHEMAS['work-backup-leave-out'],
        default: {},
        changes:
          'The folders of projects `devkit backup` does not copy, by their path in the folder of the projects, and why',
      },
      'traffic-switch': {
        schema: NODE_SETTING_SCHEMAS['traffic-switch'],
        changes:
          'The address of the traffic switch. The next `devkit update` starts it, or removes it',
      },
    },
  });
}
