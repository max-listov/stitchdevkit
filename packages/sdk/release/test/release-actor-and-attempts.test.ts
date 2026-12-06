import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  parseReleaseActorSpec,
  type ReleaseActor,
  ReleaseActorSchema,
} from '../../src/release-actor.ts';
import type {
  ReleaseObservationIdentity,
  ReleasePublicationIdentity,
} from '../src/contract/observation.ts';
import { resolveNextDeployAttemptNumber } from '../src/engine/run/attempt-number.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { resolveNextPublicationAttemptNumber } from '../src/publication/attempt-number.ts';
import { conductPublication } from '../src/publication/conductor.ts';
import {
  appendPublicationEvent,
  publicationEvent,
} from '../src/publication/observation.ts';
import {
  PublicationRunSchema,
  ReleasePublicationEventPayloadSchema,
} from '../src/publication/observation-contract.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';
import {
  resolveReleaseActor,
  resolveReleaseActorAsync,
} from '../src/release/actor-resolve.ts';
import { producerNotDeclared } from '../src/release/content-contract.ts';
import { ReleaseLifecycleEventPayloadSchema } from '../src/release/lifecycle-events-contract.ts';
import { ReleaseVerifiedEventV4PayloadSchema } from '../src/release/verified-release-event-contract.ts';

const tempRoot = temporaryRoots();
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const DIGEST_A = '1'.repeat(64);

const DEPLOY_OBS: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-app',
  deploymentId: 'primary',
  environment: 'production',
};

const PUB_OBS: ReleasePublicationIdentity = {
  schemaVersion: 1,
  kind: 'publication',
  projectId: 'example-lib',
  registry: 'npm',
  packageName: 'example-lib',
};

