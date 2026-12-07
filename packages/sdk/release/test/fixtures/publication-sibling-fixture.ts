import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import type { ReleaseActor } from '../../../src/release-actor.ts';
import type {
  PublicationAuthoritySnapshot,
  PublicationCandidateDeclaration,
  PublicationObserverDefinition,
} from '../../src/publication/candidate-contract.ts';
import { readPublicationRuns } from '../../src/publication/runs-read.ts';
import { readDeclaredReleaseContent } from '../../src/release/content.ts';
import type { ReleaseContent } from '../../src/release/content-contract.ts';
import { sealReleaseIntentDeclaration } from '../../src/release/intent-evidence.ts';
import { initializeReleaseContentFixture } from './release-content.ts';

const tempRoot = temporaryRoots();

export const GITHUB_RUN = '70000000-0000-4000-8000-000000000001';
export const NPM_RUN_1 = '70000000-0000-4000-8000-000000000002';
export const NPM_RUN_3 = '70000000-0000-4000-8000-000000000003';
export const FOLD_RUN = '70000000-0000-4000-8000-000000000004';
export const CLI_RUN = '70000000-0000-4000-8000-000000000005';
export const VERSION = '1.2.3';
export const TAG = 'v1.2.3';

export const AGENT_ACTOR: ReleaseActor = {
  kind: 'agent',
  harness: 'AgentRuntime',
  model: 'Model Alpha',
  address: 'dev:session/01',
  title: 'Release Coordinator',
};

export const HUMAN_ACTOR: ReleaseActor = {
  kind: 'human',
  name: 'Operator One',
};

export function githubDefinition(): PublicationObserverDefinition {
  return {
    policy: {
      schema: 'publication-observer-policy/v1',
      id: 'example-stable',
      provider: 'github-release',
      publicationAuthority: 'provider-registry',
      repository: 'example/example-package',
      ciWorkflow: 'ci.yml',
      publicationWorkflow: 'release.yml',
      pollIntervalMs: 10_000,
      staleAfterMs: 60_000,
      maxBackoffMs: 300_000,
      rerunWindowMs: 0,
    },
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example-package',
      registry: 'github-release',
      packageName: 'example-package',
    },
  };
}

export function npmIdentity(): PublicationObserverDefinition['identity'] {
  return {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'example-package',
    registry: 'npm',
    packageName: 'example-package',
  };
}

export function makeDeclaration(
  sha: string,
  overrides: Partial<PublicationCandidateDeclaration> = {},
): PublicationCandidateDeclaration {
  const def = githubDefinition();
  return {
    schema: 'publication-candidate/v1',
    observerId: def.policy.id,
    identity: def.identity,
    invocationId: GITHUB_RUN,
    sha,
    version: VERSION,
    tag: TAG,
    policy: def.policy,
    declaredAt: '2026-10-10T10:00:00.000Z',
    ...overrides,
  };
}

export function makeIntent(text: string, declaredAt = '2026-10-10T10:00:00.000Z') {
  return sealReleaseIntentDeclaration({
    schemaVersion: 2,
    purpose: { status: 'declared', text },
    workItems: { status: 'none' },
    workItemTransitions: { status: 'unknown', reason: 'not-declared' },
    provenance: { kind: 'human-authored', declaredAt },
  });
}

export function publishedSnapshot(observedAt: string): PublicationAuthoritySnapshot {
  const succeeded = (workflow: string): PublicationAuthoritySnapshot['ci'] => ({
    state: 'succeeded',
    runId: `${workflow}-run`,
    attempt: 1,
    url: `https://example.invalid/${workflow}`,
    eventAt: observedAt,
    jobs: [],
    supersededRuns: [],
    siblingRuns: [],
  });
  return {
    observedAt,
    ci: succeeded('ci'),
    publication: succeeded('publish'),
    registry: {
      state: 'published',
      releaseId: 'release-123',
      url: 'https://example.invalid/releases/v1.2.3',
      eventAt: observedAt,
      digest: 'c'.repeat(64),
    },
  };
}

export async function createContentFixture(): Promise<{
  sha: string;
  releaseContent: ReleaseContent;
}> {
  const repositoryRoot = await tempRoot('devkit-sibling-repo-');
  const sha = await initializeReleaseContentFixture(repositoryRoot);
  const releaseContent = await readDeclaredReleaseContent({ repositoryRoot, sha });
  return { sha, releaseContent };
}

export async function readRuns(root: string) {
  const page = await readPublicationRuns({ root, strict: true });
  if (page.status !== 'ok') throw new Error(`Unexpected page status: ${page.status}`);
  return page.runs;
}
