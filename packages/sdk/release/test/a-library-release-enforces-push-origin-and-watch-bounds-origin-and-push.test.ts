import { describe, expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  realCommands,
  releaseRepository,
  stageContext,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { MAX_COMMAND_TIMEOUT_MS } from '../../src/command.ts';
import { checkoutGit, prepareCandidate } from '../src/library/candidate.ts';
import { parseGithubRemoteRepository, redactRemoteUrl } from '../src/library/origin.ts';
import { runLibraryStage } from '../src/library/release.ts';
import {
  DEFAULT_PRODUCT_VERSION_PUSH_TIMEOUT_MS,
  publishProductVersion,
} from '../src/product/product-version-git.ts';
import { manifests, REPOSITORY, VERSION } from './fixtures/library-declaration.ts';
import {
  captureWithOptions,
  pushProofDeclaration,
} from './library-release-bounds-harness.ts';

const tempRoot = temporaryRoots();

describe('origin verification and configurable pushTimeoutMs in candidateStage and pushStage', () => {
  test('parseGithubRemoteRepository accepts only standard-port HTTPS/SSH GitHub URLs and redactRemoteUrl strips secrets, queries and fragments', () => {
    expect(parseGithubRemoteRepository('https://github.com/owner/example-lib.git')).toBe(
      'owner/example-lib',
    );
    expect(parseGithubRemoteRepository('https://github.com/OWNER/Example-Lib')).toBe(
      'OWNER/Example-Lib',
    );
    expect(parseGithubRemoteRepository('git@github.com:owner/example-lib.git')).toBe(
      'owner/example-lib',
    );
    expect(parseGithubRemoteRepository('git@github.com:/owner/example-lib.git')).toBe(
      'owner/example-lib',
    );
    expect(
      parseGithubRemoteRepository('ssh://git@github.com/owner/example-lib.git'),
    ).toBe('owner/example-lib');
    expect(
      parseGithubRemoteRepository('ssh://git@github.com:22/owner/example-lib.git'),
    ).toBe('owner/example-lib');
    /* Rejects unauthenticated git://, non-standard ports, foreign hosts, traversal, double slashes and local paths. */
    expect(parseGithubRemoteRepository('git://github.com/owner/example-lib.git')).toBe(
      null,
    );
    expect(
      parseGithubRemoteRepository('https://github.com:8443/owner/example-lib.git'),
    ).toBe(null);
    expect(
      parseGithubRemoteRepository('ssh://git@github.com:2222/owner/example-lib.git'),
    ).toBe(null);
    expect(parseGithubRemoteRepository('https://gitlab.com/owner/example-lib.git')).toBe(
      null,
    );
    expect(parseGithubRemoteRepository('/tmp/origin.git')).toBe(null);
    expect(parseGithubRemoteRepository('file:///tmp/origin.git')).toBe(null);
    expect(
      parseGithubRemoteRepository('https://github.com/owner/example-lib/extra.git'),
    ).toBe(null);
    expect(parseGithubRemoteRepository('https://github.com//owner/example-lib.git')).toBe(
      null,
    );
    expect(parseGithubRemoteRepository('git@github.com:../example-lib.git')).toBe(null);
    expect(
      parseGithubRemoteRepository('user:secret@github.com:owner/example-lib.git'),
    ).toBe(null);

    /* redactRemoteUrl strips credentials, query params, fragments and SCP userinfo. */
    const secret = ['synthetic', 'secret', 'token'].join('-');
    expect(redactRemoteUrl(`https://evil.example/repo.git?token=${secret}`)).toBe(
      'https://evil.example/repo.git',
    );
    expect(redactRemoteUrl(`https://evil.example/repo.git#token=${secret}`)).toBe(
      'https://evil.example/repo.git',
    );
    expect(redactRemoteUrl(`user:${secret}@github.com:other/repo.git`)).toBe(
      '[redacted]@github.com:other/repo.git',
    );
    expect(redactRemoteUrl(`${secret}@github.com:other/repo.git?x=${secret}`)).toBe(
      '[redacted]@github.com:other/repo.git',
    );
    expect(redactRemoteUrl('git@github.com:other/repo.git')).toBe(
      'git@github.com:other/repo.git',
    );
  });

  test('candidateStage and pushStage refuse foreign origin URLs, local paths and foreign pushurls before any git push', async () => {
    const world = await releaseRepository(await tempRoot('library-origin-check-'));
    await manifests(world.root);
    const decl = pushProofDeclaration();

    const syntheticCredentialToken = ['synthetic', 'token', 'value'].join('-');
    const credentialedForeignRemote = [
      'https://',
      'user',
      ':',
      syntheticCredentialToken,
      '@github.com/other-org/wrong.git',
    ].join('');
    const foreignRemotes = [
      'https://github.com/other-org/example-lib.git',
      'git@github.com:owner/wrong-repo.git',
      'https://gitlab.com/owner/example-lib.git',
      credentialedForeignRemote,
    ];
    for (const remoteUrl of foreignRemotes) {
      await git(world.root, 'remote', 'set-url', 'origin', remoteUrl);
      const stage = realCommands(world.root);
      let caught: Error | null = null;
      try {
        await runLibraryStage(
          decl,
          stageContext(world.root, stage.commands, VERSION),
          'candidate',
          { messageFile: world.messageFile },
        );
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }
      expect(caught?.message).toContain('release-origin-mismatch');
      expect(caught?.message).not.toContain(syntheticCredentialToken);
      expect(stage.asked.some((argv) => startsWith(argv, 'git', 'push'))).toBe(false);
    }

    /* Even when the fetch URL matches, an extra foreign pushurl must be refused before push. */
    await git(
      world.root,
      'remote',
      'set-url',
      'origin',
      `https://github.com/${REPOSITORY}.git`,
    );
    await git(
      world.root,
      'remote',
      'set-url',
      '--add',
      '--push',
      'origin',
      `https://github.com/${REPOSITORY}.git`,
    );
    await git(
      world.root,
      'remote',
      'set-url',
      '--add',
      '--push',
      'origin',
      'git@github.com:foreign/repo.git',
    );
    const pushUrlStage = realCommands(world.root);
    await expect(
      runLibraryStage(
        decl,
        stageContext(world.root, pushUrlStage.commands, VERSION),
        'candidate',
        { messageFile: world.messageFile },
      ),
    ).rejects.toThrow('release-origin-mismatch');
    expect(pushUrlStage.asked.some((argv) => startsWith(argv, 'git', 'push'))).toBe(
      false,
    );

    /* Now commit and tag HEAD, clear pushurl overrides, set origin to a local bare path, and verify pushStage refuses BEFORE publishProductVersion. */
    await git(world.root, 'config', '--unset-all', 'remote.origin.pushurl');
    await git(world.root, 'remote', 'set-url', 'origin', world.origin);
    await prepareCandidate(checkoutGit(world.root), world.messageFile);
    await runLibraryStage(
      decl,
      stageContext(world.root, realCommands(world.root).commands, VERSION),
      'commit',
    );
    await git(world.root, 'tag', '-a', 'v1.2.0', '-m', 'example v1.2.0', 'HEAD');
    await git(
      world.root,
      'tag',
      '-a',
      'tools-v0.4.0',
      '-m',
      'example tools-v0.4.0',
      'HEAD',
    );
    let publishCalls = 0;
    const localOriginPush = realCommands(world.root);
    await expect(
      runLibraryStage(
        decl,
        stageContext(world.root, localOriginPush.commands, VERSION),
        'push',
        {
          publish: async () => {
            publishCalls += 1;
          },
        },
      ),
    ).rejects.toThrow('release-origin-mismatch');
    expect(publishCalls).toBe(0);
    expect(localOriginPush.asked.some((argv) => startsWith(argv, 'git', 'push'))).toBe(
      false,
    );
  });

  test('candidateStage and pushStage accept matching GitHub origin and forward pushTimeoutMs', async () => {
    const world = await releaseRepository(await tempRoot('library-push-timeout-'));
    await manifests(world.root);
    await git(
      world.root,
      'remote',
      'set-url',
      'origin',
      `git@github.com:${REPOSITORY}.git`,
    );
    const decl = pushProofDeclaration({ pushTimeoutMs: 420_000 });

    /* candidateStage passes pushTimeoutMs to git push when origin matches. */
    const candidateCap = captureWithOptions((argv) => {
      if (startsWith(argv, 'git', 'remote', 'get-url'))
        return { stdout: `git@github.com:${REPOSITORY}.git` };
      if (startsWith(argv, 'git', 'push')) return { exitCode: 0 };
      return undefined;
    });
    await runLibraryStage(
      decl,
      stageContext(world.root, candidateCap.commands, VERSION),
      'candidate',
      { messageFile: world.messageFile },
    );
    const candidatePush = candidateCap.calls.find((call) =>
      startsWith(call.argv, 'git', 'push'),
    );
    expect(candidatePush?.timeoutMs).toBe(420_000);

    /* pushStage forwards pushTimeoutMs to publishProductVersion and candidate branch deletion. */
    await runLibraryStage(
      decl,
      stageContext(world.root, realCommands(world.root).commands, VERSION),
      'commit',
    );
    const head = await git(world.root, 'rev-parse', 'HEAD');
    await git(world.root, 'tag', '-a', 'v1.2.0', '-m', 'example v1.2.0', head);
    await git(
      world.root,
      'tag',
      '-a',
      'tools-v0.4.0',
      '-m',
      'example tools-v0.4.0',
      head,
    );
    let observedPushTimeout: number | undefined;
    const pushCap = captureWithOptions((argv) => {
      if (startsWith(argv, 'git', 'symbolic-ref')) return { stdout: 'main' };
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: head };
      if (startsWith(argv, 'git', 'remote', 'get-url'))
        return { stdout: `https://github.com/${REPOSITORY}.git` };
      if (startsWith(argv, 'git', 'ls-remote'))
        return { stdout: `${head}\trefs/heads/release/${VERSION}-${head.slice(0, 12)}` };
      if (startsWith(argv, 'git', 'push')) return { exitCode: 0 };
      return undefined;
    });
    await runLibraryStage(
      decl,
      stageContext(world.root, pushCap.commands, VERSION),
      'push',
      {
        publish: async (_root, _branch, _sha, _tags, options) => {
          observedPushTimeout =
            options && 'pushTimeoutMs' in options ? options.pushTimeoutMs : undefined;
        },
      },
    );
    expect(observedPushTimeout).toBe(420_000);
    const deletePush = pushCap.calls.find(
      (call) => startsWith(call.argv, 'git', 'push') && call.argv.includes('--delete'),
    );
    expect(deletePush?.timeoutMs).toBe(420_000);

    /* Default pushTimeoutMs (300 s) is applied when pushTimeoutMs is omitted from the declaration. */
    const defaultCap = captureWithOptions((argv) => {
      if (startsWith(argv, 'git', 'remote', 'get-url'))
        return { stdout: `git@github.com:${REPOSITORY}.git` };
      if (startsWith(argv, 'git', 'push')) return { exitCode: 0 };
      return undefined;
    });
    await runLibraryStage(
      pushProofDeclaration(),
      stageContext(world.root, defaultCap.commands, VERSION),
      'candidate',
      { messageFile: world.messageFile },
    );
    expect(
      defaultCap.calls.find((call) => startsWith(call.argv, 'git', 'push'))?.timeoutMs,
    ).toBe(DEFAULT_PRODUCT_VERSION_PUSH_TIMEOUT_MS);
    expect(DEFAULT_PRODUCT_VERSION_PUSH_TIMEOUT_MS).toBe(300_000);

    /* Non-fatal timeout on best-effort candidate-branch delete warns without failing pushStage. */
    const cleanupTimeoutCap = captureWithOptions((argv) => {
      if (startsWith(argv, 'git', 'symbolic-ref')) return { stdout: 'main' };
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: head };
      if (startsWith(argv, 'git', 'remote', 'get-url'))
        return { stdout: `https://github.com/${REPOSITORY}.git` };
      if (startsWith(argv, 'git', 'ls-remote'))
        return { stdout: `${head}\trefs/heads/release/${VERSION}-${head.slice(0, 12)}` };
      if (startsWith(argv, 'git', 'push') && argv.includes('--delete'))
        throw new Error('command-timeout-exceeded');
      return undefined;
    });
    const cleanupCtx = stageContext(world.root, cleanupTimeoutCap.commands, VERSION);
    await runLibraryStage(decl, cleanupCtx, 'push', {
      publish: async () => {},
    });
    expect(cleanupCtx.said.at(-1)).toContain(
      `! push: candidate branch(es) of ${VERSION} stay on origin: command-timeout-exceeded`,
    );

    /* Real publishProductVersion enforces bounds and actually times out a slow pre-push hook under pushTimeoutMs. */
    await git(world.root, 'remote', 'set-url', 'origin', world.origin);
    await expect(
      publishProductVersion(world.root, 'main', head, ['v1.2.0', 'tools-v0.4.0'], {
        pushTimeoutMs: 0,
      }),
    ).rejects.toThrow('product-version-push-timeout-invalid');
    await expect(
      publishProductVersion(world.root, 'main', head, ['v1.2.0', 'tools-v0.4.0'], {
        pushTimeoutMs: MAX_COMMAND_TIMEOUT_MS + 1,
      }),
    ).rejects.toThrow('product-version-push-timeout-invalid');

    /* Negative control for allTagsPublishedAt: local tags NOT yet pushed to origin -> candidateStage MUST push. */
    const unpushedCandidate = realCommands(world.root);
    await runLibraryStage(
      decl,
      stageContext(world.root, unpushedCandidate.commands, VERSION),
      'candidate',
      { candidateSha: head, verifyOrigin: async () => {} },
    );
    expect(unpushedCandidate.asked.some((argv) => startsWith(argv, 'git', 'push'))).toBe(
      true,
    );

    /* Negative control for allTagsPublishedAt: only 1 of 2 tags pushed to origin -> candidateStage MUST still push. */
    await git(world.root, 'push', '--quiet', 'origin', 'refs/tags/v1.2.0');
    const partialTagsCandidate = realCommands(world.root);
    await runLibraryStage(
      decl,
      stageContext(world.root, partialTagsCandidate.commands, VERSION),
      'candidate',
      { candidateSha: head, verifyOrigin: async () => {} },
    );
    expect(
      partialTagsCandidate.asked.some((argv) => startsWith(argv, 'git', 'push')),
    ).toBe(true);

    /* Negative control for allTagsPublishedAt: second tag on origin points to HEAD^ -> candidateStage MUST still push. */
    const prevHead = await git(world.root, 'rev-parse', 'HEAD^');
    await git(
      world.root,
      'push',
      '--quiet',
      'origin',
      `${prevHead}:refs/tags/tools-v0.4.0`,
    );
    const staleOriginTagCandidate = realCommands(world.root);
    await runLibraryStage(
      decl,
      stageContext(world.root, staleOriginTagCandidate.commands, VERSION),
      'candidate',
      { candidateSha: head, verifyOrigin: async () => {} },
    );
    expect(
      staleOriginTagCandidate.asked.some((argv) => startsWith(argv, 'git', 'push')),
    ).toBe(true);
    /* Clean up the synthetic stale tag on bare origin before testing real pushTimeoutMs. */
    await git(world.origin, 'update-ref', '-d', 'refs/tags/tools-v0.4.0');
    await git(world.origin, 'update-ref', '-d', 'refs/tags/v1.2.0');

    /* Real pre-push hook delay exceeds pushTimeoutMs -> fails with product-version-git-timeout naming git push and budget. */
    const hookFile = path.join(world.root, '.git/hooks/pre-push');
    writeFileSync(hookFile, '#!/bin/sh\nsleep 5\nexit 0\n');
    chmodSync(hookFile, 0o755);
    try {
      await expect(
        publishProductVersion(world.root, 'main', head, ['v1.2.0', 'tools-v0.4.0'], {
          resume: async () => {},
          pushTimeoutMs: 250,
        }),
      ).rejects.toThrow('product-version-git-timeout: git push timed out after 250 ms');
    } finally {
      chmodSync(hookFile, 0o644);
      writeFileSync(hookFile, '#!/bin/sh\nexit 0\n');
      chmodSync(hookFile, 0o755);
    }

    await publishProductVersion(world.root, 'main', head, ['v1.2.0', 'tools-v0.4.0'], {
      resume: async () => {},
      pushTimeoutMs: 180_000,
    });
    expect(await git(world.origin, 'rev-parse', 'refs/tags/v1.2.0^{commit}')).toBe(head);

    /* Post-push resume: once all release tags already point to HEAD locally and on origin, candidateStage skips re-pushing the deleted candidate branch. */
    const resumed = realCommands(world.root);
    const resumedCtx = stageContext(world.root, resumed.commands, VERSION);
    await runLibraryStage(decl, resumedCtx, 'candidate', {
      candidateSha: head,
      verifyOrigin: async () => {},
    });
    expect(resumed.asked.some((argv) => startsWith(argv, 'git', 'push'))).toBe(false);
    expect(resumedCtx.said.at(-1)).toContain('skipping candidate branch push');
  });
});
