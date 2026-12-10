import { describe, expect, test } from 'bun:test';
import { parseRangeForm, rangeFloor, rewriteRange } from '../src/deps/range-form.ts';
import type { RegistryPackageMetadata } from '../src/deps/stable-registry.ts';
import {
  assertPlanNeverDowngrades,
  DepsPlanRefusal,
  type PlannedDependencyChange,
} from '../src/deps/upgrade-plan.ts';
import { chooseUpgradeTarget } from '../src/deps/upgrade-target.ts';

/*
 * "Never below the current version" as a property, not as three examples: every current version,
 * every `latest` tag and every set of published versions drawn from one small universe, with and
 * without a deprecated `latest`, and every range form the current version can be written in.
 */

const UNIVERSE: readonly string[] = [
  '1.0.0',
  '1.1.0',
  '1.2.0-rc.1',
  '1.2.0-rc.2',
  '1.2.0',
  '2.0.0-rc.1',
  '2.0.0',
  '2.1.0',
];
const CURRENTS: readonly string[] = ['0.9.0', ...UNIVERSE, '3.0.0'];
const FORMS: readonly ((version: string) => string)[] = [
  (version) => `^${version}`,
  (version) => `~${version}`,
  (version) => version,
  (version) => `=${version}`,
  (version) => version.split('-')[0]?.split('.').slice(0, 2).join('.') ?? version,
  (version) => `${version.split('.')[0]}.x`,
  (version) => version.split('.')[0] ?? version,
];

function* publishedSets(): Generator<string[]> {
  for (let mask = 1; mask < 1 << UNIVERSE.length; mask += 1)
    yield UNIVERSE.filter((_, index) => (mask & (1 << index)) !== 0);
}

function isPrerelease(version: string): boolean {
  return version.includes('-');
}

function coreOf(version: string): string {
  return version.split('-')[0] ?? version;
}

describe('the upgrade target is never below the current version', () => {
  test('every current × latest × published set × deprecated latest', () => {
    let cases = 0;
    let upgrades = 0;
    const failures: string[] = [];
    for (const published of publishedSets()) {
      for (const latest of [undefined, ...published]) {
        for (const deprecatedLatest of latest === undefined ? [false] : [false, true]) {
          const versions = Object.fromEntries(
            published.map((version) => [
              version,
              deprecatedLatest && version === latest ? { deprecated: 'pulled' } : {},
            ]),
          );
          const metadata: RegistryPackageMetadata = {
            'dist-tags': latest === undefined ? {} : { latest },
            versions,
          };
          for (const current of CURRENTS) {
            cases += 1;
            const decision = chooseUpgradeTarget({ current, metadata });
            if (decision.kind !== 'upgrade') continue;
            upgrades += 1;
            const target = decision.version;
            const label = `current ${current}, latest ${latest}${deprecatedLatest ? ' (deprecated)' : ''}, published [${published.join(' ')}] -> ${target}`;
            if (Bun.semver.order(target, current) <= 0)
              failures.push(`not above: ${label}`);
            if (!published.includes(target)) failures.push(`not published: ${label}`);
            if (deprecatedLatest && target === latest)
              failures.push(`deprecated: ${label}`);
            if (
              isPrerelease(target) &&
              !(isPrerelease(current) && coreOf(current) === coreOf(target))
            )
              failures.push(`prerelease: ${label}`);
          }
        }
      }
    }
    expect(failures.slice(0, 10)).toEqual([]);
    expect(cases).toBeGreaterThan(10_000);
    expect(upgrades).toBeGreaterThan(1_000);
  });

  test('every rewrite of every range form admits the target and nothing below the current version', () => {
    const failures: string[] = [];
    let rewrites = 0;
    for (const current of UNIVERSE) {
      for (const target of UNIVERSE) {
        if (Bun.semver.order(target, current) <= 0) continue;
        for (const write of FORMS) {
          const from = write(current);
          const form = parseRangeForm(from);
          if (form === null) continue;
          const to = rewriteRange(form, target);
          if (to === null) continue;
          rewrites += 1;
          const change: PlannedDependencyChange = {
            relativeManifestPath: 'package.json',
            workspaceRelDir: null,
            section: 'dependencies',
            packageName: 'lib',
            from,
            to,
            kind: to === from ? 'refreshed' : 'upgraded',
            current,
            target,
          };
          try {
            assertPlanNeverDowngrades([change]);
          } catch (error) {
            failures.push(
              `${from} at ${current} -> ${to} for ${target}: ${String(error)}`,
            );
          }
          const written = parseRangeForm(to);
          if (written === null || written.operator !== form.operator)
            failures.push(`${from} -> ${to} changed its form`);
          else if (written.parts.length !== form.parts.length)
            failures.push(`${from} -> ${to} changed its precision`);
          else if (to !== from && Bun.semver.order(rangeFloor(written), current) < 0)
            failures.push(
              `${from} at ${current} -> ${to} admits a version below ${current}`,
            );
        }
      }
    }
    expect(failures.slice(0, 10)).toEqual([]);
    expect(rewrites).toBeGreaterThan(100);
  });

  test('the plan refuses, by name, a change that would move below the current version', () => {
    const downgrade: PlannedDependencyChange = {
      relativeManifestPath: 'packages/api/package.json',
      workspaceRelDir: 'packages/api',
      section: 'dependencies',
      packageName: 'next',
      from: '^8.0.0-rc.2',
      to: '^7.5.0',
      kind: 'upgraded',
      current: '8.0.0-rc.2',
      target: '7.5.0',
    };
    expect(() => assertPlanNeverDowngrades([downgrade])).toThrow(DepsPlanRefusal);
    expect(() => assertPlanNeverDowngrades([downgrade])).toThrow(
      'deps-plan-downgrade: packages/api/package.json [dependencies] next would move from 8.0.0-rc.2 to 7.5.0',
    );
    expect(() =>
      assertPlanNeverDowngrades([
        { ...downgrade, to: '^1.0.0', current: '1.4.0', target: '1.5.0' },
      ]),
    ).toThrow('whose floor is below 1.4.0');
  });
});
