import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { NOT_LAUNCHED_GRACE_MS } from '../src/transports/mirror.ts';

/**
 * The watcher is a witness by enumerated contract, and the contract is only
 * as strong as this test: the historical failure mode was an observer growing
 * executor steps one at a time.
 */
describe('release watcher canon', () => {
  const templatePath = path.resolve(
    devkitPackageRoot,
    'release/templates/consumer/release-watch.yml',
  );

  test('contains no way to execute release work', async () => {
    const template = await Bun.file(templatePath).text();
    expect(template).toContain('permissions:\n  contents: none');
    expect(template).not.toContain('actions/checkout');
    expect(template).not.toContain('setup-bun');
    expect(template).not.toContain('setup-node');
    expect(template).not.toContain('bun install');
    expect(template).not.toContain('scripts/release');
    /* Identity-only inputs: intent belongs to the executor, never the witness. */
    expect(template).not.toContain('planIntent');
    expect(template).toContain(['release-watch-$', '{ inputs.invocationId }}'].join('{'));
    expect(template).toContain('cancel-in-progress: false');
  });

  test('streams production log without filtering evidence', async () => {
    const template = await Bun.file(templatePath).text();
    expect(template).toContain('log_file=');
    expect(template).toContain('sed -n');
    expect(template).not.toContain('select(.hidden == false)');
  });

  test('correlates exactly and renders all four terminal outcomes', async () => {
    const template = await Bun.file(templatePath).text();
    expect(template).toContain('dispatchedAt');
    expect(template).toContain('INVOCATION_ID');
    expect(template).toContain('.invocationId == \\$id');
    expect(template).toContain('state/runtime/invocations/$INVOCATION_ID.json');
    /* A missing pointer the release itself explained is not a missing release. */
    expect(template).toContain('.invocationIndexFailure.detail');
    expect(template).not.toContain("'$attempts_dir'/*.json");
    expect(template).not.toContain('for f in');
    expect(template).not.toContain('dispatch_epoch');
    expect(template).not.toContain('$SHA-*.json');
    expect(template).not.toContain('last-release-attempt');
    for (const verdict of [
      'production-succeeded',
      'production-failed',
      'not-launched',
      'observation-failed',
    ]) {
      expect(template).toContain(verdict);
    }
    expect(template).toContain(`NOT_LAUNCHED_GRACE_MS=${NOT_LAUNCHED_GRACE_MS}`);
    expect(template).toContain('Production evidence wins');
  });

  test('reuses SSH transport without changing observer failure semantics', async () => {
    const template = await Bun.file(templatePath).text();
    expect(template).toContain('ControlMaster auto');
    expect(template).toContain('ControlPersist 30s');
    expect(template).toContain('ControlPath ~/.ssh/control-%%C');
    expect(template).toContain('|| echo running');
    expect(template).toContain('verdict="observation-failed"');
  });
});
