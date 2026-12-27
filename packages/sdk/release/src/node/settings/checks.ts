import type { SettingVerdict } from 'stitchkit/program';
import type { RunEnvelopePolicy } from '../../run/envelope-contract.ts';
import { judgeEnvelopeAgainstLayout, readHostLayout } from '../policy/layout.ts';
import type { ReleaseMemorySystemdProbe } from '../policy/release-memory-contract.ts';
import { NODE_SETTING_SCHEMAS, type NodeSettings } from './contract.ts';

type Verdict = SettingVerdict | Promise<SettingVerdict>;
type AllValues = Readonly<Record<string, unknown>>;
type Stands = NodeSettings['pause-stands'];

/** What the machine is asked about a value its schema accepted, before it is written. */
export interface NodeSettingChecks {
  readonly runs: (value: unknown, settings: AllValues) => Verdict;
  readonly pauseStands: (value: Stands, settings: AllValues) => Verdict;
  readonly keepStands: (value: Stands, settings: AllValues) => Verdict;
}

/** For a program that only reads, and for a move of values the node already works with. */
export const UNCHECKED_NODE_SETTINGS: NodeSettingChecks = {
  runs: () => undefined,
  pauseStands: () => undefined,
  keepStands: () => undefined,
};

/** The envelope the settings make: a budget and a number of places, or `null` without either. */
export function runEnvelopePolicyOf(
  settings: Pick<
    NodeSettings,
    | 'places'
    | 'run-budget'
    | 'run-slice'
    | 'run-oom-score'
    | 'run-disk-reserve'
    | 'install-cache'
    | 'queue-folder'
  >,
): RunEnvelopePolicy | null {
  const { places, 'run-budget': budget, 'run-slice': slice } = settings;
  if (places === undefined || budget === undefined) return null;
  return {
    budget,
    concurrentRuns: places,
    ...(settings['run-oom-score'] === undefined
      ? {}
      : { oomScoreAdjust: settings['run-oom-score'] }),
    ...(settings['run-disk-reserve'] === undefined
      ? {}
      : { diskReserveBytes: settings['run-disk-reserve'] }),
    ...(settings['install-cache'] === undefined
      ? {}
      : { installCacheRoot: settings['install-cache'] }),
    ...(settings['queue-folder'] === undefined
      ? {}
      : { admissionRoot: settings['queue-folder'] }),
    ...(slice === undefined ? {} : { placement: { manager: 'system', ...slice } }),
  };
}

/** The checks of the machine this runs on: its memory layout and its systemd. */
export function machineChecks(input: {
  layoutFile: string;
  systemd: ReleaseMemorySystemdProbe;
  platform: NodeJS.Platform;
  /** The services the lists name now: only a new name is refused, one that went away is reported. */
  listed: () => ReadonlySet<string>;
}): NodeSettingChecks {
  const stands = async (value: Stands, other: unknown): Promise<SettingVerdict> => {
    const units = Object.keys(value);
    if (units.length === 0) return undefined;
    if (input.platform !== 'linux')
      return { refuse: 'services are paused through systemd, and this machine has none' };
    const twice = NODE_SETTING_SCHEMAS['pause-stands'].safeParse(other);
    const both = units.filter((unit) => twice.success && Object.hasOwn(twice.data, unit));
    if (both.length > 0)
      return {
        refuse: `${both.join(', ')} is in both lists; a service is paused or kept`,
      };
    const states = await input.systemd.inspectUnits(units);
    if (states === null)
      return {
        refuse: 'systemd cannot be read, so whether it has these services is unknown',
      };
    const absent = units.filter((unit) => states.get(unit)?.loadState !== 'loaded');
    const known = input.listed();
    const added = absent.filter((unit) => !known.has(unit));
    if (added.length > 0) return { refuse: `systemd has no ${added.join(', ')}` };
    return absent.length === 0
      ? undefined
      : { warn: `systemd no longer has ${absent.join(', ')}` };
  };
  return {
    async runs(_value, settings) {
      const parts = {
        places: NODE_SETTING_SCHEMAS.places.safeParse(settings.places),
        budget: NODE_SETTING_SCHEMAS['run-budget'].safeParse(settings['run-budget']),
        slice: NODE_SETTING_SCHEMAS['run-slice'].safeParse(settings['run-slice']),
      };
      const policy = runEnvelopePolicyOf({
        places: parts.places.data,
        'run-budget': parts.budget.data,
        'run-slice': parts.slice.data,
        'run-oom-score': undefined,
        'run-disk-reserve': undefined,
        'install-cache': undefined,
        'queue-folder': undefined,
      });
      if (policy === null) return undefined;
      if (input.platform !== 'linux')
        return { refuse: 'a budget is held by systemd, and this machine has none' };
      const layout = await readHostLayout(input.layoutFile);
      if (layout.status === 'refused') return { refuse: layout.detail };
      const fit = judgeEnvelopeAgainstLayout(policy, layout);
      return fit.status === 'fits' ? undefined : { refuse: fit.detail };
    },
    pauseStands: (value, settings) => stands(value, settings['keep-stands']),
    keepStands: (value, settings) => stands(value, settings['pause-stands']),
  };
}
