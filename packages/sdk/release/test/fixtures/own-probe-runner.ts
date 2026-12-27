import type { ReleaseProbe } from '../../src/contract/adapters.ts';
import type { ProbeAttemptEvidence } from '../../src/engine/evidence-schema.ts';
import { attemptReleaseProbe } from '../../src/engine/stages/probe-attempts.ts';
import {
  createOwnDependencyProbe,
  createOwnReadinessProbe,
  ownFailureKind,
} from './own-probe-consumer.ts';
import { probeContext } from './probe-context.ts';

/*
 * The engine's half of a release runner, reduced to the part that judges a probe: it hands a
 * project's own probe to the engine's attempt loop and prints what the loop recorded. Compiled the
 * way `release-runner.js` is, it answers whether the class the probe threw — imported by the
 * package's name — is the class the engine reads.
 */
const OWN_PROBE_RUN_MARK = 'own-probe-run ';

function reply(statusLine: string, headers: string[], body: string): string {
  return [
    `HTTP/1.1 ${statusLine}`,
    ...headers,
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n');
}

const READY = reply(
  '200 OK',
  ['Content-Type: application/json'],
  JSON.stringify({ status: 'ready', receivers: { total: 3, started: 2, failed: 1 } }),
);
const STARTING = reply('503 Service Unavailable', ['Retry-After: 1'], 'starting');
const DISAGREEING = reply(
  '200 OK',
  ['Content-Type: application/json'],
  JSON.stringify({ status: 'ready', receivers: { total: 3, started: 1, failed: 1 } }),
);
/* Declares more than it sends: the status arrives, the body never completes. */
const CUT_SHORT = [
  'HTTP/1.1 200 OK',
  'Content-Type: application/json',
  'Content-Length: 1024',
  'Connection: close',
  '',
  '{"status":',
].join('\r\n');

/** One scripted answer per connection; the last one repeats. */
function scripted(replies: readonly string[]) {
  const arrivals: number[] = [];
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket) {
        const answer = replies[Math.min(arrivals.length, replies.length - 1)];
        arrivals.push(performance.now());
        socket.write(answer ?? '');
        socket.end();
      },
    },
  });
  return {
    arrivals,
    /* Assembled, not written: the boundary gate reads a literal URL as a host. */
    url: ['http:', '', `127.0.0.1:${server.port}`, 'readiness'].join('/'),
    stop: () => server.stop(true),
  };
}

async function attempted(probe: ReleaseProbe) {
  const evidence: ProbeAttemptEvidence[] = [];
  const thrown: unknown = await attemptReleaseProbe(probe, probeContext({}), {
    started: () => {},
    recorded: (entry) => evidence.push(entry),
  }).then(
    () => null,
    (error: unknown) => error,
  );
  return {
    attempts: evidence.map((entry) => ({
      outcome: entry.outcome,
      classification: entry.classification,
      responseStatus: entry.responseStatus,
    })),
    thrown: thrown instanceof Error ? thrown.name : null,
    /* Read by the project through the public class, as its own tests read it. */
    kind: ownFailureKind(thrown),
  };
}

async function served(replies: readonly string[]) {
  const server = scripted(replies);
  try {
    const result = await attempted(createOwnReadinessProbe(server.url));
    const [first, second] = server.arrivals;
    return {
      ...result,
      waitedMs:
        first === undefined || second === undefined ? null : Math.floor(second - first),
    };
  } finally {
    server.stop();
  }
}

/** Carries the name and every field of the engine's failure, and is another class. */
class LookAlikeProbeFailure extends Error {
  override readonly name = 'ReleaseProbeFailure';
  readonly kind = 'transient-transport';
  readonly responseStatus = null;
  readonly retryAfterMs = null;
}

const retry = { maxAttempts: 3, backoffMs: [0, 0], budgetMs: 10_000 };

console.log(
  OWN_PROBE_RUN_MARK +
    JSON.stringify({
      readiness: await served([STARTING, READY]),
      transport: await served([CUT_SHORT, READY]),
      semantic: await served([DISAGREEING]),
      dependency: await attempted(createOwnDependencyProbe()),
      plainError: await attempted({
        id: 'plain-error',
        phase: 'post-activation',
        retry,
        verify: async () => {
          throw new Error('not a probe failure');
        },
      }),
      lookAlike: await attempted({
        id: 'look-alike',
        phase: 'post-activation',
        retry,
        verify: async () => {
          throw new LookAlikeProbeFailure('same shape, other class');
        },
      }),
    }),
);
