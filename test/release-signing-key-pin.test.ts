import { describe, expect, test } from 'bun:test';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM } from '../packages/sdk/release/src/node/update/source-github-releases.ts';
import {
  PUBLIC_RELEASE_KEY_ID,
  PUBLIC_RELEASE_KEY_ROTATION_POLICY,
  PUBLIC_RELEASE_PUBLIC_KEY_PEM,
} from '../scripts/publication-guard.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const REPOSITORY_ROOT = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

const PINNED_FILES = {
  readme: 'README.md',
  installScript: 'contrib/install.sh',
  githubReleasesSource: 'packages/sdk/release/src/node/update/source-github-releases.ts',
  publicationDoc: 'docs/architecture/publication.md',
  publicationGuard: 'scripts/publication-guard.ts',
};

type PinnedFile = (typeof PINNED_FILES)[keyof typeof PINNED_FILES];

const PEM_BLOCK_PATTERN = /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g;

function normalizePemBlock(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

function extractSingleMatch(
  source: string,
  pattern: RegExp,
  label: string,
  failures: string[],
): string | null {
  const globalPattern = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  );
  const matches = [...source.matchAll(globalPattern)]
    .map((match) => match[1] ?? match[0] ?? '')
    .filter((value) => value.length > 0);
  if (matches.length === 0) {
    failures.push(`${label}: missing`);
    return null;
  }
  if (matches.length > 1) {
    failures.push(`${label}: expected 1 occurrence, found ${matches.length}`);
    return null;
  }
  return matches[0] ?? null;
}

function extractMarkdownSection(markdown: string, heading: string): string | null {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingMatch = new RegExp(`^(#{2,3})\\s+${escaped}\\s*$`, 'm').exec(markdown);
  if (!headingMatch || headingMatch.index === undefined) return null;
  const level = headingMatch[1]?.length ?? 2;
  const afterHeading = markdown.slice(headingMatch.index + headingMatch[0].length);
  const nextBoundary = new RegExp(`^#{1,${level}}\\s+|^---\\s*$`, 'm').exec(afterHeading);
  return nextBoundary ? afterHeading.slice(0, nextBoundary.index) : afterHeading;
}

