import { describe, expect, test } from 'bun:test';
import {
  installSection,
  journalPolicyChanged,
  needsEnable,
} from '../src/adapters/systemd-host-unit-files.ts';

/*
 * Every systemd activation re-enabled a unit that was already enabled and
 * restarted its journal namespace even when the policy bytes had not moved:
 * measured on a two-unit application, 0.8 s of `enable` in a 6.9 s activation,
 * and a journald restart on every release of another. `daemon-reload` stays —
 * the unit file changes every release — and `enable` or a journal restart still
 * happen whenever they would change something.
 */

const encode = (text: string) => new TextEncoder().encode(text);

const unit = (execStart: string, install = 'WantedBy=multi-user.target') =>
  encode(
    `[Unit]\nDescription=app\n\n[Service]\nExecStart=${execStart}\n\n[Install]\n${install}\n`,
  );

describe('systemd activation does not repeat what already holds', () => {
  test('an enabled unit whose [Install] did not change is not enabled again', () => {
    expect(
      needsEnable(
        { state: 'enabled', previousContents: unit('/srv/releases/aaa/run') },
        unit('/srv/releases/bbb/run'),
      ),
    ).toBe(false);
  });

  test('a unit not yet enabled, or with a changed [Install], is enabled', () => {
    expect(
      needsEnable({ state: 'disabled', previousContents: unit('/a') }, unit('/b')),
    ).toBe(true);
    expect(
      needsEnable(
        { state: 'enabled', previousContents: unit('/a') },
        unit('/a', 'WantedBy=default.target'),
      ),
    ).toBe(true);
    expect(needsEnable({ state: 'enabled', previousContents: null }, unit('/a'))).toBe(
      true,
    );
    /* exit 0 is not persistence: a runtime or static enablement is enabled for real. */
    for (const state of ['enabled-runtime', 'static', 'indirect', 'alias'])
      expect(needsEnable({ state, previousContents: unit('/a') }, unit('/b'))).toBe(true);
  });

  test('the [Install] section is compared by meaning, not by comments or blank lines', () => {
    expect(
      installSection(encode('[Install]\n# note\n\nWantedBy=x\n\n[X-DevKit]\nA=1\n')),
    ).toBe('WantedBy=x');
    expect(installSection(encode('[Service]\nExecStart=/a\n'))).toBeNull();
  });

  test('the journal is restarted only when its policy bytes change', () => {
    const policy = encode('[Journal]\nSystemMaxUse=64M\n');
    expect(journalPolicyChanged(encode('[Journal]\nSystemMaxUse=64M\n'), policy)).toBe(
      false,
    );
    expect(journalPolicyChanged(encode('[Journal]\nSystemMaxUse=32M\n'), policy)).toBe(
      true,
    );
    expect(journalPolicyChanged(null, policy)).toBe(true);
  });
});
