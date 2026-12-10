import { describe, expect } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.command('unshare')),
);
const tempRoot = temporaryRoots();
const repoRoot = path.resolve(import.meta.dir, '..');

/**
 * Inside a private Linux mount namespace (`unshare --mount --propagation private`),
 * bind-mount a tracing stub over `/usr/bin/pm2` (and any `pm2` on PATH) that records
 * every invocation and exits 127. Proves core systemd/node paths never invoke `pm2`,
 * and verifies with a live positive control that an intentional `pm2` call is trapped.
 */
describe('the native lane runs where pm2 does not exist', () => {
  nativeTest(
    'core systemd, dev-stands, memory pause, snapshot and doctor paths never invoke pm2 (with live stub positive control)',
    async () => {
      const root = await tempRoot('no-pm2-mount-ns-');
      const binDir = path.join(root, 'stub-bin');
      const traceLog = path.join(root, 'pm2-invocations.log');
      const stubScript = path.join(binDir, 'pm2');
      const probeScript = path.join(root, 'systemd-paths-probe.ts');
      const runnerShell = path.join(root, 'run-in-ns.sh');
      await mkdir(binDir, { recursive: true });
      await writeFile(traceLog, '');

      /*
       * Tracing stub: appends the invoked path and argv to the trace log and exits 127,
       * matching "command not found" while recording any attempted call with zero ambiguity.
       */
      await writeFile(
        stubScript,
        [
          '#!/bin/sh',
          `printf '%s %s\\n' "$0" "$*" >> ${JSON.stringify(traceLog)}`,
          'exit 127',
          '',
        ].join('\n'),
      );
      await chmod(stubScript, 0o755);

      /* Exercise real systemd, dev-stands, memory-pause, snapshot, handoff and doctor paths. */
      await writeFile(
        probeScript,
        [
          "import { chmod, mkdir, writeFile } from 'node:fs/promises';",
          "import path from 'node:path';",
          `import { pm2MigrationDoctorCheck } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/src/doctor-pm2-migration.ts'))};`,
          `import { defineManagedApplicationRelease } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/managed-application/managed-application-release.ts'))};`,
          `import { createRevisionBoundSystemdUnits } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/supervisor/systemd-boot-binding.ts'))};`,
          `import { HostAppsProfileSchema } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/host-apps/profile.ts'))};`,
          `import { HostAppsSnapshotSchema } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/host-apps/contract.ts'))};`,
          `import { ReleaseMemoryFileSchema } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/node/policy/release-memory-contract.ts'))};`,
          `import { pauseStandsForRun, RELEASE_MEMORY_PAUSES } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/node/memory/stand-pause.ts'))};`,
          `import { readNodeDevStandsPolicy } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/node/dev-stands/policy-store.ts'))};`,
          `import { parkDevStand, wakeDevStand } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/node/dev-stands/park-wake.ts'))};`,
          `import { defineDevStand, renderDevStandPlan } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/dev-stand/index.ts'))};`,
          `import { retirePredecessorPm2Processes } from ${JSON.stringify(path.join(repoRoot, 'packages/sdk/release/src/engine/stages/supervisor-handoff.ts'))};`,
          '',
          'const work = Bun.argv[2];',
          "if (!work) throw new Error('missing work dir');",
          '',
          '// 1. Managed systemd release + unit rendering',
          'const managed = defineManagedApplicationRelease({',
          '  application: {',
          "    id: 'shop',",
          "    entrypoint: 'dist/server.js',",
          "    inputs: ['src/**'],",
          "    outputs: ['dist'],",
          "    scripts: { check: 'check', test: 'test', build: 'build' },",
          '    resourceBudget: { memoryMb: 256, cpuPercent: 50 },',
          '    runtime: {',
          "      unit: 'shop.service',",
          "      launcher: '/usr/local/bin/bun',",
          "      user: 'shop',",
          "      group: 'shop',",
          "      probe: { kind: 'http', url: 'http://127.0.0.1:4100/health', timeoutMs: 1000 },",
          '    },',
          '  },',
          '  project: {',
          "    branch: 'main',",
          "    stateDirectories: ['logs', 'runtime'],",
          "    runtimeErrorSignals: { errorLog: [], combinedLog: ['ReferenceError'] },",
          '  },',
          '});',
          'const boundProject = {',
          '  ...managed.project,',
          "  sshHost: 'node-alpha',",
          "  repositoryRoot: '/srv/shop/repo.git',",
          "  runtimeRoot: '/srv/shop',",
          "  environmentFile: '/etc/shop/env',",
          '};',
          'const units = createRevisionBoundSystemdUnits({',
          '  project: boundProject,',
          "  releaseSha: 'a'.repeat(40),",
          '  issuedPorts: undefined,',
          '});',
          'if (units.length !== 1 || !units[0]?.contents.includes("ExecStart=")) {',
          "  throw new Error('expected rendered systemd unit');",
          '}',
          '',
          '// 2. Host profile + snapshot v3 parse',
          'HostAppsProfileSchema.parse({',
          "  schema: 'host-apps-profile/v1',",
          "  mode: 'systemd',",
          "  nodeId: 'node-alpha',",
          "  environment: 'production',",
          '  stateRoot: path.join(work, "apps-state"),',
          '});',
          'HostAppsSnapshotSchema.parse({',
          "  schema: 'host-apps-snapshot/v3',",
          '  catalogRevision: 1,',
          "  revisionSha256: 'b'.repeat(64),",
          "  capturedAt: '2026-12-09T00:00:00.000Z',",
          "  outcome: 'ok',",
          '  rows: [],',
          '  errors: [],',
          '});',
          '',
          '// 3. Memory pause/restore with systemd',
          'const memory = ReleaseMemoryFileSchema.parse({',
          "  schema: 'release-memory/v1',",
          "  pauseSystemd: [{ unit: 'shop-web-dev.service', reason: 'dev watcher' }],",
          '});',
          "const online = new Set(['shop-web-dev.service']);",
          'const pauseSession = await pauseStandsForRun({',
          '  memory,',
          '  systemd: {',
          '    online: async (u) => u.filter((name) => online.has(name)),',
          '    fallen: async () => [],',
          "    held: async () => ['shop-web-dev.service'],",
          '    stop: async (u) => { for (const name of u) online.delete(name); },',
          '    start: async (u) => { for (const name of u) online.add(name); },',
          '    sliceServices: async () => [],',
          '  },',
          '  report: () => {},',
          '  records: path.join(work, RELEASE_MEMORY_PAUSES),',
          '});',
          'await pauseSession.restore();',
          '',
          '// 4. Dev stands policy deriving roles from devkit-dev units + park/wake via fake systemctl',
          'const projectRoot = path.join(work, "dev-shop");',
          'const unitsDir = path.join(work, "systemd-units");',
          'const policyDir = path.join(work, "policy");',
          'const stateDir = path.join(work, "stand-state");',
          'const systemctlState = path.join(work, "active.txt");',
          'await mkdir(projectRoot, { recursive: true });',
          'await mkdir(unitsDir, { recursive: true });',
          'await mkdir(policyDir, { recursive: true });',
          'await mkdir(stateDir, { recursive: true });',
          'const stand = defineDevStand({',
          "  id: 'shop',",
          "  slice: 'dev-stands.slice',",
          '  roles: [{',
          "    id: 'web',",
          "    cwd: '.',",
          "    command: { executable: '/usr/local/bin/bun', args: ['run', 'dev'] },",
          '    memoryMb: 512,',
          '    stopTimeoutMs: 5000,',
          "    memoryPause: { mode: 'pausable', reason: 'dev web' },",
          '  }],',
          '});',
          'const plan = renderDevStandPlan({',
          '  declaration: stand,',
          '  repoRoot: projectRoot,',
          "  user: 'dev',",
          "  group: 'dev',",
          '  resolvedExecutables: { web: "/usr/local/bin/bun" },',
          '});',
          'const unitFile = plan.units[0]!;',
          'await writeFile(path.join(unitsDir, unitFile.unit), unitFile.contents);',
          'await writeFile(path.join(projectRoot, "bun.lock"), "# fixture lockfile\\n");',
          'await mkdir(path.join(projectRoot, "node_modules"), { recursive: true });',
          'await writeFile(path.join(projectRoot, "node_modules/.keep"), "ok\\n");',
          'await writeFile(systemctlState, "active\\n");',
          'const fakeSystemctl = path.join(work, "fake-systemctl");',
          'await writeFile(fakeSystemctl, [',
          "  '#!/bin/sh',",
          '  \'case "$1" in\',',
          '  `  show) STATE=$(cat ` + JSON.stringify(systemctlState) + `); echo "LoadState=loaded"; echo "ActiveState=$STATE"; echo "MainPID=$([ "$STATE" = active ] && echo 4242 || echo 0)"; echo "TasksCurrent=$([ "$STATE" = active ] && echo 1 || echo 0)";;`,',
          '  "  stop) echo inactive > " + JSON.stringify(systemctlState) + ";;",',
          '  "  start) echo active > " + JSON.stringify(systemctlState) + ";;",',
          '  `  reset-failed) ;;`,',
          "  'esac',",
          "  'exit 0',",
          "  ''",
          "].join('\\n'));",
          'await chmod(fakeSystemctl, 0o755);',
          'const profileFile = path.join(policyDir, "apps-profile.json");',
          'await writeFile(profileFile, JSON.stringify({',
          "  schema: 'host-apps-profile/v1',",
          "  mode: 'systemd',",
          "  nodeId: 'node-alpha',",
          "  environment: 'development',",
          '  stateRoot: stateDir,',
          '}));',
          'await writeFile(path.join(policyDir, "dev-stands.json"), JSON.stringify({',
          "  schema: 'node-dev-stands-policy/v1',",
          '  autoPark: {',
          '    enabled: true,',
          '    defaultIdleAfterSeconds: 1_800,',
          '  },',
          '  stands: [{',
          '    id: "shop",',
          '    projectId: "shop",',
          '    projectRoot,',
          '    wake: {',
          '      lockfile: "bun.lock",',
          '      install: ["/bin/true"],',
          '      requiredDiskBytes: 1,',
          '      requiredMemoryBytes: 1,',
          '      readinessUrls: [],',
          '      externalUrls: [],',
          '    },',
          '  }],',
          '}));',
          'const policy = await readNodeDevStandsPolicy(profileFile, {',
          '  systemdUnitDir: unitsDir,',
          '});',
          'if (policy?.stands[0]?.roles[0]?.unit !== unitFile.unit) {',
          "  throw new Error('expected dev-stands policy to derive unit from devkit-dev');",
          '}',
          'const parked = await parkDevStand({',
          '  standId: "shop",',
          '  profileFile,',
          '  stateRoot: stateDir,',
          '  systemdUnitDir: unitsDir,',
          '  ownCgroup: null,',
          '  roleOptions: { systemctlCommand: fakeSystemctl },',
          '});',
          "if (parked.state !== 'cold') throw new Error('expected cold after park');",
          'const woken = await wakeDevStand({',
          '  standId: "shop",',
          '  profileFile,',
          '  stateRoot: stateDir,',
          '  systemdUnitDir: unitsDir,',
          '  measureHeadroom: async () => ({ freeDiskBytes: 1024 * 1024 * 1024, availableMemoryBytes: 1024 * 1024 * 1024 }),',
          '  roleOptions: { systemctlCommand: fakeSystemctl },',
          '});',
          "if (woken.state !== 'hot') throw new Error('expected hot after wake');",
          '',
          '// 5. Supervisor handoff on a systemd-only predecessor must NOT invoke pm2',
          'const prevRoot = path.join(work, "prev-release");',
          'await mkdir(path.join(prevRoot, ".release"), { recursive: true });',
          'await writeFile(path.join(prevRoot, ".release/runtime-manifest.json"), JSON.stringify({',
          '  targets: [{ id: "api", kind: "systemd", unit: "shop.service" }],',
          '}));',
          'const retired = await retirePredecessorPm2Processes({',
          "  supervisorId: 'systemd',",
          '  activeLayout: {',
          '    runtimeRoot: work,',
          '    releasesRoot: work,',
          '    releaseRoot: prevRoot,',
          '    currentLink: path.join(work, "current"),',
          '    stateRoot: work,',
          '    metadataPath: path.join(prevRoot, ".release.json"),',
          '    rehearsalReceiptPath: path.join(work, "rehearsal.json"),',
          '    verificationReportPath: path.join(work, "verification.json"),',
          '    attemptReportPath: path.join(work, "attempt.json"),',
          '    lifecycleReceiptPath: path.join(work, "receipt.json"),',
          '    bootstrapSeedMarkerPath: path.join(work, "bootstrap.json"),',
          '  },',
          "  targetBindingStrategy: 'disruptive',",
          '  cwd: work,',
          '});',
          "if (retired.length !== 0) throw new Error('expected zero legacy retirements');",
          '',
          '// 6. Doctor migration check on a clean repo',
          'const doctorCheck = await pm2MigrationDoctorCheck(projectRoot);',
          "if (doctorCheck !== null) throw new Error('expected clean doctor check');",
          "console.log('SYSTEMD_PATHS_OK');",
          '',
        ].join('\n'),
      );

      /* Collect every existing pm2 path to bind-mount over inside the private mount namespace. */
      const bindTargets = new Set<string>(['/usr/bin/pm2', '/usr/local/bin/pm2']);
      const detectedPm2 = Bun.which('pm2');
      if (detectedPm2) bindTargets.add(detectedPm2);
      const mountLines = [...bindTargets].map(
        (target) =>
          `if [ -e ${JSON.stringify(target)} ]; then mount --bind ${JSON.stringify(stubScript)} ${JSON.stringify(target)}; fi`,
      );

      const probeWorkDir = path.join(root, 'probe-work');
      await mkdir(probeWorkDir, { recursive: true });

      await writeFile(
        runnerShell,
        [
          '#!/bin/sh',
          'set -eu',
          ...mountLines,
          `export PATH=${JSON.stringify(`${binDir}:${Bun.env.PATH ?? '/usr/bin:/bin'}`)}`,
          `if [ "$1" = "probe" ]; then`,
          `  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(probeScript)} ${JSON.stringify(probeWorkDir)}`,
          'fi',
          'if [ "$1" = "positive-control" ]; then',
          '  set +e',
          '  pm2 --version',
          '  rc=$?',
          '  if [ -e /usr/bin/pm2 ]; then',
          '    /usr/bin/pm2 --version',
          '    rc2=$?',
          '    if [ "$rc2" -ne 127 ]; then exit 99; fi',
          '  fi',
          '  exit "$rc"',
          'fi',
          'exit 2',
          '',
        ].join('\n'),
      );
      await chmod(runnerShell, 0o755);

      /* Main assertion: all core systemd/node paths run cleanly with 0 pm2 invocations. */
      const probeResult = await runProcess(
        ['unshare', '--mount', '--propagation', 'private', '--', runnerShell, 'probe'],
        repoRoot,
        { timeoutMs: 60_000 },
      );
      expect(probeResult.stderr).toBe('');
      expect(probeResult.exitCode).toBe(0);
      expect(probeResult.stdout).toContain('SYSTEMD_PATHS_OK');
      expect((await readFile(traceLog, 'utf8')).trim()).toBe('');

      /* Positive control: intentional pm2 invocation inside the same mount namespace exits 127 and is logged. */
      const controlResult = await runProcess(
        [
          'unshare',
          '--mount',
          '--propagation',
          'private',
          '--',
          runnerShell,
          'positive-control',
        ],
        repoRoot,
        { timeoutMs: 30_000 },
      );
      expect(controlResult.exitCode).toBe(127);
      const logged = (await readFile(traceLog, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(logged.length).toBeGreaterThanOrEqual(1);
      expect(logged.some((line) => line.includes('--version'))).toBe(true);
    },
    120_000,
  );
});
