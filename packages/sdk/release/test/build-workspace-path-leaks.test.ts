import { describe, expect, test } from 'bun:test';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createStaticSupervisor } from '../src/adapters/static.ts';
import {
  assertNoBuildWorkspacePathLeaks,
  findBuildWorkspacePathLeaks,
} from '../src/engine/build-workspace-leak.ts';
import { buildWorkspaceRoot, createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  collectStageOperations,
  type StageOperationSpan,
} from '../src/engine/stage-operations.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { buildReleaseExplain } from '../src/release/project-explain.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

describe('build-workspace-path-leak guard', () => {
  test('detects embedded build-workspace paths in file contents, symlink targets, chunk boundaries and symlinked runtime roots', async () => {
    const root = await tempRoot('devkit-bw-leak-unit-');
    const realRuntimeRoot = path.join(root, 'real-runtime');
    const linkedRuntimeRoot = path.join(root, 'linked-runtime');
    await mkdir(realRuntimeRoot, { recursive: true });
    await symlink(realRuntimeRoot, linkedRuntimeRoot);

    const workspaceRoot = buildWorkspaceRoot(linkedRuntimeRoot);
    const realWorkspaceRoot = buildWorkspaceRoot(realRuntimeRoot);
    const releaseRoot = path.join(linkedRuntimeRoot, 'releases', 'a'.repeat(40));
    await mkdir(path.join(releaseRoot, 'packages/backend/dist'), { recursive: true });

    // 1. Direct CJS __dirname baked into a bundle
    await writeFile(
      path.join(releaseRoot, 'packages/backend/dist/index.js'),
      [
        '// @bun',
        'const ok = true;',
        `var __dirname = "${workspaceRoot}/packages/backend/src/skills";`,
        'export default ok;',
      ].join('\n'),
    );

    // 2. Realpath form straddling the exact 128 KiB streaming chunk boundary (131,072 bytes)
    const straddlePrefix = `${'x'.repeat(127)}\n`.repeat(1023); // 130,944 bytes, 1023 lines
    const linePrefix = 'const baked = "';
    const remainingToSplit =
      128 * 1024 -
      straddlePrefix.length -
      1 -
      linePrefix.length -
      Math.floor(realWorkspaceRoot.length / 2);
    const straddlePadding = 'y'.repeat(Math.max(1, remainingToSplit));
    const chunkedContent = `${straddlePrefix}${straddlePadding}\n${linePrefix}${realWorkspaceRoot}/src/prompts";\n`;
    const matchByteOffset = Buffer.byteLength(
      `${straddlePrefix}${straddlePadding}\n${linePrefix}`,
      'utf8',
    );
    expect(matchByteOffset).toBeLessThan(128 * 1024);
    expect(
      matchByteOffset + Buffer.byteLength(realWorkspaceRoot, 'utf8'),
    ).toBeGreaterThan(128 * 1024);
    await writeFile(
      path.join(releaseRoot, 'packages/backend/dist/chunked.js'),
      chunkedContent,
    );

    // 3. Symlink inside output pointing back into the deleted build-workspace
    await symlink(
      `${workspaceRoot}/packages/backend/assets/data.txt`,
      path.join(releaseRoot, 'packages/backend/dist/dangling-link'),
    );

    const leaks = await findBuildWorkspacePathLeaks({
      releaseRoot,
      runtimeRoot: linkedRuntimeRoot,
      workspaceRoot,
      outputs: ['packages/backend/dist'],
    });

    expect(leaks).toEqual([
      {
        file: 'packages/backend/dist/chunked.js',
        kind: 'file-content',
        line: 1025,
        match: `${realWorkspaceRoot}/src/prompts`,
      },
      {
        file: 'packages/backend/dist/dangling-link',
        kind: 'symlink-target',
        line: null,
        match: `${workspaceRoot}/packages/backend/assets/data.txt`,
      },
      {
        file: 'packages/backend/dist/index.js',
        kind: 'file-content',
        line: 3,
        match: `${workspaceRoot}/packages/backend/src/skills`,
      },
    ]);

    await expect(
      assertNoBuildWorkspacePathLeaks({
        releaseRoot,
        runtimeRoot: linkedRuntimeRoot,
        workspaceRoot,
        outputs: ['packages/backend/dist'],
      }),
    ).rejects.toThrow(/build-workspace-path-leak: 3 built output\(s\)/);
  });

  test('passes clean outputs and skips .next trees, nested buildCaches, source maps, binaries and non-matching prefixes', async () => {
    const root = await tempRoot('devkit-bw-leak-clean-');
    const runtimeRoot = path.join(root, 'srv-app');
    const workspaceRoot = buildWorkspaceRoot(runtimeRoot);
    const releaseRoot = path.join(runtimeRoot, 'releases', 'b'.repeat(40));

    await mkdir(path.join(releaseRoot, 'packages/backend/dist/cache'), {
      recursive: true,
    });
    await mkdir(path.join(releaseRoot, 'packages/frontend/.next/static/chunks'), {
      recursive: true,
    });

    // Clean JS bundle + unrelated path prefix `build-workspace-2`
    await writeFile(
      path.join(releaseRoot, 'packages/backend/dist/index.js'),
      `export const note = "${workspaceRoot}-2/other";\nexport const dir = import.meta.dir;\n`,
    );
    // Source map legitimately citing build-workspace
    await writeFile(
      path.join(releaseRoot, 'packages/backend/dist/index.js.map'),
      JSON.stringify({ sources: [`${workspaceRoot}/packages/backend/src/index.ts`] }),
    );
    // Binary file containing NUL byte plus workspace string
    await writeFile(
      path.join(releaseRoot, 'packages/backend/dist/native.bin'),
      Buffer.concat([
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]),
        Buffer.from(`${workspaceRoot}/src/bin`),
      ]),
    );
    // Declared build cache nested inside output
    await writeFile(
      path.join(releaseRoot, 'packages/backend/dist/cache/entry.json'),
      JSON.stringify({ dir: `${workspaceRoot}/packages/backend` }),
    );
    // Next.js metadata files (both top-level .next and descendant output `.next/static`)
    await writeFile(
      path.join(releaseRoot, 'packages/frontend/.next/required-server-files.js'),
      `module.exports = { appDir: "${workspaceRoot}/packages/frontend" };\n`,
    );
    await writeFile(
      path.join(releaseRoot, 'packages/frontend/.next/static/chunks/app.js'),
      `console.log("${workspaceRoot}/packages/frontend/src/page.tsx");\n`,
    );

    const leaks = await findBuildWorkspacePathLeaks({
      releaseRoot,
      runtimeRoot,
      workspaceRoot,
      outputs: [
        'packages/backend/dist',
        'packages/frontend/.next',
        'packages/frontend/.next/static',
      ],
      excludedPaths: ['packages/backend/dist/cache'],
    });

    expect(leaks).toEqual([]);
  });

  test('prepareRelease refuses a leaking non-Next output and runs commands.postBuild in releases/<sha> after build-workspace is cleared', async () => {
    const fixture = await createReleaseFixture();
    await syncSource(fixture.options);

    const nextOutput = 'apps/web/.next';
    const backendOutput = 'packages/backend/dist';
    const postBuildEvidenceFile = path.join(fixture.root, 'post-build-observed.json');

    const buildScript = (leak: boolean) => [
      '-e',
      [
        'const fs = require("node:fs");',
        'fs.mkdirSync("apps/web/.next/cache", { recursive: true });',
        'fs.writeFileSync("apps/web/.next/required-server-files.js", "module.exports={appDir:" + JSON.stringify(process.cwd()) + "};");',
        'fs.mkdirSync("packages/backend/dist", { recursive: true });',
        leak
          ? 'fs.writeFileSync("packages/backend/dist/index.js", "var __dirname = " + JSON.stringify(process.cwd() + "/packages/backend/src") + ";");'
          : 'fs.writeFileSync("packages/backend/dist/index.js", "export const ok = true;\\n");',
      ].join(' '),
    ];

    const plan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'full',
      reason: 'stable build workspace leak and postBuild test',
      changedPaths: ['package.json'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: ['backend', 'web'],
      gates: ['fixture-gate'],
      builds: ['all-build'],
      outputs: [nextOutput, backendOutput],
      reusedOutputs: [],
      processes: ['fixture-api'],
      processOutputs: { 'fixture-api': [nextOutput, backendOutput] },
      probes: [],
      databaseImpact: false,
    });

    // Negative control: leaking backend bundle is refused before .release.json is written.
    const leakingProject = boundReleaseProject({
      ...fixture.project,
      buildCaches: [],
      processes: fixture.project.processes.map((process) => ({
        ...process,
        outputs: [backendOutput, nextOutput],
      })),
      componentCommands: {
        gates: {
          'fixture-gate': {
            executable: 'bun',
            args: ['-e', 'process.exit(0)'],
            dependsOn: [],
            phase: 'validate',
          },
        },
        builds: {
          'all-build': {
            executable: process.execPath,
            args: buildScript(true),
            dependsOn: [],
          },
        },
      },
    });
    const leakingOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: leakingProject,
      plan,
    });
    await expect(prepareRelease(leakingOptions)).rejects.toThrow(
      /build-workspace-path-leak:.*packages\/backend\/dist\/index\.js:1/s,
    );
    const layout = createReleaseLayout(leakingOptions);
    // `.release.json` must not be sealed on failure
    await expect(lstat(layout.metadataPath)).rejects.toThrow();

    // Positive control: clean backend bundle passes leak check, and commands.postBuild runs in
    // releases/<sha> after build-workspace candidate files have already been cleared.
    const cleanFixture = await createReleaseFixture();
    await syncSource(cleanFixture.options);
    const cleanWorkspaceRoot = buildWorkspaceRoot(cleanFixture.runtimeRoot);
    const cleanProject = boundReleaseProject({
      ...cleanFixture.project,
      buildCaches: [],
      processes: cleanFixture.project.processes.map((process) => ({
        ...process,
        outputs: [nextOutput, backendOutput],
      })),
      commands: {
        ...cleanFixture.project.commands,
        postBuild: {
          executable: process.execPath,
          args: [
            '-e',
            [
              'const fs = require("node:fs");',
              `const workspacePackage = ${JSON.stringify(path.join(cleanWorkspaceRoot, 'package.json'))};`,
              'const observed = {',
              '  cwd: process.cwd(),',
              '  workspacePackageExists: fs.existsSync(workspacePackage),',
              '  bundleExists: fs.existsSync("packages/backend/dist/index.js"),',
              '};',
              `fs.writeFileSync(${JSON.stringify(postBuildEvidenceFile)}, JSON.stringify(observed));`,
            ].join(' '),
          ],
        },
      },
      componentCommands: {
        gates: {
          'fixture-gate': {
            executable: 'bun',
            args: ['-e', 'process.exit(0)'],
            dependsOn: [],
            phase: 'validate',
          },
        },
        builds: {
          'all-build': {
            executable: process.execPath,
            args: buildScript(false),
            dependsOn: [],
          },
        },
      },
    });

    // ReleaseExplain accepts commands.postBuild
    const explain = buildReleaseExplain({ project: cleanProject });
    expect(explain.commands.postBuild).toEqual(cleanProject.commands.postBuild);

    const cleanOptions = ReleaseOptionsSchema.parse({
      ...cleanFixture.options,
      project: cleanProject,
      plan,
    });
    const cleanLayout = createReleaseLayout(cleanOptions);
    const spans: StageOperationSpan[] = [];
    await collectStageOperations(spans, () => prepareRelease(cleanOptions));
    expect(spans.some((span) => span.id === 'build-workspace-leak-check')).toBe(true);
    expect(spans.some((span) => span.id === 'post-build')).toBe(true);

    expect(JSON.parse(await readFile(postBuildEvidenceFile, 'utf8'))).toEqual({
      cwd: cleanLayout.releaseRoot,
      workspacePackageExists: false,
      bundleExists: true,
    });

    // Negative control: zero-build selective plan skips commands.postBuild.
    const zeroBuildFixture = await createReleaseFixture();
    await syncSource(zeroBuildFixture.options);
    const zeroBuildPlan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'selective',
      reason: 'zero-build selective plan',
      changedPaths: ['README-note.md'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: [],
      gates: [],
      builds: [],
      outputs: [],
      reusedOutputs: [],
      processes: [],
      processOutputs: {},
      probes: [],
      databaseImpact: false,
    });
    const zeroBuildProject = boundReleaseProject({
      ...zeroBuildFixture.project,
      processSupervisor: createStaticSupervisor(),
      database: undefined,
      buildCaches: [],
      processes: [],
      commands: {
        ...zeroBuildFixture.project.commands,
        postBuild: {
          executable: process.execPath,
          args: ['-e', 'process.exit(42)'],
        },
      },
      componentCommands: { gates: {}, builds: {} },
    });
    const zeroBuildOptions = ReleaseOptionsSchema.parse({
      ...zeroBuildFixture.options,
      project: zeroBuildProject,
      plan: zeroBuildPlan,
    });
    const zeroSpans: StageOperationSpan[] = [];
    await collectStageOperations(zeroSpans, () => prepareRelease(zeroBuildOptions));
    expect(zeroSpans.some((span) => span.id === 'post-build')).toBe(false);

    // Negative control: commands.postBuild cannot mutate tracked files.
    const dirtyPostBuildProject = boundReleaseProject({
      ...cleanProject,
      commands: {
        ...cleanProject.commands,
        postBuild: {
          executable: process.execPath,
          args: ['-e', 'require("node:fs").appendFileSync("package.json", "\\n");'],
        },
      },
    });
    const dirtyFixture = await createReleaseFixture();
    await syncSource(dirtyFixture.options);
    const dirtyOptions = ReleaseOptionsSchema.parse({
      ...dirtyFixture.options,
      project: boundReleaseProject({
        ...dirtyPostBuildProject,
        repositoryRoot: dirtyFixture.repositoryRoot,
        runtimeRoot: dirtyFixture.runtimeRoot,
        environmentFile: dirtyFixture.environmentFile,
      }),
      plan,
    });
    await expect(prepareRelease(dirtyOptions)).rejects.toThrow(
      /Release build changed tracked files/,
    );
  });
});
