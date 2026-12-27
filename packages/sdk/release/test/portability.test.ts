import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { packSdkArtifact } from '../../../../test/fixtures/pack-sdk-artifact.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withCompilerSlot } from '../../src/compiler-admission.ts';
import { compilerThreadArguments } from '../../src/compiler-threads.ts';
import { settleTogether } from '../../src/settle-together.ts';
import { nodePolicyDirectory } from '../src/deployment/node-facts.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();

describe('private package portability', () => {
  test('keeps application install private-package-free and bundles a standalone runner', async () => {
    const root = await tempRoot('stitchdevkit-release-portability-');
    const packageOutput = path.join(root, 'package');
    const consumerRoot = path.join(root, 'consumer');
    const toolingRoot = path.join(consumerRoot, 'scripts/release');
    /* The node the bundled runner answers for: its profile places the deployment, not the project. */
    const nodeRoot = path.join(root, 'node');
    await mkdir(nodePolicyDirectory(nodeRoot), { recursive: true });
    await writeNodeSettings(nodePolicyDirectory(nodeRoot), {
      'apps-root': path.join(root, 'apps'),
      'env-root': path.join(root, 'etc'),
    });
    await mkdir(packageOutput, { recursive: true });
    await mkdir(toolingRoot, { recursive: true });
    const artifact = await packSdkArtifact(
      path.resolve(import.meta.dir, '../..'),
      packageOutput,
    );
    const pureRoot = path.join(root, 'pure-reader');
    await mkdir(pureRoot, { recursive: true });
    await writeFile(
      path.join(pureRoot, 'package.json'),
      `${JSON.stringify({
        name: 'pure-reader',
        private: true,
        type: 'module',
        dependencies: {
          stitchdevkit: `file:${path.relative(pureRoot, artifact.archivePath)}`,
        },
      })}\n`,
    );
    await writeFile(
      path.join(pureRoot, 'verify.ts'),
      [
        "import { readCompatibleResidentNodeResponse } from 'stitchdevkit/release/read-only';",
        "import { createNodeReadOnlyClient, nodeReadRequest } from 'stitchdevkit/release/read-only';",
        "import { createLocalResidentNodeReadDelivery } from 'stitchdevkit/release/read-only';",
        'if (!readCompatibleResidentNodeResponse || !createNodeReadOnlyClient || !createLocalResidentNodeReadDelivery) throw new Error("pure-reader-import-missing");',
        "const request = nodeReadRequest({ operation: 'host-apps-snapshot' });",
        "const snapshot = { schema:'host-apps-snapshot/v2', catalogRevision:0, revisionSha256:'a'.repeat(64), capturedAt:'2026-08-28T00:00:00.000Z', outcome:'future', rows:[], errors:[] };",
        "const outcome = await createNodeReadOnlyClient({ delivery: async () => ({ schema:'resident-node-read-response/v1', requestId:request.requestId, status:'ok', operation:request.operation, result:snapshot }) }).call(request);",
        "if (outcome.status !== 'unknown-domain-value' || outcome.value !== 'future') throw new Error('pure-reader-domain-evidence-missing');",
        "const failure = await createNodeReadOnlyClient({ delivery: async () => { throw Object.assign(new Error('trailing frame'), { category: 'framing', code: 'response-trailing-frame' }); } }).call(request);",
        "if (failure.status !== 'malformed' || failure.failure.code !== 'response-trailing-frame') throw new Error('pure-reader-failure-evidence-missing');",
        /*
         * The three reads that used to need a command, built here by the
         * pure reader. Its one installed package supplies the shared schemas; the
         * reads import no release engine or application StitchKit. Bounds live
         * in a module that knows only references, cursors and two sizes.
         */
        "const planeRequest = nodeReadRequest({ operation: 'node-plane-read' });",
        "const conditionalPlaneRequest = nodeReadRequest({ operation: 'node-plane-read', knownRevision: null });",
        "const pictureRequest = nodeReadRequest({ operation: 'host-apps-presentation-asset-read', sha256: 'a'.repeat(64) });",
        "const picture = { schema: 'host-apps-presentation-asset/v1', status: 'resolved', sha256: pictureRequest.sha256, bytes: 3, base64: 'AQID', mediaType: 'image/png' };",
        "const asset = await createNodeReadOnlyClient({ delivery: async () => ({ schema: 'resident-node-read-response/v1', requestId: pictureRequest.requestId, status: 'ok', operation: pictureRequest.operation, result: picture }) }).call(pictureRequest);",
        "if (asset.status !== 'supported' || asset.response.status !== 'ok' || asset.response.operation !== 'host-apps-presentation-asset-read' || asset.response.result.status !== 'resolved' || asset.response.result.base64 !== 'AQID') throw new Error('pure-reader-picture-evidence-missing');",
        "const receiptRequest = nodeReadRequest({ operation: 'node-release-receipt-read', reference: 'nrr1_' + 'a'.repeat(43) });",
        "const logRequest = nodeReadRequest({ operation: 'node-release-log-read', reference: 'nrl1_' + 'b'.repeat(43) });",
        "const inventoryRequests = ['node-ports-read','node-routes-read','node-databases-read','node-dev-stands-read'].map((operation) => nodeReadRequest({ operation }));",
        "for (const built of [planeRequest, conditionalPlaneRequest, receiptRequest, logRequest, ...inventoryRequests]) { if (built.schema !== 'resident-node-read-request/v1' || !built.requestId) throw new Error('pure-reader-request-unbuilt: ' + built.operation); }",
        "if (!('knownRevision' in conditionalPlaneRequest) || conditionalPlaneRequest.knownRevision !== null) throw new Error('conditional-plane-baseline-missing');",
      ].join('\n'),
    );
    const verifyPureReader = async () => {
      await requireProcess(['bun', 'install', '--prefer-offline'], pureRoot);
      // The one package is installed under its own name; no scope directory of retired packages exists.
      expect(
        await Bun.file(
          path.join(pureRoot, 'node_modules/stitchdevkit/package.json'),
        ).exists(),
      ).toBe(true);
      expect(await readdir(path.join(pureRoot, 'node_modules'))).not.toContain(
        '@stitchdevkit',
      );
      await requireProcess(['bun', 'verify.ts'], pureRoot);
    };
    const pureReaderCheck = verifyPureReader();
    await writeFile(
      path.join(consumerRoot, 'package.json'),
      `${JSON.stringify(
        { name: 'consumer-application', private: true, type: 'module' },
        null,
        2,
      )}\n`,
    );
    await writeFile(path.join(consumerRoot, '.gitignore'), '.release-artifacts/\n');
    await writeFile(
      path.join(toolingRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'consumer-release-tooling',
          private: true,
          type: 'module',
          scripts: {
            check: [
              'tsc',
              '-p',
              'tsconfig.json',
              '--noEmit',
              ...compilerThreadArguments(),
            ].join(' '),
          },
          dependencies: {
            stitchdevkit: `file:${path.relative(toolingRoot, artifact.archivePath)}`,
          },
          devDependencies: {
            '@types/bun': '^1.4.2',
            /* Pinned: `bun-types` asks for `@types/node: *`, and DefinitelyTyped's `latest`
             * tag points at an older line than bun's own declarations are written against, so
             * an unpinned consumer install typechecks bun's types red. Bump it deliberately. */
            '@types/node': '26.5.1',
            typescript: '^7.0.2',
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(toolingRoot, 'tsconfig.json'),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ESNext',
            module: 'Preserve',
            moduleResolution: 'Bundler',
            strict: true,
            noUnusedLocals: true,
            skipLibCheck: false,
            types: ['bun'],
          },
          include: ['*.ts'],
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(toolingRoot, 'project.ts'),
      [
        "import { defineReleaseProject } from 'stitchdevkit/release';",
        "import { createBunRuntimeAdapter, createSystemdSupervisor } from 'stitchdevkit/release/adapters';",
        /*
         * The observation surfaces, typechecked where a consumer that installs
         * the archive compiles its public declarations. These operational
         * surfaces also enter the standalone runner, alongside the pure reads.
         */
        "import { NODE_OBSERVATION_DESCRIPTOR } from 'stitchdevkit/release/read-only/wire-client';",
        "import { createNodeObservationWireDelivery } from 'stitchdevkit/release/read-only/wire-client';",
        "import { nodeReadRequest } from 'stitchdevkit/release/read-only';",
        'if (!createNodeObservationWireDelivery) throw new Error("observation-surface-import-missing");',
        "export const pictureSha256: string = nodeReadRequest({ operation: 'host-apps-presentation-asset-read', sha256: 'a'.repeat(64) }).sha256;",
        'export function checkRequestTypes() {',
        '  // @ts-expect-error A picture request requires its digest.',
        "  nodeReadRequest({ operation: 'host-apps-presentation-asset-read' });",
        '  // @ts-expect-error Only picture requests have a digest selector.',
        "  nodeReadRequest({ operation: 'node-plane-read' }).sha256;",
        '  // @ts-expect-error The catalog admission probe is internal.',
        "  nodeReadRequest({ operation: 'catalog-reader-capability' });",
        '  // @ts-expect-error The caller cannot pass a path.',
        "  nodeReadRequest({ operation: 'host-apps-presentation-asset-read', sha256: pictureSha256, path: 'face.png' });",
        '}',
        /*
         * The invariant rather than the number. Pinning the revision here means
         * every bump edits a portability fixture, which teaches the next person
         * to edit it without reading it; what a consumer actually needs is that
         * the contract, the descriptor and the routes agree.
         */
        "if (!/^[0-9]+$/.test(NODE_OBSERVATION_DESCRIPTOR.revision)) throw new Error('observation-revision-unshaped: ' + NODE_OBSERVATION_DESCRIPTOR.revision);",
        "for (const entry of NODE_OBSERVATION_DESCRIPTOR.operations) { if (entry.path !== '/v1/node-observation/' + entry.id) throw new Error('observation-route-unexpected: ' + entry.path); }",
        'export const project = defineReleaseProject({',
        "id:'fixture',deployment:{deploymentId:'primary',environment:'production'},branch:'main',githubWorkflow:'deploy.yml',",
        "environmentLink:'.env',verificationReportFile:'runtime/verification.json',attemptReportFile:'runtime/attempt.json',bootstrapSeedMarkerFile:'runtime/bootstrap.json',",
        "stateDirectories:['logs','runtime'],retainedReleases:2,lockWaitSeconds:1200,",
        "runtime:createBunRuntimeAdapter({packageFile:'package.json',lockfile:'bun.lock'}),",
        "processSupervisor:createSystemdSupervisor({processes:{fixture:{unit:'fixture.service'}}}),",
        "commands:{gates:{executable:'bun',args:['run','gates']},install:{executable:'bun',args:['install']},build:{executable:'bun',args:['run','build']}},",
        /* The runner takes stitchdevkit from scripts/release, whose lock the identity names (release-runner-lock-unbound). */
        "candidate:{ttlSeconds:86400,identityFiles:['bun.lock','scripts/release/bun.lock']},",
        "runtimeErrorSignals:{errorLog:['\\\\bReferenceError\\\\b'],combinedLog:[]},",
        "processes:[{name:'fixture',cwd:'apps/api',executable:'apps/api/index.js',outputs:['apps/api'],stateRootEnv:[],logs:{out:'logs/out.log',error:'logs/error.log',combined:'logs/combined.log'}}],",
        "probes:[],recovery:{verificationFailure:{withoutDatabaseChanges:'rollback',withDatabaseChanges:'manual'}}",
        '});',
      ].join('\n'),
    );
    await writeFile(
      path.join(toolingRoot, 'runner.ts'),
      [
        "import path from 'node:path';",
        "import { defineReleaseDeployConfig, runReleaseProjectCommand } from 'stitchdevkit/release';",
        "import { project } from './project';",
        "const projectRoot = path.resolve(import.meta.dir, '../..');",
        'await runReleaseProjectCommand({',
        '  declaration: {',
        '    releaseDeployConfig: defineReleaseDeployConfig({',
        '      project,',
        '      projectRoot,',
        "      artifactRoot: path.join(projectRoot, '.release-artifacts'),",
        "      runnerEntrypoint: path.join(import.meta.dir, 'runner.ts'),",
        '    }),',
        '  },',
        '  projectRoot,',
        `  node: { targetRoot: ${JSON.stringify(nodeRoot)} },`,
        '  args: Bun.argv.slice(2),',
        '});',
      ].join('\n'),
    );
    await writeFile(
      path.join(toolingRoot, 'bundle.ts'),
      [
        "import path from 'node:path';",
        "import { bindReleaseProject, buildReleaseArtifact, defineReleaseDeployConfig } from 'stitchdevkit/release';",
        "import { project } from './project';",
        "const projectRoot = path.resolve(import.meta.dir, '../..');",
        /* The artifact carries the node's root, so the library call binds the facts its node answers. */
        "const bound = bindReleaseProject(project, { repositoryRoot: '/srv/fixture/repo.git', runtimeRoot: '/srv/fixture', environmentFile: '/etc/fixture/env', productReleaseRegistryFile: '/srv/fixture/state/runtime/product-release-registry.json' });",
        'await buildReleaseArtifact(defineReleaseDeployConfig({',
        'project: bound, projectRoot,',
        "artifactRoot:path.join(projectRoot,'.release-artifacts'),",
        "runnerEntrypoint:path.join(import.meta.dir,'runner.ts'),",
        '}));',
      ].join('\n'),
    );

    await settleTogether([
      pureReaderCheck,
      requireProcess(['bun', 'install', '--prefer-offline'], consumerRoot),
      requireProcess(['bun', 'install', '--prefer-offline'], toolingRoot),
    ]);
    // The tooling's own typecheck is a compiler of about 1.4 GiB: it takes a place like any other.
    const artifactRoot = path.join(consumerRoot, '.release-artifacts');
    await settleTogether([
      withCompilerSlot(() => requireProcess(['bun', 'run', 'check'], toolingRoot)),
      (async () => {
        await requireProcess(['git', 'init', '-b', 'main'], consumerRoot);
        await requireProcess(
          ['git', 'config', 'user.email', 'release-test@example.com'],
          consumerRoot,
        );
        await requireProcess(
          ['git', 'config', 'user.name', 'Release Test'],
          consumerRoot,
        );
        await requireProcess(['git', 'add', '.'], consumerRoot);
        await requireProcess(['git', 'commit', '-m', 'fixture consumer'], consumerRoot);
        await requireProcess(['bun', 'bundle.ts'], toolingRoot);
        await requireProcess(['sha256sum', '--check', 'checksums.sha256'], artifactRoot);
      })(),
    ]);
    await rm(path.join(toolingRoot, 'node_modules'), {
      recursive: true,
      force: true,
    });
    await requireProcess(
      ['bun', 'install', '--frozen-lockfile', '--prefer-offline'],
      consumerRoot,
    );

    const { exitCode, stdout, stderr } = await runProcess(
      ['bun', path.join(artifactRoot, 'release-runner.js'), 'lock-wait-seconds'],
      root,
      { environmentWith: { FORCE_COLOR: '1' }, exact: true },
    );
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
    expect(stdout).toBe('1200\n');
    /*
     * Real installs and a real bundle: on a loaded CI runner this runs past the
     * 5s default, and the harness answers a timeout by SIGTERM-ing the spawned
     * runner — which reads as exit 143, not as "too slow".
     */
  }, 240_000);
});
