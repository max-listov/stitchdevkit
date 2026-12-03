import { appendFile, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gateSource } from '../../../src/accountability/attestation-check.ts';
import { gateInputDigest } from '../../../src/accountability/digests.ts';
import {
  currentGateToolIdentity,
  excludedFromDigest,
} from '../../../src/accountability/gate-reuse.ts';
import { loadGateDeclaration } from '../../../src/accountability/inspect.ts';
import { devkitVersion } from '../../../src/devkit-version.ts';
import {
  type GateAttestation,
  type GateQuality,
  publishGateAttestation,
} from '../../../src/gate-attestation.ts';

/** The gate a fixture repository declares: one command, documentation outside what it reads. */
export const FIXTURE_GATE_COMMANDS = ['bun run gate'];

/**
 * Writes `.devkit/gate.json` into `root` and ignores the attestation and its lock files, as a
 * consumer does; the caller commits both files with the rest of its tree.
 */
export async function declareGate(root: string): Promise<void> {
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(
    path.join(root, '.devkit/gate.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      commands: FIXTURE_GATE_COMMANDS,
      impact: { excludedPaths: ['docs/**'] },
      attestationPath: '.devkit/gates.json',
    })}\n`,
  );
  await appendFile(path.join(root, '.gitignore'), '/.devkit/gates.json*\n');
}

/**
 * Publishes the attestation `devkit-verify --gate` writes after a green run on the tree as it
 * is now: its digest, its source, this machine's runtime and a Quality witness of `devkitVersion`
 * (the running DevKit's by default). `change` alters it the way a test needs, as written.
 */
export async function attestGate(
  root: string,
  options: {
    devkitVersion?: string;
    quality?: GateQuality;
    change?: (
      content: Omit<GateAttestation, 'attestationDigest'>,
    ) => Omit<GateAttestation, 'attestationDigest'>;
  } = {},
): Promise<GateAttestation> {
  const declaration = await loadGateDeclaration(root);
  const scope = {
    root: declaration.root,
    excludedPaths: excludedFromDigest(declaration),
    excludedPatterns: declaration.gate.impact.excludedPaths,
  };
  const gateDigest = await gateInputDigest(scope);
  const now = new Date().toISOString();
  const content: Omit<GateAttestation, 'attestationDigest'> = {
    schemaVersion: 3,
    gateDigest,
    inputDigest: gateDigest,
    commands: [...declaration.gate.commands],
    toolIdentity: await currentGateToolIdentity(declaration),
    startedAt: now,
    finishedAt: now,
    results: declaration.gate.commands.map((command) => ({ command, exitCode: 0 })),
    source: await gateSource(scope),
    quality: options.quality ?? {
      witnessed: true,
      cwd: await realpath(root),
      version: options.devkitVersion ?? devkitVersion(),
      passportDigest: 'a'.repeat(64),
    },
  };
  return publishGateAttestation(
    declaration.attestationPath,
    options.change ? options.change(content) : content,
  );
}
