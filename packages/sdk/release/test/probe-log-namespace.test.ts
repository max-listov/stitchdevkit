import { expect, test } from 'bun:test';
import { probeLogNamespace } from '../../../../test/fixtures/probe-units.ts';
import { managedLogNamespace } from '../src/supervisor/systemd-boot-binding.ts';

/*
 * The sweeper of probe units removes the journal namespace a managed probe unit left, and names
 * it without the package source, which the installed lane does not carry. It must name the one the
 * product gives the unit, or a killed run's journald instance outlives every sweep.
 */
test('the sweeper names the journal namespace the managed preset gives a unit', () => {
  for (const unit of ['devkit-probe-1a2b3c4d-api.service', 'devkit-probe-x-web.service'])
    expect(probeLogNamespace(unit)).toBe(managedLogNamespace(unit));
});