function extractSourceGithubReleasesPem(
  source: string,
  failures: string[],
): string | null {
  const declaration = extractSingleMatch(
    source,
    /export const DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM\s*=\s*\[([\s\S]*?)\]\.join\('\\n'\);/,
    `${PINNED_FILES.githubReleasesSource} DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM`,
    failures,
  );
  if (declaration === null) return null;
  const lines = [...declaration.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
  const joined = lines.join('\n');
  const pem = extractSingleMatch(
    joined,
    PEM_BLOCK_PATTERN,
    `${PINNED_FILES.githubReleasesSource} SPKI PEM`,
    failures,
  );
  return pem !== null ? normalizePemBlock(pem) : null;
}

function assertEd25519SpkiPem(pem: string, label: string, failures: string[]): void {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      failures.push(
        `${label}: expected ed25519 public key, got ${key.asymmetricKeyType ?? 'unknown'}`,
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    failures.push(`${label}: invalid SPKI PEM (${detail})`);
  }
}

export async function inspectReleaseSigningKeyPins(root: string): Promise<string[]> {
  const failures: string[] = [];
  const [readme, installScript, githubReleasesSource, publicationDoc, publicationGuard] =
    await Promise.all([
      readFile(path.join(root, PINNED_FILES.readme), 'utf8'),
      readFile(path.join(root, PINNED_FILES.installScript), 'utf8'),
      readFile(path.join(root, PINNED_FILES.githubReleasesSource), 'utf8'),
      readFile(path.join(root, PINNED_FILES.publicationDoc), 'utf8'),
      readFile(path.join(root, PINNED_FILES.publicationGuard), 'utf8'),
    ]);

  const guardKeyId = extractSingleMatch(
    publicationGuard,
    /export const PUBLIC_RELEASE_KEY_ID\s*=\s*'([^']+)';/,
    `${PINNED_FILES.publicationGuard} PUBLIC_RELEASE_KEY_ID`,
    failures,
  );
  if (
    !/export const PUBLIC_RELEASE_PUBLIC_KEY_PEM\s*=\s*DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM;/.test(
      publicationGuard,
    )
  ) {
    failures.push(
      `${PINNED_FILES.publicationGuard}: PUBLIC_RELEASE_PUBLIC_KEY_PEM must reference DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM`,
    );
  }
  const guardRotationPolicy = extractSingleMatch(
    publicationGuard,
    /export const PUBLIC_RELEASE_KEY_ROTATION_POLICY\s*=\s*'([^']+)';/,
    `${PINNED_FILES.publicationGuard} PUBLIC_RELEASE_KEY_ROTATION_POLICY`,
    failures,
  );

  const sourcePem = extractSourceGithubReleasesPem(githubReleasesSource, failures);
  if (sourcePem !== null) {
    assertEd25519SpkiPem(sourcePem, `${PINNED_FILES.githubReleasesSource} PEM`, failures);
  }

  const installKeyId = extractSingleMatch(
    installScript,
    /^DEFAULT_RELEASE_KEY_ID=["']([^"']+)["']$/m,
    `${PINNED_FILES.installScript} DEFAULT_RELEASE_KEY_ID`,
    failures,
  );
  const installPemRaw = extractSingleMatch(
    installScript,
    /^DEFAULT_RELEASE_PUBLIC_KEY_PEM='(-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----)'$/m,
    `${PINNED_FILES.installScript} DEFAULT_RELEASE_PUBLIC_KEY_PEM`,
    failures,
  );
  const installPem = installPemRaw !== null ? normalizePemBlock(installPemRaw) : null;

  const publicationKeyId = extractSingleMatch(
    publicationDoc,
    /`keyId:\s*([^`\s]+)`/,
    `${PINNED_FILES.publicationDoc} keyId`,
    failures,
  );
  const publicationPemRaw = extractSingleMatch(
    publicationDoc,
    PEM_BLOCK_PATTERN,
    `${PINNED_FILES.publicationDoc} SPKI PEM`,
    failures,
  );
  const publicationPem =
    publicationPemRaw !== null ? normalizePemBlock(publicationPemRaw) : null;

  const readmeSection = extractMarkdownSection(readme, 'Release signing key');
  let readmeKeyId: string | null = null;
  let readmePem: string | null = null;
  if (readmeSection === null) {
    failures.push(`${PINNED_FILES.readme}: missing "Release signing key" section`);
  } else {
    readmeKeyId = extractSingleMatch(
      readmeSection,
      /`keyId:\s*([^`\s]+)`/,
      `${PINNED_FILES.readme} keyId`,
      failures,
    );
    const readmePemRaw = extractSingleMatch(
      readmeSection,
      PEM_BLOCK_PATTERN,
      `${PINNED_FILES.readme} SPKI PEM`,
      failures,
    );
    readmePem = readmePemRaw !== null ? normalizePemBlock(readmePemRaw) : null;
    if (
      guardRotationPolicy !== null &&
      !readmeSection.replaceAll('`', '').includes(guardRotationPolicy)
    ) {
      failures.push(
        `${PINNED_FILES.readme}: Release signing key rotation policy does not match PUBLIC_RELEASE_KEY_ROTATION_POLICY`,
      );
    }
    for (const token of [
      'stitch-release-keys/v1',
      'release-keys.json',
      '--root-pubkey',
      '--root-public-key',
    ]) {
      if (!readmeSection.includes(token)) {
        failures.push(
          `${PINNED_FILES.readme}: Release signing key section must document offline root key ring token "${token}"`,
        );
      }
    }
  }

  if (guardKeyId !== null) {
    const keyIdChecks: ReadonlyArray<readonly [string, string | null]> = [
      [PINNED_FILES.readme, readmeKeyId],
      [PINNED_FILES.installScript, installKeyId],
      [PINNED_FILES.publicationDoc, publicationKeyId],
    ];
    for (const [label, value] of keyIdChecks) {
      if (value !== null && value !== guardKeyId) {
        failures.push(
          `${label}: keyId "${value}" disagrees with ${PINNED_FILES.publicationGuard} "${guardKeyId}"`,
        );
      }
    }
  }

  if (sourcePem !== null) {
    const pemChecks: ReadonlyArray<readonly [string, string | null]> = [
      [PINNED_FILES.readme, readmePem],
      [PINNED_FILES.installScript, installPem],
      [PINNED_FILES.publicationDoc, publicationPem],
    ];
    for (const [label, value] of pemChecks) {
      if (value !== null && value !== sourcePem) {
        failures.push(
          `${label}: SPKI PEM disagrees with ${PINNED_FILES.githubReleasesSource}`,
        );
      }
    }
  }

  return failures;
}

async function copyPinnedTree(targetRoot: string): Promise<void> {
  for (const relative of Object.values(PINNED_FILES)) {
    const destination = path.join(targetRoot, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(
      destination,
      await readFile(path.join(REPOSITORY_ROOT, relative), 'utf8'),
      'utf8',
    );
  }
}

function generateAlternateEd25519Pem(): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  return normalizePemBlock(String(publicKey.export({ type: 'spki', format: 'pem' })));
}

