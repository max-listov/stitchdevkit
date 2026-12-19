import type { NodeAppCondition } from '../../contract/node-contract-shape.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../../engine/command.ts';
import type { HostAppsSystemdObservation } from '../../host-apps/driver-contract.ts';
import type { NodeThirdPartyDeclaration } from '../../runtime/driver/third-party.ts';
import type { NodeUnitDeclaration } from '../../runtime/target/unit-declarations.ts';
import type { UnitsSectionDataWriter } from './section-contracts-extra.ts';

type HostUnitItemWriter = UnitsSectionDataWriter['items'][number];

interface RawSystemdUnitRow {
  readonly unit: string;
  readonly loadState: string;
  readonly activeState: string;
  readonly subState: string;
  readonly description: string | null;
}

export type ListSystemdUnits = () => Promise<RawSystemdUnitRow[]>;

/** Whether each unit starts at boot: enabled `true`, disabled `false`, anything else `null`. */
export type ReadUnitBootStarts = (
  units: readonly string[],
) => Promise<ReadonlyMap<string, boolean | null>>;

function bootStartOf(state: string | undefined): boolean | null {
  if (state === 'enabled' || state === 'enabled-runtime') return true;
  if (state === 'disabled') return false;
  return null;
}

/**
 * Read `UnitFileState` of every unit, and of the timer of a service that has none of its own
 * (`static`): a scheduled role starts at boot through its timer. One `systemctl show` for all.
 */
