import { afterEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { ReleaseVerificationSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { createJsonProbe } from '../src/probes/http.ts';
import { createTelegramProbe } from '../src/probes/telegram.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const servers: Bun.Server<undefined>[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

async function releaseWithReadiness(fetch: (sha: string, attempt: number) => Response) {
  const fixture = await createReleaseFixture();
  let attempt = 0;
  const server = Bun.serve({ port: 0, fetch: () => fetch(fixture.sha, attempt) });
  servers.push(server);
  const probe = createJsonProbe({
    id: 'application-ready',
    url: server.url.href,
    expectedStatus: 200,
    temporaryStatuses: [503],
    retry: { maxAttempts: 3, backoffMs: [10, 10], budgetMs: 5_000 },
    releasePath: 'release',
    process: 'fixture-api',
    phase: 'post-activation',
  });
  // The script follows engine attempts; unrelated wire requests cannot consume its responses.
  const project = boundReleaseProject({
    ...fixture.project,
    probes: [
      {
        ...probe,
        async verify(context) {
          attempt++;
          return probe.verify(context);
        },
      },
    ],
  });
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    processMode: 'supervisor',
    plan: { ...fixtureReleasePlan, probes: [probe.id] },
  });
  return { fixture, options, layout: createReleaseLayout(options), url: server.url.href };
}

describe('post-activation readiness retry', () => {
  test('a full Telegram request timeout still reaches the second declared attempt', async () => {
    let requests = 0;
    const fixture = await createReleaseFixture();
    const server = Bun.serve({
      port: 0,
      async fetch() {
        requests += 1;
        if (requests === 1) {
          // sleeps: a first response later than the probe timeout, so the retry is what answers.
          await Bun.sleep(10_100);
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(server);
    await Bun.write(
      fixture.environmentFile,
      `FIXTURE=true\nBOT_TOKEN=fixture-token\nBOT_API=${server.url.origin}\n`,
    );
    const probe = createTelegramProbe({
      id: 'telegram-ready',
      tokenEnv: 'BOT_TOKEN',
      apiRootEnv: 'BOT_API',
      phase: 'post-activation',
      requirement: 'required',
    });
    const project = boundReleaseProject({ ...fixture.project, probes: [probe] });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      processMode: 'supervisor',
      plan: { ...fixtureReleasePlan, probes: [probe.id] },
    });

    await runRelease(options);
    const report = ReleaseVerificationSchema.parse(
      JSON.parse(
        await readFile(
          `${createReleaseLayout(options).stateRoot}/${project.verificationReportFile}`,
          'utf8',
        ),
      ),
    );
    expect(requests).toBe(2);
    expect(report.probeAttempts['telegram-ready']).toBe(2);
    expect(
      report.probeAttemptEvidence['telegram-ready']?.map((attempt) =>
        attempt.classification === null ? attempt.outcome : attempt.classification,
      ),
    ).toEqual(['transient-transport', 'passed']);
  }, 30_000);

  test.each([false, true])(
    'records 503, 503 and the final exact-release 200 before succeeding (extra request: %s)',
    async (extraRequest) => {
      const release = await releaseWithReadiness((sha, attempt) => {
        return attempt < 3
          ? Response.json(
              { ready: false },
              { status: 503, headers: { 'Retry-After': '0' } },
            )
          : Response.json({ release: sha.slice(0, 12) });
      });

      if (extraRequest) {
        const control = await fetch(release.url);
        expect(control.status).toBe(503);
      }
      await runRelease(release.options);
      const report = ReleaseVerificationSchema.parse(
        JSON.parse(
          await readFile(
            `${release.layout.stateRoot}/${release.options.project.verificationReportFile}`,
            'utf8',
          ),
        ),
      );
      expect(report.probeAttempts['application-ready']).toBe(3);
      expect(
        report.probeAttemptEvidence['application-ready']?.map((attempt) => ({
          outcome: attempt.outcome,
          classification: attempt.classification,
          responseStatus: attempt.responseStatus,
        })),
      ).toEqual([
        {
          outcome: 'failed',
          classification: 'transient-readiness',
          responseStatus: 503,
        },
        {
          outcome: 'failed',
          classification: 'transient-readiness',
          responseStatus: 503,
        },
        { outcome: 'passed', classification: null, responseStatus: 200 },
      ]);
    },
  );

  test('keeps exhausted temporary-status evidence in the terminal attempt', async () => {
    const release = await releaseWithReadiness(() =>
      Response.json({ ready: false }, { status: 503 }),
    );

    await expect(runRelease(release.options)).rejects.toThrow(
      'temporary startup status 503',
    );
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(release.layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.probeAttempts['application-ready']).toBe(3);
    expect(
      attempt.probeAttemptEvidence['application-ready']?.map(
        (evidence) => evidence.responseStatus,
      ),
    ).toEqual([503, 503, 503]);
  });

  test('does not retry an undeclared 500', async () => {
    let requests = 0;
    const release = await releaseWithReadiness(() => {
      requests += 1;
      return Response.json({ failed: true }, { status: 500 });
    });

    await expect(runRelease(release.options)).rejects.toThrow(
      'returned 500, expected 200',
    );
    expect(requests).toBe(1);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(release.layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.probeAttemptEvidence['application-ready']).toMatchObject([
      { classification: 'semantic', responseStatus: 500 },
    ]);
  });
});