describe('release signing key pin consistency', () => {
  test('README.md, contrib/install.sh, source-github-releases.ts, publication.md and publication-guard.ts agree on keyId, SPKI PEM and rotation policy', async () => {
    expect(PUBLIC_RELEASE_PUBLIC_KEY_PEM).toBe(DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM);
    expect(createPublicKey(DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM).asymmetricKeyType).toBe(
      'ed25519',
    );
    expect(PUBLIC_RELEASE_KEY_ROTATION_POLICY).toContain('README.md');
    expect(PUBLIC_RELEASE_KEY_ROTATION_POLICY).toContain('manifest.json');
    expect(await inspectReleaseSigningKeyPins(REPOSITORY_ROOT)).toEqual([]);
  });

  test('refuses any mutated copy where README, install.sh, source-github-releases.ts, publication.md or publication-guard.ts disagree', async () => {
    const root = await tempRoot('release-key-pin-');
    const canonicalPem = normalizePemBlock(DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM);
    const alternatePem = generateAlternateEd25519Pem();
    const alternateBase64 = alternatePem.split('\n')[1] ?? '';
    const canonicalBase64 = canonicalPem.split('\n')[1] ?? '';
    expect(alternateBase64).not.toBe(canonicalBase64);

    // Positive control on an unmodified copy of the real tree.
    const cleanCopy = path.join(root, 'clean');
    await copyPinnedTree(cleanCopy);
    expect(await inspectReleaseSigningKeyPins(cleanCopy)).toEqual([]);

    const mutations: ReadonlyArray<{
      name: string;
      file: PinnedFile;
      mutate: (source: string) => string;
      expectedPattern: RegExp;
    }> = [
      {
        name: 'readme-mutated-key-id',
        file: PINNED_FILES.readme,
        mutate: (source) =>
          source.replace(PUBLIC_RELEASE_KEY_ID, 'stitchdevkit-release-2099-ed25519'),
        expectedPattern: /README\.md: keyId .* disagrees/,
      },
      {
        name: 'readme-mutated-pem',
        file: PINNED_FILES.readme,
        mutate: (source) => source.replace(canonicalBase64, alternateBase64),
        expectedPattern: /README\.md: SPKI PEM disagrees/,
      },
      {
        name: 'readme-missing-section',
        file: PINNED_FILES.readme,
        mutate: (source) =>
          source.replace('### Release signing key', '### Unrelated heading'),
        expectedPattern: /README\.md: missing "Release signing key" section/,
      },
      {
        name: 'readme-mutated-rotation-policy',
        file: PINNED_FILES.readme,
        mutate: (source) =>
          source.replace(
            'Dual-signed overlap across at least one minor release',
            'Immediate key swap without overlap',
          ),
        expectedPattern: /README\.md: Release signing key rotation policy does not match/,
      },
      {
        name: 'install-mutated-key-id',
        file: PINNED_FILES.installScript,
        mutate: (source) =>
          source.replace(PUBLIC_RELEASE_KEY_ID, 'stitchdevkit-release-2099-ed25519'),
        expectedPattern: /contrib\/install\.sh: keyId .* disagrees/,
      },
      {
        name: 'install-mutated-pem',
        file: PINNED_FILES.installScript,
        mutate: (source) => source.replace(canonicalBase64, alternateBase64),
        expectedPattern: /contrib\/install\.sh: SPKI PEM disagrees/,
      },
      {
        name: 'source-mutated-pem',
        file: PINNED_FILES.githubReleasesSource,
        mutate: (source) => source.replace(canonicalBase64, alternateBase64),
        expectedPattern: /SPKI PEM disagrees with .*source-github-releases\.ts/,
      },
      {
        name: 'publication-doc-mutated-key-id',
        file: PINNED_FILES.publicationDoc,
        mutate: (source) =>
          source.replace(PUBLIC_RELEASE_KEY_ID, 'stitchdevkit-release-2099-ed25519'),
        expectedPattern: /docs\/architecture\/publication\.md: keyId .* disagrees/,
      },
      {
        name: 'publication-doc-mutated-pem',
        file: PINNED_FILES.publicationDoc,
        mutate: (source) => source.replace(canonicalBase64, alternateBase64),
        expectedPattern: /docs\/architecture\/publication\.md: SPKI PEM disagrees/,
      },
      {
        name: 'publication-guard-mutated-key-id',
        file: PINNED_FILES.publicationGuard,
        mutate: (source) =>
          source.replace(PUBLIC_RELEASE_KEY_ID, 'stitchdevkit-release-2099-ed25519'),
        expectedPattern: /keyId .* disagrees with scripts\/publication-guard\.ts/,
      },
    ];

    for (const scenario of mutations) {
      const scenarioRoot = path.join(root, scenario.name);
      await copyPinnedTree(scenarioRoot);
      const targetPath = path.join(scenarioRoot, scenario.file);
      const original = await readFile(targetPath, 'utf8');
      const mutated = scenario.mutate(original);
      expect(mutated, `mutation "${scenario.name}" must change the file`).not.toBe(
        original,
      );
      await writeFile(targetPath, mutated, 'utf8');
      const findings = await inspectReleaseSigningKeyPins(scenarioRoot);
      expect(
        findings.some((finding) => scenario.expectedPattern.test(finding)),
        `${scenario.name}: expected ${scenario.expectedPattern} in ${JSON.stringify(findings)}`,
      ).toBe(true);
    }
  });
});
