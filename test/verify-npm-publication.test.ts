import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  GITHUB_HOSTED_BUILDER_ID,
  IN_TOTO_PAYLOAD_TYPE,
  SLSA_PROVENANCE_PREDICATE_TYPE,
  sha512Hex,
  sha512Integrity,
} from 'stitchdevkit/release/npm';
import {
  parseVerifyNpmCliArgs,
  runVerifyNpmPublication,
} from '../scripts/verify-npm-publication.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();
const COMMIT_SHA = '5a44d81d30760e6ce8a81c82207f4e43bd467b54';

describe('scripts/verify-npm-publication.ts', () => {
  test('parses required and optional flags with tag-ref defaults', () => {
    const parsed = parseVerifyNpmCliArgs([
      '--archive',
      'dist/stitchdevkit-0.296.0.tgz',
      '--version',
      '0.296.0',
      '--sha',
      COMMIT_SHA,
      '--workflow-ref',
      'refs/heads/main',
      '--no-wait',
    ]);
    expect(parsed.name).toBe('stitchdevkit');
    expect(parsed.repository).toBe('max-listov/stitchdevkit');
    expect(parsed.tag).toBe('v0.296.0');
    expect(parsed.workflowPath).toBe('.github/workflows/npm-publish.yml');
    expect(parsed.workflowRef).toBe('refs/heads/main');
    expect(parsed.waitForVisibility).toBe(false);

    expect(() => parseVerifyNpmCliArgs(['positional'])).toThrow(
      'unexpected positional argument',
    );
    expect(() => parseVerifyNpmCliArgs(['--version'])).toThrow('missing value');
  });

  test('verifies a sealed local archive via stitchdevkit/release/npm', async () => {
    const root = await temp('devkit-verify-npm-script-');
    const bytes = new TextEncoder().encode('sealed-stitchdevkit-tarball');
    const archivePath = path.join(root, 'stitchdevkit-0.296.0.tgz');
    await writeFile(archivePath, bytes);
    const integrity = sha512Integrity(bytes);
    const digestHex = sha512Hex(bytes);

    const statement = {
      _type: 'https://in-toto.io/Statement/v1',
      predicateType: SLSA_PROVENANCE_PREDICATE_TYPE,
      subject: [{ name: 'pkg:npm/stitchdevkit@0.296.0', digest: { sha512: digestHex } }],
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: {
              ref: 'refs/tags/v0.296.0',
              repository: 'https://github.com/max-listov/stitchdevkit',
              path: '.github/workflows/npm-publish.yml',
            },
          },
          resolvedDependencies: [
            {
              uri: 'git+https://github.com/max-listov/stitchdevkit@refs/tags/v0.296.0',
              digest: { gitCommit: COMMIT_SHA },
            },
          ],
        },
        runDetails: {
          builder: { id: GITHUB_HOSTED_BUILDER_ID },
          metadata: {
            invocationId:
              'https://github.com/max-listov/stitchdevkit/actions/runs/999001/attempts/1',
          },
        },
      },
    };

    const options = parseVerifyNpmCliArgs([
      '--archive',
      archivePath,
      '--version',
      '0.296.0',
      '--sha',
      COMMIT_SHA,
      '--no-wait',
    ]);
    const verified = await runVerifyNpmPublication(options, {
      scratchBase: root,
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetch: async (url) => {
        const href = String(url);
        if (href.endsWith('/stitchdevkit/0.296.0')) {
          return new Response(
            JSON.stringify({
              name: 'stitchdevkit',
              version: '0.296.0',
              _npmUser: { trustedPublisher: { id: 'github' } },
              dist: {
                integrity,
                tarball:
                  'https://registry.npmjs.org/stitchdevkit/-/stitchdevkit-0.296.0.tgz',
                attestations: {
                  url: 'https://registry.npmjs.org/-/npm/v1/attestations/stitchdevkit@0.296.0',
                  provenance: { predicateType: SLSA_PROVENANCE_PREDICATE_TYPE },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            attestations: [
              {
                predicateType: SLSA_PROVENANCE_PREDICATE_TYPE,
                bundle: {
                  dsseEnvelope: {
                    payloadType: IN_TOTO_PAYLOAD_TYPE,
                    payload: Buffer.from(JSON.stringify(statement), 'utf8').toString(
                      'base64',
                    ),
                    signatures: [{ sig: 'ok' }],
                  },
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    expect(verified.name).toBe('stitchdevkit');
    expect(verified.version).toBe('0.296.0');
    expect(verified.workflowRef).toBe('refs/tags/v0.296.0');
  });
});