describe('ReleaseActor parsing and resolution', () => {
  test('parses JSON, key=value, human:<name>, and unknown specs and refuses invalid input', () => {
    const agentJson = parseReleaseActorSpec(
      JSON.stringify({
        kind: 'agent',
        harness: 'Antigravity',
        model: 'Model X',
        address: 'node:app/1234',
        title: 'Example Session',
      }),
    );
    expect(agentJson).toEqual({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'Model X',
      address: 'node:app/1234',
      title: 'Example Session',
    });

    expect(
      parseReleaseActorSpec(
        'harness=Codex,model=Model Y,address=node:mux/s=1,title=Worker One',
      ),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: 'Model Y',
      address: 'node:mux/s=1',
      title: 'Worker One',
    });

    expect(parseReleaseActorSpec('human:Operator')).toEqual({
      kind: 'human',
      name: 'Operator',
    });
    expect(parseReleaseActorSpec('unknown')).toEqual({ kind: 'unknown' });

    for (const invalid of [
      '',
      '   ',
      '{not-json',
      'foo=bar',
      'human:',
      'harness=',
      'badtoken',
    ]) {
      expect(() => parseReleaseActorSpec(invalid)).toThrow();
    }
  });

  test('resolves explicit, env, mux session file, external harnesses without guessing model, CI, human TTY, and unknown', async () => {
    const dir = await tempRoot('actor-resolve-');
    const sessionFile = path.join(dir, 'mux-session.json');
    await writeFile(
      sessionFile,
      JSON.stringify({
        harness: 'Claude Code',
        model: 'Model Mux',
        address: 'node:mux/abc',
        title: 'Mux Worker',
      }),
    );

    expect(
      resolveReleaseActor({
        explicit: 'human:Direct Operator',
        env: { DEVKIT_RELEASE_ACTOR: 'unknown' },
        isInteractiveTty: false,
      }),
    ).toEqual({ kind: 'human', name: 'Direct Operator' });

    expect(
      resolveReleaseActor({
        env: {
          DEVKIT_RELEASE_ACTOR: 'harness=Antigravity,model=Model Env',
          STITCHMUX_SESSION_FILE: sessionFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'Model Env',
      address: null,
      title: null,
    });

    expect(
      resolveReleaseActor({
        env: { STITCHMUX_SESSION_FILE: sessionFile },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: 'Model Mux',
      address: 'node:mux/abc',
      title: 'Mux Worker',
    });

    /* Negative control: external harness without explicit model never invents a model name. */
    expect(
      resolveReleaseActor({
        env: { CLAUDECODE: '1', CLAUDE_SESSION_ID: 'sess-42' },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: null,
      address: 'sess-42',
      title: null,
    });

    expect(
      resolveReleaseActor({
        env: { CODEX_THREAD_ID: 'thread-99' },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: 'thread-99',
      title: null,
    });

    /* Corrupt mux session file degrades fail-open to remaining signals. */
    const badFile = path.join(dir, 'corrupt.json');
    await writeFile(badFile, '{broken');
    expect(
      resolveReleaseActor({
        env: {
          STITCHMUX_SESSION_FILE: badFile,
          GITHUB_ACTIONS: 'true',
          GITHUB_ACTOR: 'release-bot',
          GITHUB_WORKFLOW: 'Deploy',
          GITHUB_RUN_ID: '12345',
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'ci',
      provider: 'github-actions',
      actor: 'release-bot',
      workflow: 'Deploy',
      runId: '12345',
    });

    expect(
      resolveReleaseActor({
        env: { USER: 'operator' },
        isInteractiveTty: true,
      }),
    ).toEqual({ kind: 'human', name: 'operator' });

    expect(resolveReleaseActor({ env: {}, isInteractiveTty: false })).toEqual({
      kind: 'unknown',
    });
  });

  test('resolveReleaseActorAsync queries local stitchmux whois, clamps long models, handles old peers, and fails open', async () => {
    const dir = await tempRoot('actor-whois-');
    const binDir = path.join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    const stubPath = path.join(binDir, 'stitchmux');
    const markerFile = path.join(dir, 'invoked.log');
    const pathWithStub = `${binDir}:/usr/bin:/bin`;

    await writeFile(
      stubPath,
      [
        '#!/usr/bin/env sh',
        'printf "%s\\n" "$*" >> "$STUB_MARKER"',
        'if [ -n "$STUB_INSPECT_LOG" ]; then printf "%s" "$BUN_INSPECT_CONNECT_TO" > "$STUB_INSPECT_LOG"; fi',
        'if [ "$STUB_MODE" = "timeout" ]; then sleep 5; exit 0; fi',
        'if [ "$STUB_MODE" = "fail" ]; then exit 1; fi',
        'if [ "$STUB_MODE" = "broken" ]; then printf "{broken"; exit 0; fi',
        'if [ "$STUB_MODE" = "none" ]; then printf \'{"found":"none","session":null}\'; exit 0; fi',
        'if [ "$STUB_MODE" = "old-peer" ]; then',
        '  printf \'{"found":"session","session":{"address":"node-a:worker-old","provider":"claude","title":"node-a-old"}}\'',
        '  exit 0',
        'fi',
        'if [ "$STUB_MODE" = "long-model" ]; then',
        '  printf \'{"found":"session","session":{"address":"node-a:worker-b","provider":"codex","title":"node-a-codex","model":"%s"}}\' "$STUB_LONG_MODEL"',
        '  exit 0',
        'fi',
        'if [ "$STUB_MODE" = "long-fields-empty-model" ]; then',
        '  printf \'{"found":"session","session":{"address":"%s","provider":"claude","title":"%s","model":""}}\' "$STUB_LONG_ADDRESS" "$STUB_LONG_TITLE"',
        '  exit 0',
        'fi',
        'if [ "$STUB_MODE" = "provider" ]; then',
        '  printf \'{"found":"session","session":{"address":"node-a:worker-p","provider":"%s","title":"node-a-p","model":"model-p"}}\' "$STUB_PROVIDER"',
        '  exit 0',
        'fi',
        'printf \'{"found":"session","session":{"address":"node-a:worker-a","provider":"claude","title":"node-a-worker","model":"model-alpha-5"}}\'',
        '',
      ].join('\n'),
    );
    await chmod(stubPath, 0o755);

    /* Self-whois via STITCHMUX_SESSION resolves provider, model, full address and title. */
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-a',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: 'model-alpha-5',
      address: 'node-a:worker-a',
      title: 'node-a-worker',
    });
    expect((await readFile(markerFile, 'utf8')).trim()).toBe('whois --local --json');

    /* Address-only environment queries whois with positional address and clamps >128 char model. */
    const longModel = `model-${'x'.repeat(180)}`;
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_ADDRESS: 'node-a:worker-b',
          STUB_MODE: 'long-model',
          STUB_LONG_MODEL: longModel,
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: longModel.slice(0, 128),
      address: 'node-a:worker-b',
      title: 'node-a-codex',
    });
    expect((await readFile(markerFile, 'utf8')).trim().split('\n').at(-1)).toBe(
      'whois node-a:worker-b --local --json',
    );

    /* Older stitchmux peer omitting `model` leaves model null without guessing. */
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-old',
          STUB_MODE: 'old-peer',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: null,
      address: 'node-a:worker-old',
      title: 'node-a-old',
    });

    /* Explicit --actor and DEVKIT_RELEASE_ACTOR take precedence and never invoke whois. */
    const callsBeforeExplicit = (await readFile(markerFile, 'utf8'))
      .trim()
      .split('\n').length;
    expect(
      await resolveReleaseActorAsync({
        explicit: 'human:Direct Operator',
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-a',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({ kind: 'human', name: 'Direct Operator' });
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          DEVKIT_RELEASE_ACTOR: 'harness=Antigravity,model=Model Explicit',
          STITCHMUX_SESSION: 'worker-a',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'Model Explicit',
      address: null,
      title: null,
    });
    expect((await readFile(markerFile, 'utf8')).trim().split('\n').length).toBe(
      callsBeforeExplicit,
    );

    /* Negative controls: non-zero exit, malformed JSON, found !== session, missing binary, flag-like address. */
    for (const mode of ['fail', 'broken', 'none']) {
      expect(
        await resolveReleaseActorAsync({
          env: {
            PATH: pathWithStub,
            STITCHMUX_SESSION: 'worker-a',
            STITCHMUX_ADDRESS: 'node-a:worker-a',
            CLAUDECODE: '1',
            STUB_MODE: mode,
            STUB_MARKER: markerFile,
          },
          isInteractiveTty: false,
        }),
      ).toEqual({
        kind: 'agent',
        harness: 'Claude Code',
        model: null,
        address: 'node-a:worker-a',
        title: null,
      });
    }

    const emptyBin = path.join(dir, 'empty-bin');
    await mkdir(emptyBin, { recursive: true });
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: emptyBin,
          STITCHMUX_SESSION: 'worker-a',
          CODEX_THREAD_ID: 'thread-77',
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: null,
      address: 'worker-a',
      title: null,
    });

    const callsBeforeFlag = (await readFile(markerFile, 'utf8'))
      .trim()
      .split('\n').length;
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_ADDRESS: '--all',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'unknown',
      model: null,
      address: '--all',
      title: null,
    });
    expect((await readFile(markerFile, 'utf8')).trim().split('\n').length).toBe(
      callsBeforeFlag,
    );

    /* Timeout degrades fail-open to remaining environment signals without throwing or guessing model. */
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-slow',
          STITCHMUX_ADDRESS: 'node-a:worker-slow',
          CLAUDECODE: '1',
          STUB_MODE: 'timeout',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
        whoisTimeoutMs: 150,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: null,
      address: 'node-a:worker-slow',
      title: null,
    });

    /* Long title/address (>160 chars) and empty string model are clamped/nulled per field without discarding valid provider. */
    const longTitle = `title-${'t'.repeat(200)}`;
    const longAddress = `node-a:${'a'.repeat(200)}`;
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-long',
          STUB_MODE: 'long-fields-empty-model',
          STUB_LONG_TITLE: longTitle,
          STUB_LONG_ADDRESS: longAddress,
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: null,
      address: longAddress.slice(0, 160),
      title: longTitle.slice(0, 160),
    });

    /* Provider mapping: custom with/without external harness, opencode, antigravity. */
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-p',
          CLAUDECODE: '1',
          STUB_MODE: 'provider',
          STUB_PROVIDER: 'custom',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: 'model-p',
      address: 'node-a:worker-p',
      title: 'node-a-p',
    });
    const providerCases: readonly [string, string][] = [
      ['custom', 'custom'],
      ['opencode', 'OpenCode'],
      ['antigravity', 'Antigravity'],
    ];
    for (const [provider, expectedHarness] of providerCases) {
      expect(
        await resolveReleaseActorAsync({
          env: {
            PATH: pathWithStub,
            STITCHMUX_SESSION: 'worker-p',
            STUB_MODE: 'provider',
            STUB_PROVIDER: provider,
            STUB_MARKER: markerFile,
          },
          isInteractiveTty: false,
        }),
      ).toEqual({
        kind: 'agent',
        harness: expectedHarness,
        model: 'model-p',
        address: 'node-a:worker-p',
        title: 'node-a-p',
      });
    }

    /* Env overrides beat whois, and complete env or complete session file short-circuits whois completely. */
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-a',
          DEVKIT_RELEASE_MODEL: 'Override Model',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: 'Override Model',
      address: 'node-a:worker-a',
      title: 'node-a-worker',
    });

    const callsBeforeShortCircuit = (await readFile(markerFile, 'utf8'))
      .trim()
      .split('\n').length;
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-a',
          STITCHMUX_HARNESS: 'Env Harness',
          STITCHMUX_MODEL: 'Env Model',
          STITCHMUX_ADDRESS: 'node-a:env',
          STITCHMUX_TITLE: 'Env Title',
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Env Harness',
      model: 'Env Model',
      address: 'node-a:env',
      title: 'Env Title',
    });
    const completeSessionFile = path.join(dir, 'complete-session.json');
    await writeFile(
      completeSessionFile,
      JSON.stringify({
        harness: 'File Harness',
        model: 'File Model',
        address: 'node-a:file',
        title: 'File Title',
      }),
    );
    expect(
      await resolveReleaseActorAsync({
        env: {
          PATH: pathWithStub,
          STITCHMUX_SESSION: 'worker-a',
          STITCHMUX_SESSION_FILE: completeSessionFile,
          STUB_MARKER: markerFile,
        },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'File Harness',
      model: 'File Model',
      address: 'node-a:file',
      title: 'File Title',
    });
    expect((await readFile(markerFile, 'utf8')).trim().split('\n').length).toBe(
      callsBeforeShortCircuit,
    );

    /* End-to-end call-site wiring: conductPublication auto-resolves whois actor and strips BUN_INSPECT* in ambient mode. */
    const inspectLog = path.join(dir, 'inspect.log');
    const publicationEntry = fileURLToPath(
      import.meta.resolve('stitchdevkit/release/publication'),
    );
    const probe = await requireProcess(
      [
        process.execPath,
        '-e',
        [
          `import { conductPublication } from ${JSON.stringify(publicationEntry)};`,
          'const seen = [];',
          'await conductPublication({',
          '  publication: {',
          '    identity: { projectId: "example-app", registry: "npm", packageName: "example-pkg" },',
          '    id: "70000000-0000-4000-8000-000000000019",',
          '    version: "1.0.0",',
          '    sha: "a".repeat(40),',
          '    tag: "v1.0.0",',
          '    stages: ["publish"],',
          '    ciUrl: null,',
          '    releaseUrl: null,',
          '  },',
          '  stages: [{ name: "publish", run: async () => {} }],',
          '  journal: async (pub) => { seen.push(pub.actor); return null; },',
          '  report: () => {},',
          '  clock: () => 0,',
          '});',
          'console.log(JSON.stringify(seen));',
        ].join('\n'),
      ],
      dir,
      {
        environment: {
          PATH: `${pathWithStub}:${path.dirname(process.execPath)}`,
          HOME: dir,
          TMPDIR: dir,
          STITCHMUX_SESSION: 'worker-a',
          STUB_MARKER: markerFile,
          STUB_INSPECT_LOG: inspectLog,
          BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:1/leak-check',
        },
      },
    );
    const seenActors: ReleaseActor[] = JSON.parse(probe.trim());
    expect(seenActors).toEqual([
      {
        kind: 'agent',
        harness: 'Claude Code',
        model: 'model-alpha-5',
        address: 'node-a:worker-a',
        title: 'node-a-worker',
      },
      {
        kind: 'agent',
        harness: 'Claude Code',
        model: 'model-alpha-5',
        address: 'node-a:worker-a',
        title: 'node-a-worker',
      },
    ]);
    expect(await readFile(inspectLog, 'utf8')).toBe('');

    /* Explicit actor on conductPublication is preserved without invoking whois. */
    const explicitActor: ReleaseActor = { kind: 'human', name: 'Release Operator' };
    const explicitSeen: Array<ReleaseActor | undefined> = [];
    await conductPublication({
      publication: {
        identity: {
          projectId: 'example-app',
          registry: 'npm',
          packageName: 'example-pkg',
        },
        id: '70000000-0000-4000-8000-000000000020',
        version: '1.0.0',
        sha: SHA_A,
        tag: 'v1.0.0',
        stages: ['publish'],
        ciUrl: null,
        releaseUrl: null,
        actor: explicitActor,
      },
      stages: [{ name: 'publish', run: async () => {} }],
      journal: async (pub) => {
        explicitSeen.push(pub.actor);
        return null;
      },
      report: () => {},
      clock: () => 0,
    });
    expect(explicitSeen).toEqual([explicitActor, explicitActor]);
  });

  test('reads the latest Antigravity CLI model from bounded transcript.jsonl tail while preserving precedence and failing open on unsafe inputs', async () => {
    const dir = await tempRoot('actor-antigravity-transcript-');
    const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const transcriptFile = path.join(
      dir,
      'brain',
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    await mkdir(path.dirname(transcriptFile), { recursive: true });
    await writeFile(
      transcriptFile,
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER', content: 'start' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          model: 'model-initial',
        }),
        '{malformed-json-line',
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          model: 'model-switched-latest',
        }),
        JSON.stringify({ type: 'GENERIC', source: 'TOOL', content: 'done' }),
      ].join('\n'),
    );

    const baseEnv = {
      ANTIGRAVITY_APP_DATA_DIR: dir,
      ANTIGRAVITY_CONVERSATION_ID: convId,
    };
    expect(resolveReleaseActor({ env: baseEnv, isInteractiveTty: false })).toEqual({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'model-switched-latest',
      address: convId,
      title: null,
    });
    expect(
      await resolveReleaseActorAsync({ env: baseEnv, isInteractiveTty: false }),
    ).toEqual({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'model-switched-latest',
      address: convId,
      title: null,
    });

    /* Bounded tail > 512 KiB with multibyte UTF-8 characters near the window cut still extracts the latest model. */
    const largeId = '11111111-2222-4333-8444-555555555555';
    const largeFile = path.join(
      dir,
      'brain',
      largeId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    await mkdir(path.dirname(largeFile), { recursive: true });
    const padding = `${JSON.stringify({ type: 'GENERIC', payload: '€'.repeat(1024) })}\n`;
    const bigHeader = padding.repeat(300);
    await writeFile(
      largeFile,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'model-old-head' })}\n${bigHeader}${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'model-tail-winner' })}\n`,
    );
    expect(
      await resolveReleaseActorAsync({
        env: { ANTIGRAVITY_APP_DATA_DIR: dir, AGY_CONVERSATION_ID: largeId },
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'model-tail-winner',
      address: largeId,
      title: null,
    });

    /* Precedence: explicit, DEVKIT_RELEASE_ACTOR, DEVKIT_RELEASE_MODEL, STITCHMUX_MODEL, session file and whois beat transcript. */
    expect(
      await resolveReleaseActorAsync({
        explicit: 'harness=Antigravity,model=explicit-model',
        env: baseEnv,
        isInteractiveTty: false,
      }),
    ).toMatchObject({ model: 'explicit-model' });
    expect(
      await resolveReleaseActorAsync({
        env: { ...baseEnv, DEVKIT_RELEASE_ACTOR: 'harness=Antigravity,model=actor-env' },
        isInteractiveTty: false,
      }),
    ).toMatchObject({ model: 'actor-env' });
    expect(
      await resolveReleaseActorAsync({
        env: { ...baseEnv, DEVKIT_RELEASE_MODEL: 'release-model-env' },
        isInteractiveTty: false,
      }),
    ).toMatchObject({ model: 'release-model-env' });
    expect(
      await resolveReleaseActorAsync({
        env: { ...baseEnv, STITCHMUX_MODEL: 'mux-model-env' },
        isInteractiveTty: false,
      }),
    ).toMatchObject({ model: 'mux-model-env' });
    const sessionFile = path.join(dir, 'mux-session.json');
    await writeFile(
      sessionFile,
      JSON.stringify({
        harness: 'Antigravity',
        model: 'session-file-model',
        address: 'node-a:ag-session',
        title: 'AG',
      }),
    );
    expect(
      await resolveReleaseActorAsync({
        env: { ...baseEnv, STITCHMUX_SESSION_FILE: sessionFile },
        isInteractiveTty: false,
      }),
    ).toMatchObject({ model: 'session-file-model' });
    expect(
      await resolveReleaseActorAsync({
        env: { ...baseEnv, STITCHMUX_SESSION: 'ag-session' },
        queryMuxWhois: async () => ({
          harness: 'Antigravity',
          model: 'whois-model',
          address: 'node-a:ag-session',
          title: 'AG',
        }),
        isInteractiveTty: false,
      }),
    ).toMatchObject({ model: 'whois-model' });

    /* Under StitchMux: Antigravity falls back to transcript when whois lacks model, but another harness never inherits Antigravity's model. */
    expect(
      await resolveReleaseActorAsync({
        env: { ...baseEnv, STITCHMUX_SESSION: 'ag-session' },
        queryMuxWhois: async () => ({
          harness: 'Antigravity',
          model: null,
          address: 'node-a:ag-session',
          title: 'AG',
        }),
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'model-switched-latest',
      address: 'node-a:ag-session',
      title: 'AG',
    });
    expect(
      await resolveReleaseActorAsync({
        env: { ...baseEnv, STITCHMUX_SESSION: 'other-session' },
        queryMuxWhois: async () => ({
          harness: 'Claude Code',
          model: null,
          address: 'node-a:other-session',
          title: 'Claude',
        }),
        isInteractiveTty: false,
      }),
    ).toEqual({
      kind: 'agent',
      harness: 'Claude Code',
      model: null,
      address: 'node-a:other-session',
      title: 'Claude',
    });

    /* Negative controls: absent file, empty/corrupt file, symlink, traversal, relative dir, control chars, invalid primary ID never throw or leak. */
    const symlinkId = '22222222-2222-4333-8444-555555555555';
    const symlinkLogs = path.join(dir, 'brain', symlinkId, '.system_generated', 'logs');
    await mkdir(symlinkLogs, { recursive: true });
    await symlink(transcriptFile, path.join(symlinkLogs, 'transcript.jsonl'));

    const emptyId = '33333333-2222-4333-8444-555555555555';
    const emptyFile = path.join(
      dir,
      'brain',
      emptyId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    await mkdir(path.dirname(emptyFile), { recursive: true });
    await writeFile(emptyFile, '{"type":"GENERIC"}\n{broken\n');

    const negativeEnvs: Array<Record<string, string>> = [
      { ANTIGRAVITY_APP_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: 'missing-id' },
      { ANTIGRAVITY_APP_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: symlinkId },
      { ANTIGRAVITY_APP_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: emptyId },
      { ANTIGRAVITY_APP_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: '../escape' },
      { ANTIGRAVITY_APP_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: 'a/b' },
      { ANTIGRAVITY_APP_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: '.' },
      { ANTIGRAVITY_APP_DATA_DIR: 'relative/path', ANTIGRAVITY_CONVERSATION_ID: convId },
      { ANTIGRAVITY_APP_DATA_DIR: `${dir}\n`, ANTIGRAVITY_CONVERSATION_ID: convId },
      {
        ANTIGRAVITY_APP_DATA_DIR: dir,
        ANTIGRAVITY_CONVERSATION_ID: '../bad',
        AGY_CONVERSATION_ID: convId,
      },
    ];
    for (const env of negativeEnvs) {
      const resolved = await resolveReleaseActorAsync({ env, isInteractiveTty: false });
      expect(resolved.kind).toBe('agent');
      if (resolved.kind === 'agent') {
        expect(resolved.harness).toBe('Antigravity');
        expect(resolved.model).toBeNull();
      }
    }
  });
});

describe('deploy and publication attemptNumber tracking', () => {
  let tick = Date.parse('2026-12-05T10:00:00.000Z');
  const nextStamp = () => {
    tick += 60_000;
    return new Date(tick).toISOString();
  };
  const appendDeployLifecycle = async (
    runtimeRoot: string,
    input: {
      invocationId: string;
      state: 'failed' | 'rejected' | 'abandoned' | 'verified' | 'no-op' | 'rehearsed';
      command?: 'deploy' | 'rollback';
      phase?: 'operator' | 'production';
      occurredAt?: string;
    },
  ) => {
    const command = input.command ?? 'deploy';
    await appendObservationEvent(runtimeRoot, {
      eventId: `release-lifecycle-${randomUUID().replaceAll('-', '').padEnd(64, '0')}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: input.occurredAt ?? nextStamp(),
      observation: DEPLOY_OBS,
      invocationId: input.invocationId,
      attemptId: input.phase === 'operator' ? null : randomUUID(),
      sha: SHA_A,
      payload: {
        schemaVersion: 1,
        releaseContent: producerNotDeclared(),
        phase: input.phase ?? 'production',
        state: input.state,
        command,
        operatorStage: input.phase === 'operator' ? 'source-gates' : null,
        productionStage: input.phase === 'operator' ? null : 'prepare',
        transitionOrdinal: 1,
        plannedStages: null,
        evidence: { kind: 'attempt', path: null },
      },
    });
  };

  test('counts failed, rejected, abandoned and operator-phase deploy failures until verified, separating rollback and ignoring no-op/rehearsed', async () => {
    const runtimeRoot = await tempRoot('deploy-attempts-');
    expect(
      await resolveNextDeployAttemptNumber({ runtimeRoot, operation: 'deploy' }),
    ).toBe(1);

    /* Attempt 1 fails on operator source gates; attempt 2 is abandoned; no-op & rehearsed are ignored. */
    await appendDeployLifecycle(runtimeRoot, {
      invocationId: randomUUID(),
      state: 'failed',
      phase: 'operator',
    });
    expect(
      await resolveNextDeployAttemptNumber({ runtimeRoot, operation: 'deploy' }),
    ).toBe(2);

    await appendDeployLifecycle(runtimeRoot, {
      invocationId: randomUUID(),
      state: 'rehearsed',
    });
    await appendDeployLifecycle(runtimeRoot, {
      invocationId: randomUUID(),
      state: 'no-op',
    });
    await appendDeployLifecycle(runtimeRoot, {
      invocationId: randomUUID(),
      state: 'abandoned',
    });
    expect(
      await resolveNextDeployAttemptNumber({ runtimeRoot, operation: 'deploy' }),
    ).toBe(3);

    /* Rollback counter is independent of deploy failures. */
    expect(
      await resolveNextDeployAttemptNumber({ runtimeRoot, operation: 'rollback' }),
    ).toBe(1);
    await appendDeployLifecycle(runtimeRoot, {
      invocationId: randomUUID(),
      state: 'failed',
      command: 'rollback',
    });
    expect(
      await resolveNextDeployAttemptNumber({ runtimeRoot, operation: 'rollback' }),
    ).toBe(2);
    /* Deploy attempt count is unaffected by rollback failure. */
    expect(
      await resolveNextDeployAttemptNumber({ runtimeRoot, operation: 'deploy' }),
    ).toBe(3);

    /* Tail cap hit without hitting verified returns undefined instead of a truncated number. */
    expect(
      await resolveNextDeployAttemptNumber({
        runtimeRoot,
        operation: 'deploy',
        tailLimit: 2,
      }),
    ).toBeUndefined();

    /* Verified deploy resets the next deploy attemptNumber to 1. */
    await appendDeployLifecycle(runtimeRoot, {
      invocationId: randomUUID(),
      state: 'verified',
      occurredAt: '2026-12-05T11:00:00.000Z',
    });
    expect(
      await resolveNextDeployAttemptNumber({ runtimeRoot, operation: 'deploy' }),
    ).toBe(1);

    /* Late-delivered earlier operator failure (e.g. via journal.catchUp()) must not inflate next attemptNumber. */
    await appendDeployLifecycle(runtimeRoot, {
      invocationId: randomUUID(),
      state: 'failed',
      phase: 'operator',
      occurredAt: '2026-12-05T10:55:00.000Z',
    });
    expect(
      await resolveNextDeployAttemptNumber({ runtimeRoot, operation: 'deploy' }),
    ).toBe(1);

    /* Disallowed key=value pairs for a given kind must fail closed just like JSON mode. */
    expect(() => parseReleaseActorSpec('kind=unknown,harness=Antigravity')).toThrow(
      'release-actor-invalid',
    );
    expect(() => parseReleaseActorSpec('kind=human,name=Alice,provider=github')).toThrow(
      'release-actor-invalid',
    );

    /* Historical release.verified/v2 and release.verified/v3 events reset deploy attemptNumber to 1. */
    const legacyVersions: readonly (2 | 3)[] = [2, 3];
    for (const version of legacyVersions) {
      const legacyRoot = await tempRoot(`deploy-attempts-v${version}-`);
      await appendDeployLifecycle(legacyRoot, {
        invocationId: randomUUID(),
        state: 'failed',
        occurredAt: '2026-12-05T09:00:00.000Z',
      });
      expect(
        await resolveNextDeployAttemptNumber({
          runtimeRoot: legacyRoot,
          operation: 'deploy',
        }),
      ).toBe(2);
      await appendObservationEvent(legacyRoot, {
        eventId: randomUUID(),
        eventType: `release.verified/v${version}`,
        occurredAt: '2026-12-05T10:00:00.000Z',
        observation: DEPLOY_OBS,
        invocationId: randomUUID(),
        attemptId: randomUUID(),
        sha: SHA_A,
        payload: { schemaVersion: version },
      });
      expect(
        await resolveNextDeployAttemptNumber({
          runtimeRoot: legacyRoot,
          operation: 'deploy',
        }),
      ).toBe(1);
    }

    /* Compacted deploy journal (discarded > 0) with only no-op left and no verified returns undefined, never 1. */
    const compactedDeployRoot = await tempRoot('deploy-attempts-compacted-');
    await appendDeployLifecycle(compactedDeployRoot, {
      invocationId: randomUUID(),
      state: 'failed',
      occurredAt: '2026-12-05T08:00:00.000Z',
    });
    await appendDeployLifecycle(compactedDeployRoot, {
      invocationId: randomUUID(),
      state: 'no-op',
      occurredAt: '2026-12-05T09:00:00.000Z',
    });
    await compactObservationJournal({ runtimeRoot: compactedDeployRoot, retain: 1 });
    expect(
      await resolveNextDeployAttemptNumber({
        runtimeRoot: compactedDeployRoot,
        operation: 'deploy',
      }),
    ).toBeUndefined();
  });

  test('tracks publication attemptNumber across failures, superseded runs and verified reset, preserving actor', async () => {
    const pubRoot = await tempRoot('pub-attempts-');
    const actor: ReleaseActor = ReleaseActorSchema.parse({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'Model Test',
      address: 'node:app/test',
      title: 'Test Agent',
    });

    expect(
      await resolveNextPublicationAttemptNumber({ root: pubRoot, identity: PUB_OBS }),
    ).toBe(1);

    /* Attempt 1 fails. */
    const run1 = randomUUID();
    await appendPublicationEvent({
      root: pubRoot,
      run: {
        identity: PUB_OBS,
        invocationId: run1,
        sha: SHA_A,
        version: '1.0.0',
        plannedStages: ['gates', 'npm'],
        actor,
        attemptNumber: 1,
      },
      transition: {
        stage: 'gates',
        state: 'failed',
        transitionOrdinal: 1,
        occurredAt: '2026-12-05T10:00:00.000Z',
        durationMs: 1200,
        detail: 'gate failed',
      },
    });
    expect(
      await resolveNextPublicationAttemptNumber({ root: pubRoot, identity: PUB_OBS }),
    ).toBe(2);

    /* Attempt 2 starts and stays running (will be superseded by attempt 3). */
    const run2 = randomUUID();
    await appendPublicationEvent({
      root: pubRoot,
      run: {
        identity: PUB_OBS,
        invocationId: run2,
        sha: SHA_A,
        version: '1.0.0',
        plannedStages: ['gates', 'npm'],
        actor,
        attemptNumber: 2,
      },
      transition: {
        stage: 'gates',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-12-05T10:05:00.000Z',
      },
    });
    expect(
      await resolveNextPublicationAttemptNumber({ root: pubRoot, identity: PUB_OBS }),
    ).toBe(3);

    /* Attempt 3 succeeds (attemptNumber 3) and auto-supersedes run2 while preserving run2's actor & attemptNumber. */
    const run3 = randomUUID();
    await appendPublicationEvent({
      root: pubRoot,
      run: {
        identity: PUB_OBS,
        invocationId: run3,
        sha: SHA_B,
        version: '1.0.0',
        plannedStages: ['gates', 'npm'],
        actor,
        attemptNumber: 3,
      },
      transition: {
        stage: 'gates',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-12-05T10:10:00.000Z',
        durationMs: 500,
        transitionKey: 'stage-completed',
      },
    });
    await appendPublicationEvent({
      root: pubRoot,
      run: {
        identity: PUB_OBS,
        invocationId: run3,
        sha: SHA_B,
        version: '1.0.0',
        plannedStages: ['gates', 'npm'],
        actor,
        attemptNumber: 3,
      },
      transition: {
        stage: 'npm',
        state: 'verified',
        transitionOrdinal: 2,
        occurredAt: '2026-12-05T10:11:00.000Z',
        durationMs: 800,
      },
    });

    const page = await readPublicationRuns({ root: pubRoot, strict: true });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('expected ok page');
    const folded2 = page.runs.find((r) => r.invocationId === run2);
    const folded3 = page.runs.find((r) => r.invocationId === run3);
    expect(folded2?.state).toBe('superseded');
    expect(folded2?.actor).toEqual(actor);
    expect(folded2?.attemptNumber).toBe(2);
    expect(folded3?.state).toBe('verified');
    expect(folded3?.actor).toEqual(actor);
    expect(folded3?.attemptNumber).toBe(3);
    expect(folded3?.timing).toEqual({
      scope: 'full-pipeline',
      deployMs: null,
      gateMs: 500,
      buildMs: null,
      publishMs: 800,
      totalMs: 1300,
    });

    /* After verified run3, next publication attempt resets to 1. */
    expect(
      await resolveNextPublicationAttemptNumber({ root: pubRoot, identity: PUB_OBS }),
    ).toBe(1);
    /* Idempotent query for existing run3 reuses attemptNumber 3. */
    expect(
      await resolveNextPublicationAttemptNumber({
        root: pubRoot,
        identity: PUB_OBS,
        currentInvocationId: run3,
      }),
    ).toBe(3);
  });

  test('historical journal records without actor, attemptNumber, command, migrations or timing parse without injecting new keys', async () => {
    const oldPubPayload = ReleasePublicationEventPayloadSchema.parse({
      schemaVersion: 1,
      state: 'verified',
      stage: 'npm',
      transitionOrdinal: 1,
      plannedStages: ['npm'],
      version: '0.1.0',
      tag: 'v0.1.0',
      durationMs: null,
      evidence: { ci: null, release: null },
    });
    expect('actor' in oldPubPayload).toBe(false);
    expect('attemptNumber' in oldPubPayload).toBe(false);

    const oldPubRun = PublicationRunSchema.parse({
      identity: PUB_OBS,
      invocationId: randomUUID(),
      sha: SHA_A,
      version: '0.1.0',
      tag: 'v0.1.0',
      plannedStages: ['npm'],
      state: 'verified',
      stage: 'npm',
      startedAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:01:00.000Z',
      durationMs: null,
      evidence: { ci: null, release: null },
      stages: [],
    });
    expect('actor' in oldPubRun).toBe(false);
    expect('attemptNumber' in oldPubRun).toBe(false);
    expect('timing' in oldPubRun).toBe(false);

    const oldVerified = ReleaseVerifiedEventV4PayloadSchema.parse({
      schemaVersion: 4,
      receipt: { schemaVersion: 1, sha256: DIGEST_A, attemptId: randomUUID() },
      previousSha: null,
      candidate: { digest: DIGEST_A, reused: false },
      verifiedAt: '2026-12-01T00:01:00.000Z',
      durationMs: 1000,
      stages: [],
      availability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      processActivation: null,
      releaseIntent: { status: 'not-provided' },
      releaseContent: producerNotDeclared(),
    });
    expect('command' in oldVerified).toBe(false);
    expect('actor' in oldVerified).toBe(false);
    expect('attemptNumber' in oldVerified).toBe(false);
    expect('migrations' in oldVerified).toBe(false);
    expect('timing' in oldVerified).toBe(false);

    const oldLifecycle = ReleaseLifecycleEventPayloadSchema.parse({
      schemaVersion: 1,
      releaseContent: producerNotDeclared(),
      phase: 'production',
      state: 'verified',
      operatorStage: null,
      productionStage: 'verify',
      transitionOrdinal: 1,
      evidence: { kind: 'attempt', path: null },
    });
    expect('command' in oldLifecycle).toBe(false);
    expect('actor' in oldLifecycle).toBe(false);
    expect('attemptNumber' in oldLifecycle).toBe(false);
    expect('migrations' in oldLifecycle).toBe(false);
    expect('timing' in oldLifecycle).toBe(false);

    /* Ensure publicationEvent still constructs cleanly with optional actor/attemptNumber omitted. */
    const legacyEvent = publicationEvent({
      run: {
        identity: PUB_OBS,
        invocationId: randomUUID(),
        sha: SHA_A,
        version: '0.1.0',
        plannedStages: ['npm'],
      },
      transition: {
        stage: 'npm',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-12-01T00:00:00.000Z',
      },
    });
    expect('actor' in legacyEvent.payload).toBe(false);
    expect('attemptNumber' in legacyEvent.payload).toBe(false);

    /* Compacted publication journal with discarded > 0 and only another package's event returns undefined. */
    const compactedPubRoot = await tempRoot('pub-attempts-compacted-');
    await appendPublicationEvent({
      root: compactedPubRoot,
      run: {
        identity: PUB_OBS,
        invocationId: randomUUID(),
        sha: SHA_A,
        version: '0.1.0',
        plannedStages: ['npm'],
      },
      transition: {
        stage: 'npm',
        state: 'failed',
        transitionOrdinal: 1,
        occurredAt: '2026-12-05T08:00:00.000Z',
      },
    });
    await appendPublicationEvent({
      root: compactedPubRoot,
      run: {
        identity: { ...PUB_OBS, packageName: 'other-lib' },
        invocationId: randomUUID(),
        sha: SHA_B,
        version: '0.2.0',
        plannedStages: ['npm'],
      },
      transition: {
        stage: 'npm',
        state: 'verified',
        transitionOrdinal: 1,
        occurredAt: '2026-12-05T09:00:00.000Z',
      },
    });
    await compactObservationJournal({ runtimeRoot: compactedPubRoot, retain: 1 });
    expect(
      await resolveNextPublicationAttemptNumber({
        root: compactedPubRoot,
        identity: PUB_OBS,
      }),
    ).toBeUndefined();
  });
});
