import { describe, expect, test } from 'bun:test';
import { ManagedApplicationRuntimeDeclarationSchema } from '../src/contract/managed-application-runtime.ts';
import { createManagedApplicationRuntimeComponentPreset } from '../src/managed-application/managed-application-runtime-preset.ts';

/*
 * A node admits a build only while it can still keep its serving reserve, and the
 * floor it measures against is the command's own class plus that reserve. Every
 * managed application used to inherit the node's default class — sized for the
 * heaviest build the node allows — because the preset that writes its gates and
 * builds had no way to carry a narrower number. Measured on a busy production
 * node: a bundle of 1.11 MB was refused twice for 5700 MiB that were not free,
 * while the command that would have run peaks at 70 MiB.
 */

function declaration(resourceLimits?: unknown) {
  return ManagedApplicationRuntimeDeclarationSchema.parse({
    schema: 'managed-application-runtime-declaration/v1',
    applicationId: 'fixture-app',
    componentId: 'fixture-app',
    processName: 'fixture-app',
    packageRoot: '.',
    entrypoint: 'dist/index.js',
    artifactPaths: ['dist'],
    inputs: ['src/**'],
    runtime: { mode: 'systemd', targetId: 'fixture-app' },
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    readinessProbeId: 'fixture-app-readiness',
    shutdown: { gracePeriodMs: 30_000, forceTimeoutMs: 5_000 },
    ...(resourceLimits === undefined ? {} : { resourceLimits }),
  });
}

describe('a managed application asks for what it needs', () => {
  test('declared limits reach every gate and the build', () => {
    const preset = createManagedApplicationRuntimeComponentPreset(
      declaration({ gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } }),
    );
    for (const id of ['fixture-app-check', 'fixture-app-lifecycle', 'fixture-app-test']) {
      expect(preset.commands.gates[id]?.buildResourceLimits).toEqual({ memoryMb: 2048 });
    }
    expect(preset.commands.builds['fixture-app-build']?.buildResourceLimits).toEqual({
      memoryMb: 512,
    });
  });

  test('an application that declares nothing keeps asking for the node class', () => {
    const preset = createManagedApplicationRuntimeComponentPreset(declaration());
    /*
     * Absent, not empty. An empty object would be a declaration that narrows
     * nothing, and the schema refuses it by name; absence is the old meaning and
     * has to stay the old meaning for every application already released.
     */
    expect(
      preset.commands.gates['fixture-app-check']?.buildResourceLimits,
    ).toBeUndefined();
    expect(
      preset.commands.builds['fixture-app-build']?.buildResourceLimits,
    ).toBeUndefined();
  });

  test('one half may be declared without the other', () => {
    const preset = createManagedApplicationRuntimeComponentPreset(
      declaration({ builds: { memoryMb: 4096 } }),
    );
    expect(
      preset.commands.gates['fixture-app-test']?.buildResourceLimits,
    ).toBeUndefined();
    expect(preset.commands.builds['fixture-app-build']?.buildResourceLimits).toEqual({
      memoryMb: 4096,
    });
  });

  test('a limit that narrows nothing is refused rather than stored', () => {
    expect(() => declaration({ gates: {} })).toThrow();
  });
});
