import { test } from 'bun:test';
import { existsSync } from 'node:fs';

/**
 * Whether this run must execute the privileged tests instead of skipping them. The gate on a
 * host that has root and systemd sets `DEVKIT_REQUIRE_NATIVE=1`; a test only reads it, here, and
 * never assigns it.
 */
export const NATIVE_REQUIRED = Bun.env.DEVKIT_REQUIRE_NATIVE === '1';

/** Each check returns what this host lacks, or `null` when it has it. */
export const needs = {
  linux: () => (process.platform === 'linux' ? null : 'a linux host'),
  root: () => (process.getuid?.() === 0 ? null : 'root (uid 0)'),
  systemd: () =>
    existsSync('/run/systemd/system') ? null : 'a running systemd (/run/systemd/system)',
  node: () => (Bun.which('node') === null ? 'a Node.js executable on PATH' : null),
  command: (name: string) => (Bun.which(name) === null ? `${name} on PATH` : null),
};

/** What is missing, as one sentence fragment, or `null` when every check passed. */
export function missingFrom(...checks: Array<string | null>): string | null {
  const missing = checks.filter((check): check is string => check !== null);
  return missing.length > 0 ? missing.join(' and ') : null;
}

export type NativeTest = (
  name: string,
  body: Parameters<typeof test>[1],
  timeoutMs?: number,
) => void;

/**
 * `test` when nothing is missing. When something is, the test is skipped on an ordinary host
 * and FAILS under `DEVKIT_REQUIRE_NATIVE=1`, naming what the host lacks: a gate that demanded
 * the privileged path cannot go green by skipping it.
 */
export function testRequiring(missing: string | null): NativeTest {
  if (missing === null) return test;
  if (!NATIVE_REQUIRED) return test.skip;
  return (name) => {
    test(name, () => {
      throw new Error(
        `DEVKIT_REQUIRE_NATIVE=1 requires this test to run, but the host lacks ${missing}`,
      );
    });
  };
}

/**
 * A test of a path that reads the Linux kernel's own files (`/proc`) or takes a lock the way
 * the Linux node does. A macOS host skips it; a Linux host never does, and under
 * `DEVKIT_REQUIRE_NATIVE=1` a host that is not Linux fails it, naming the missing host.
 */
export const linuxTest = testRequiring(needs.linux());