export async function readUnitBootStartsDefault(
  units: readonly string[],
  capture: StageCapture = runStageCommand,
): Promise<ReadonlyMap<string, boolean | null>> {
  const starts = new Map<string, boolean | null>();
  if (units.length === 0) return starts;
  const timerOf = (unit: string) => unit.replace(/\.service$/, '.timer');
  const asked = [...new Set(units.flatMap((unit) => [unit, timerOf(unit)]))];
  const result = await capture({
    command: 'systemctl',
    args: ['show', '--property=Id,UnitFileState', '--', ...asked],
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: Math.min(STAGE_QUERY_TIMEOUT_MS, 10_000),
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (result.exitCode !== 0) {
    throw new Error(`systemctl show failed with exit code ${result.exitCode}`);
  }
  const states = new Map<string, string>();
  for (const block of result.stdout.split(/\n\s*\n/)) {
    const fields = new Map(
      block
        .split('\n')
        .map((line) => [
          line.slice(0, line.indexOf('=')),
          line.slice(line.indexOf('=') + 1),
        ]),
    );
    const id = fields.get('Id');
    if (id) states.set(id, fields.get('UnitFileState') ?? '');
  }
  for (const unit of units) {
    const own = states.get(unit);
    starts.set(
      unit,
      own === 'static' ? bootStartOf(states.get(timerOf(unit))) : bootStartOf(own),
    );
  }
  return starts;
}

/**
 * Derive boot-start booleans from `UnitFileState` already collected during this snapshot read,
 * falling back to `systemctl show` only for units absent from `observed` or marked `static`
 * without an already-observed `.timer` unit.
 */
export async function readUnitBootStartsFromObservations(
  units: readonly string[],
  observed: ReadonlyMap<string, HostAppsSystemdObservation>,
  capture: StageCapture = runStageCommand,
): Promise<ReadonlyMap<string, boolean | null>> {
  const starts = new Map<string, boolean | null>();
  if (units.length === 0) return starts;
  const timerOf = (unit: string) => unit.replace(/\.service$/, '.timer');
  const unresolved: string[] = [];
  for (const unit of units) {
    const entry = observed.get(unit);
    if (entry === undefined || entry.unitFileState === undefined) {
      unresolved.push(unit);
      continue;
    }
    if (entry.unitFileState === 'static') {
      const timerEntry = observed.get(timerOf(unit));
      if (timerEntry?.unitFileState !== undefined) {
        starts.set(unit, bootStartOf(timerEntry.unitFileState));
      } else {
        unresolved.push(unit);
      }
      continue;
    }
    starts.set(unit, bootStartOf(entry.unitFileState));
  }
  if (unresolved.length > 0) {
    const fetched = await readUnitBootStartsDefault(unresolved, capture);
    for (const [unit, value] of fetched) starts.set(unit, value);
  }
  return starts;
}

function unitKindOf(unit: string): HostUnitItemWriter['kind'] {
  if (unit.endsWith('.service')) return 'service';
  if (unit.endsWith('.timer')) return 'timer';
  if (unit.endsWith('.scope')) return 'scope';
  if (unit.endsWith('.socket')) return 'socket';
  return 'other';
}

function conditionFromSystemdStates(
  loadState: string,
  activeState: string,
  subState: string,
): NodeAppCondition {
  if (loadState === 'not-found') return 'absent';
  if (activeState === 'active') {
    if (
      subState === 'exited' ||
      subState === 'running' ||
      subState === 'listening' ||
      subState === 'waiting'
    ) {
      return 'serving';
    }
    return 'serving';
  }
  if (
    activeState === 'activating' ||
    activeState === 'deactivating' ||
    activeState === 'reloading'
  ) {
    return 'transitional';
  }
  if (activeState === 'failed' || activeState === 'inactive') {
    return 'not-serving';
  }
  return 'unknown';
}

function parseSystemdListUnitsOutput(stdout: string): RawSystemdUnitRow[] {
  const rows: RawSystemdUnitRow[] = [];
  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const match = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(trimmed);
    if (!match) continue;
    const unit = match[1];
    const loadState = match[2];
    const activeState = match[3];
    const subState = match[4];
    const description = match[5]?.trim() ?? '';
    if (!unit || !loadState || !activeState || !subState) continue;
    rows.push({
      unit,
      loadState,
      activeState,
      subState,
      description: description.length > 0 ? description.slice(0, 512) : null,
    });
  }
  return rows;
}

export async function listSystemdUnitsDefault(
  capture: StageCapture = runStageCommand,
): Promise<RawSystemdUnitRow[]> {
  const result = await capture({
    command: 'systemctl',
    args: [
      'list-units',
      '--type=service,timer,scope,socket',
      '--all',
      '--no-legend',
      '--no-pager',
      '--plain',
    ],
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: Math.min(STAGE_QUERY_TIMEOUT_MS, 10_000),
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (result.exitCode !== 0) {
    throw new Error(`systemctl list-units failed with exit code ${result.exitCode}`);
  }
  return parseSystemdListUnitsOutput(result.stdout);
}

function matchThirdPartyUnit(
  unitName: string,
  declarations: readonly NodeThirdPartyDeclaration[],
): string | null {
  for (const declaration of declarations) {
    for (const software of declaration.software) {
      for (const declared of software.units) {
        if (
          'unit' in declared &&
          typeof declared.unit === 'string' &&
          declared.unit === unitName
        ) {
          return `${software.vendor}/${software.product}`;
        }
        if (
          'prefix' in declared &&
          typeof declared.prefix === 'string' &&
          unitName.startsWith(declared.prefix)
        ) {
          return `${software.vendor}/${software.product}`;
        }
      }
    }
  }
  return null;
}

function matchProductDeclaredUnit(
  unitName: string,
  declarations: readonly NodeUnitDeclaration[],
): string | null {
  for (const declaration of declarations) {
    for (const declared of declaration.units) {
      if (
        'unit' in declared &&
        typeof declared.unit === 'string' &&
        declared.unit === unitName
      ) {
        return declaration.repositoryId;
      }
      if (
        'prefix' in declared &&
        typeof declared.prefix === 'string' &&
        unitName.startsWith(declared.prefix)
      ) {
        return declaration.repositoryId;
      }
    }
  }
  return null;
}

export function attributeHostUnits(input: {
  rawUnits: readonly RawSystemdUnitRow[];
  releaseUnits: ReadonlyMap<string, string>;
  devStandUnits: ReadonlyMap<string, string>;
  runScopeUnits: ReadonlyMap<string, string>;
  thirdPartyDeclarations: readonly NodeThirdPartyDeclaration[];
  unitDeclarations: readonly NodeUnitDeclaration[];
}): HostUnitItemWriter[] {
  return input.rawUnits
    .map((row): HostUnitItemWriter => {
      const releaseOwner = input.releaseUnits.get(row.unit);
      if (releaseOwner !== undefined) {
        return {
          unit: row.unit,
          kind: unitKindOf(row.unit),
          loadState: row.loadState,
          activeState: row.activeState,
          subState: row.subState,
          condition: conditionFromSystemdStates(
            row.loadState,
            row.activeState,
            row.subState,
          ),
          attribution: 'devkit-release',
          owner: releaseOwner,
          description: row.description,
        };
      }
      const devOwner = input.devStandUnits.get(row.unit);
      if (devOwner !== undefined) {
        return {
          unit: row.unit,
          kind: unitKindOf(row.unit),
          loadState: row.loadState,
          activeState: row.activeState,
          subState: row.subState,
          condition: conditionFromSystemdStates(
            row.loadState,
            row.activeState,
            row.subState,
          ),
          attribution: 'devkit-dev',
          owner: devOwner,
          description: row.description,
        };
      }
      const runOwner = input.runScopeUnits.get(row.unit);
      if (
        runOwner !== undefined ||
        (row.unit.endsWith('.scope') && row.unit.startsWith('stitchdevkit-run-'))
      ) {
        return {
          unit: row.unit,
          kind: unitKindOf(row.unit),
          loadState: row.loadState,
          activeState: row.activeState,
          subState: row.subState,
          condition: conditionFromSystemdStates(
            row.loadState,
            row.activeState,
            row.subState,
          ),
          attribution: 'devkit-run',
          owner: runOwner ?? 'stitchdevkit-run',
          description: row.description,
        };
      }
      const thirdPartyOwner = matchThirdPartyUnit(row.unit, input.thirdPartyDeclarations);
      if (thirdPartyOwner !== null) {
        return {
          unit: row.unit,
          kind: unitKindOf(row.unit),
          loadState: row.loadState,
          activeState: row.activeState,
          subState: row.subState,
          condition: conditionFromSystemdStates(
            row.loadState,
            row.activeState,
            row.subState,
          ),
          attribution: 'third-party-declared',
          owner: thirdPartyOwner,
          description: row.description,
        };
      }
      const declaredProduct = matchProductDeclaredUnit(row.unit, input.unitDeclarations);
      if (declaredProduct !== null) {
        return {
          unit: row.unit,
          kind: unitKindOf(row.unit),
          loadState: row.loadState,
          activeState: row.activeState,
          subState: row.subState,
          condition: conditionFromSystemdStates(
            row.loadState,
            row.activeState,
            row.subState,
          ),
          attribution: 'third-party-declared',
          owner: declaredProduct,
          description: row.description,
        };
      }
      return {
        unit: row.unit,
        kind: unitKindOf(row.unit),
        loadState: row.loadState,
        activeState: row.activeState,
        subState: row.subState,
        condition: conditionFromSystemdStates(
          row.loadState,
          row.activeState,
          row.subState,
        ),
        attribution: 'undeclared',
        owner: null,
        description: row.description,
      };
    })
    .sort((left, right) => left.unit.localeCompare(right.unit));
}
