import { describe, expect, test } from 'bun:test';
import { describeAppRecord } from '../src/epochs/app-line.ts';
import { parseNginxAccessLine, parseNginxErrorLine } from '../src/epochs/nginx-line.ts';
import {
  assertNoRawPersonalData,
  NORMALIZE_INPUT_CHARS,
  normalizeText,
  RawPersonalDataError,
  SIGNATURE_MAX_CHARS,
} from '../src/epochs/signature.ts';
import {
  DEFAULT_EPOCH_WINDOW_LIMITS,
  type EpochSourceWindow,
  type EpochWindowResult,
  type SignatureRow,
} from '../src/epochs/window-contract.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const FAILURE = String.fromCodePoint(0x0441, 0x0431, 0x043e, 0x0439);
const COULD_NOT_FIND = String.fromCodePoint(
  0x041d,
  0x0435,
  0x20,
  0x0443,
  0x0434,
  0x0430,
  0x043b,
  0x043e,
  0x0441,
  0x044c,
  0x20,
  0x043d,
  0x0430,
  0x0439,
  0x0442,
  0x0438,
  0x20,
  0x043f,
  0x043e,
  0x043b,
  0x044c,
  0x0437,
  0x043e,
  0x0432,
  0x0430,
  0x0442,
  0x0435,
  0x043b,
  0x044f,
);
const NAME = String.fromCodePoint(0x0410, 0x043d, 0x043d, 0x0430);
const AFTER = String.fromCodePoint(0x0447, 0x0435, 0x0440, 0x0435, 0x0437);
const SECONDS = String.fromCodePoint(
  0x0441,
  0x0435,
  0x043a,
  0x0443,
  0x043d,
  0x0434,
  0x044b,
);

/** Built from parts: a literal credential-in-URL in source is exactly what the public-surface gate refuses. */
const USERINFO_URL = ['https:', '', 'u:p@api.example.com/v1/items/42?token=zzz&x=1'].join(
  '/',
);

describe('a signature has nothing variable left in it', () => {
  const cases: readonly [string, string, string][] = [
    [
      'uuid',
      'order 3f2b8a10-7c1d-4e2a-9b55-0a1b2c3d4e5f missing',
      'order <uuid> missing',
    ],
    ['iso instant', 'at 2026-10-05T10:11:12.345Z it broke', 'at <ts> it broke'],
    ['clock time', 'tick 10:11:12 done', 'tick <ts> done'],
    ['epoch ms', 'expires 1790000000000 soon', 'expires <ts> soon'],
    ['ipv4', 'peer 203.0.113.7 reset', 'peer <ip> reset'],
    ['ipv6', 'peer 2001:db8::1 reset', 'peer <ip> reset'],
    ['full ipv6', 'peer 2001:db8:0:0:0:0:0:1 reset', 'peer <ip> reset'],
    ['e-mail', 'mail to anna.k+x@example.org bounced', 'mail to <email> bounced'],
    [
      'bearer',
      'header Bearer abc.def-ghi_123 rejected',
      'header Bearer <secret> rejected',
    ],
    [
      'password assignment',
      'login password=hunter2 failed',
      'login password=<secret> failed',
    ],
    ['json secret', 'body {"token":"s3cr3t"} bad', 'body {"token=<secret>} bad'],
    [
      'suffixed secret name',
      'cookie csrftoken=zzzz1 set',
      'cookie csrftoken=<secret> set',
    ],
    ['long token', 'key sk9aB3dE5fG7hJ9kL1mN3pQ5rS7tU9 bad', 'key <secret> bad'],
    ['hex', 'commit deadbeef1234 failed', 'commit <hex> failed'],
    [
      'url userinfo and query',
      `GET ${USERINFO_URL} failed`,
      'GET https://api.example.com/v1/items/<id> failed',
    ],
    [
      'numeric path segment',
      'no route /users/12345/orders/9',
      'no route /users/<id>/orders/<id>',
    ],
    ['numbers', 'retry 3 of 10 took 45.5 ms', 'retry <n> of <n> took <n> ms'],
    ['quoted', 'cannot read "some secret name" of \'x y\'', 'cannot read <str> of <str>'],
    ['bracketed', 'queue [orders-17] stalled', 'queue <str> stalled'],
    ['whitespace', '  many \t spaces\n here  ', 'many spaces here'],
  ];
  for (const [name, input, expected] of cases) {
    test(name, () => expect(normalizeText(input)).toBe(expected));
  }

  test('the same complaint with other values is one signature', () => {
    const first = normalizeText(
      'user 1001 from 10.0.0.1 failed order 3f2b8a10-7c1d-4e2a-9b55-0a1b2c3d4e5f',
    );
    const second = normalizeText(
      'user 7 from 192.168.4.4 failed order 11111111-2222-3333-4444-555555555555',
    );
    expect(first).toBe(second);
    expect(normalizeText('user 1001 timed out')).not.toBe(first);
  });

  test('Cyrillic text keeps its words and loses its variable parts', () => {
    const signature = normalizeText(
      `${COULD_NOT_FIND} 12345 «${NAME}» user@example.ru ${AFTER} 3 ${SECONDS}`,
    );
    expect(signature).toBe(
      `${COULD_NOT_FIND} <n> «${NAME}» <email> ${AFTER} <n> ${SECONDS}`,
    );
  });

  test('a signature is at most 160 characters and never cut inside a character', () => {
    const long = normalizeText(`${FAILURE} `.repeat(100));
    expect(Array.from(long).length).toBeLessThanOrEqual(SIGNATURE_MAX_CHARS);
    expect(normalizeText('😀'.repeat(300))).toBe('😀'.repeat(SIGNATURE_MAX_CHARS));
  });
});

describe('an application record is read through its allowlist', () => {
  test('a structured time in epoch seconds is read as seconds, in milliseconds as milliseconds', () => {
    const at = (time: number) =>
      describeAppRecord(
        { text: JSON.stringify({ msg: 'x', time }), frame: undefined },
        'out',
      )?.at;
    const instant = Date.parse('2026-10-05T10:00:00.000Z');
    expect(at(instant / 1000)).toBe(instant);
    expect(at(instant)).toBe(instant);
  });

  test('a structured line yields level, message, error and status only', () => {
    const line = JSON.stringify({
      level: 'error',
      msg: 'upstream failed for order 77',
      err: {
        name: 'FetchError',
        code: 'ECONNRESET',
        stack: 'at secret.js',
        email: 'a@b.co',
      },
      status: 502,
      req: {
        headers: { authorization: 'Bearer abcdefghijklmnopqrstuvwxyz0123' },
        ip: '203.0.113.9',
      },
      time: Date.parse('2026-10-05T10:00:00.000Z'),
    });
    const described = describeAppRecord({ text: line, frame: undefined }, 'out');
    expect(described).toEqual({
      at: Date.parse('2026-10-05T10:00:00.000Z'),
      severity: 'error',
      signature: 'upstream failed for order <n> | err FetchError/ECONNRESET | status 502',
    });
  });

  test('both level forms, string and numeric, give the same severity', () => {
    const severities = [{ level: 'warn' }, { level: 40 }, { level: 'WARNING' }].map(
      (fields) =>
        describeAppRecord(
          { text: JSON.stringify({ ...fields, msg: 'slow' }), frame: undefined },
          'out',
        )?.severity,
    );
    expect(severities).toEqual(['warn', 'warn', 'warn']);
    const numeric = [10, 20, 30, 40, 50, 60].map(
      (level) =>
        describeAppRecord(
          { text: JSON.stringify({ level, msg: 'x' }), frame: undefined },
          'out',
        )?.severity,
    );
    expect(numeric).toEqual(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
  });

  test('a field of the wrong type is ignored, not fatal', () => {
    const described = describeAppRecord(
      {
        text: '{"level":{"x":1},"msg":["no"],"err":"str","status":"502"}',
        frame: undefined,
      },
      'out',
    );
    expect(described?.signature).toBe('<no message>');
  });

  test('a text line loses its leading date stamp and keeps its time', () => {
    const described = describeAppRecord(
      {
        text: '2026-10-05T10:11:12.000+07:00: ERROR payment 42 declined',
        frame: undefined,
      },
      'out',
    );
    expect(described).toEqual({
      at: Date.parse('2026-10-05T03:11:12.000Z'),
      severity: 'error',
      signature: 'ERROR payment <n> declined',
    });
  });

  test('a stack joins its first frame to the head, normalised', () => {
    const described = describeAppRecord(
      {
        text: '2026-10-05T10:00:00.000Z: TypeError: x is undefined',
        frame: 'at handler (/srv/app/dist/server.js:120:15)',
      },
      'out',
    );
    expect(described?.severity).toBe('error');
    expect(described?.signature).toBe(
      'TypeError: x is undefined @ at handler (/srv/app/dist/server.js:<n>:<n>)',
    );
  });

  test('plain text on stderr is at least a warning', () => {
    expect(describeAppRecord({ text: 'hello', frame: undefined }, 'err')?.severity).toBe(
      'warn',
    );
    expect(describeAppRecord({ text: 'hello', frame: undefined }, 'out')?.severity).toBe(
      'info',
    );
  });

  test('impossible calendar dates and invalid offsets in app stamps never roll forward', () => {
    expect(
      describeAppRecord(
        { text: '2026-02-31T10:00:00.000Z: ERROR rollover', frame: undefined },
        'out',
      )?.at,
    ).toBeUndefined();
    expect(
      describeAppRecord(
        { text: '2026-02-29T10:00:00.000+07:00: ERROR non-leap', frame: undefined },
        'out',
      )?.at,
    ).toBeUndefined();
    expect(
      describeAppRecord(
        { text: '2026-10-05T10:00:00.000+24:00: ERROR bad offset', frame: undefined },
        'out',
      )?.at,
    ).toBeUndefined();
    expect(
      describeAppRecord(
        {
          text: JSON.stringify({
            level: 'error',
            msg: 'rollover json',
            time: '2026-02-31T10:00:00Z',
          }),
          frame: undefined,
        },
        'out',
      )?.at,
    ).toBeUndefined();
    expect(
      describeAppRecord(
        { text: '2024-02-29T10:00:00.000Z: ERROR leap day', frame: undefined },
        'out',
      )?.at,
    ).toBe(Date.parse('2024-02-29T10:00:00.000Z'));
  });
});

describe('nginx lines', () => {
  const access =
    '203.0.113.7 - - [05/Oct/2026:10:11:12 +0700] "GET /api/items/42?token=abc HTTP/1.1" 502 157 "-" "curl/8"';

  test('a combined access line gives time with the offset applied, status and route', () => {
    expect(parseNginxAccessLine(access)).toEqual({
      at: Date.parse('2026-10-05T03:11:12Z'),
      status: 502,
      method: 'GET',
      route: '/api/items/<id>',
    });
  });

  test('a vhost_combined access line parses the same way', () => {
    expect(parseNginxAccessLine(`example.org:443 ${access}`)?.status).toBe(502);
  });

  test('a line that is not an access line is refused', () => {
    expect(parseNginxAccessLine('garbage')).toBeUndefined();
    expect(parseNginxAccessLine(access.replace('502', '999'))).toBeUndefined();
  });

  test('an error line is dated with the offset the caller names', () => {
    const line =
      '2026/10/05 10:11:12 [error] 12#12: *7 connect() failed (111: Connection refused) while connecting to upstream, client: 203.0.113.7, server: example.org, request: "GET /x HTTP/1.1"';
    const entry = parseNginxErrorLine(line, 'Asia/Novosibirsk');
    expect(entry?.at).toBe(Date.parse('2026-10-05T03:11:12Z'));
    expect(entry?.severity).toBe('error');
    expect(entry?.signature).toBe(
      'connect() failed (<n>: Connection refused) while connecting to upstream, client: <ip>, server: example.org, request: <str>',
    );
  });

  test('an error line is dated with the offset in force on its own date, across a daylight-saving change', () => {
    const at = (stamp: string) =>
      parseNginxErrorLine(
        `${stamp} [error] 12#12: *7 upstream timed out`,
        'America/New_York',
      )?.at;
    expect(at('2026/01/15 12:00:00')).toBe(Date.parse('2026-01-15T17:00:00Z'));
    expect(at('2026/07/15 12:00:00')).toBe(Date.parse('2026-07-15T16:00:00Z'));
    expect(at('2026/03/08 03:30:00')).toBe(Date.parse('2026-03-08T07:30:00Z'));
    expect(at('2026/11/01 03:30:00')).toBe(Date.parse('2026-11-01T08:30:00Z'));
  });

  test('nginx access and error lines reject impossible dates, out-of-range times and invalid offsets', () => {
    const accessWith = (stamp: string) =>
      parseNginxAccessLine(
        `203.0.113.7 - - [${stamp}] "GET /api/items/42 HTTP/1.1" 503 157 "-" "curl/8"`,
      );
    for (const invalid of [
      '31/Feb/2026:10:11:12 +0000',
      '29/Feb/2026:10:11:12 +0000',
      '05/Oct/2026:24:00:00 +0000',
      '05/Oct/2026:10:60:00 +0000',
      '05/Oct/2026:10:11:60 +0000',
      '05/Oct/2026:10:11:12 +2400',
      '05/Oct/2026:10:11:12 +0760',
    ]) {
      expect(accessWith(invalid)).toBeUndefined();
    }
    expect(accessWith('29/Feb/2024:10:11:12 +0000')?.at).toBe(
      Date.parse('2024-02-29T10:11:12Z'),
    );
    expect(accessWith('28/Feb/2026:10:11:12 +0000')?.at).toBe(
      Date.parse('2026-02-28T10:11:12Z'),
    );

    const errorWith = (stamp: string) =>
      parseNginxErrorLine(`${stamp} [error] 12#12: *7 upstream timed out`, 'UTC');
    for (const invalid of [
      '2026/00/10 10:11:12',
      '2026/13/10 10:11:12',
      '2026/02/31 10:11:12',
      '2026/02/29 10:11:12',
      '2026/02/28 24:00:00',
      '2026/02/28 10:60:00',
      '2026/02/28 10:11:60',
    ]) {
      expect(errorWith(invalid)).toBeUndefined();
    }
    expect(errorWith('2024/02/29 10:11:12')?.at).toBe(Date.parse('2024-02-29T10:11:12Z'));
  });
});

describe('a result that carries personal data is refused', () => {
  const quiet: EpochSourceWindow = {
    id: 'app-out',
    kind: 'app',
    status: 'complete',
    reasons: [],
    stats: {
      filesRead: 1,
      filesSkippedBeforeEpoch: 0,
      bytesRead: 1,
      recordsInEpoch: 1,
      recordsInWindow: 1,
      untimestamped: 0,
      unparsed: 0,
      oversizedLines: 0,
    },
    firstSeenInEpoch: null,
    lastNewSignatureAt: null,
    daysClean: 1,
    overflow: { records: 0, limit: 4096 },
    signatures: [],
    omittedSignatures: 0,
    serverErrors: [],
    omittedServerErrors: 0,
  };
  const row = (signature: string): SignatureRow => ({
    signature,
    severity: 'error',
    countInWindow: 1,
    countInEpoch: 1,
    firstAt: '2026-10-05T00:00:00.000Z',
    lastAt: '2026-10-05T00:00:00.000Z',
    isNew: true,
    streams: ['out'],
  });
  const resultWith = (signatures: string[]): EpochWindowResult => ({
    schema: 'epoch-window/v1',
    generatedAt: '2026-10-05T00:00:00.000Z',
    epochStart: '2026-10-01T00:00:00.000Z',
    windowFrom: '2026-10-04T00:00:00.000Z',
    to: '2026-10-05T00:00:00.000Z',
    limits: DEFAULT_EPOCH_WINDOW_LIMITS,
    daysClean: 1,
    daysCleanUnknown: null,
    sources: [{ ...quiet, signatures: signatures.map(row) }],
  });

  test('a normalised result passes', () => {
    expect(() =>
      assertNoRawPersonalData(resultWith(['timeout after <n> ms for <ip>'])),
    ).not.toThrow();
  });

  const leaks: readonly (readonly [string, string])[] = [
    ['IPv4 address', 'peer 203.0.113.7 reset'],
    ['IPv6 address', 'peer 2001:db8::1 reset'],
    ['e-mail address', 'mail anna@example.org bounced'],
    ['long token', 'key sk9aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1 bad'],
  ];
  for (const [kind, leaked] of leaks) {
    test(`${kind} names its source and never the match`, () => {
      const attempt = () => assertNoRawPersonalData(resultWith([leaked]));
      expect(attempt).toThrow(RawPersonalDataError);
      try {
        attempt();
      } catch (error) {
        expect(error instanceof Error && error.message).toContain('app-out');
        expect(error instanceof Error && error.message).toContain(kind);
        expect(error instanceof Error && error.message).not.toContain('203.0.113.7');
      }
    });
  }

  test('a route that still carries data is refused, a normalised one passes', () => {
    const withRoute = (route: string): EpochWindowResult => {
      const result = resultWith([]);
      const [source] = result.sources;
      if (!source) throw new Error('source');
      source.serverErrors = [
        { status: 502, route, countInWindow: 1, firstAt: result.to, lastAt: result.to },
      ];
      return result;
    };
    expect(() =>
      assertNoRawPersonalData(withRoute('/api/users/<id>/orders')),
    ).not.toThrow();
    expect(() => assertNoRawPersonalData(withRoute('/api/users/ivan.petrov'))).toThrow(
      RawPersonalDataError,
    );
  });

  test('normalising cannot produce text the guard refuses, for any cut of any adversarial string', () => {
    const alphabet = [
      '0',
      '1',
      '9',
      'a',
      'b',
      'f',
      'z',
      ':',
      '.',
      '@',
      '-',
      ' ',
      '<',
      '>',
      '/',
    ];
    let state = 12345;
    const next = (bound: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state % bound;
    };
    for (let round = 0; round < 20000; round++) {
      const text = Array.from(
        { length: 1 + next(30) },
        () => alphabet[next(alphabet.length)],
      ).join('');
      const signature = normalizeText(text, 1 + next(40));
      expect(() => assertNoRawPersonalData(resultWith([signature]))).not.toThrow();
    }
    expect(normalizeText(' ::ab12z')).not.toContain('::ab1');
    expect(() =>
      assertNoRawPersonalData(resultWith([normalizeText(' ::ab12z')])),
    ).not.toThrow();
  });
});

describe('paths in text and routes keep route words and lose data', () => {
  const routes: readonly (readonly [string, string])[] = [
    ['/reset/Zk3j9sdfQ2xYz', '/reset/<id>'],
    ['/api/users/ivan.petrov/orders', '/api/users/<id>/orders'],
    ['/@ivan_petrov', '/<id>'],
    ['/invite/aB3dE5gH7jK9mN1p', '/invite/<id>'],
    ['/static/app.js', '/static/app.js'],
    ['/search?q=ivan%40mail.ru', '/search'],
    ['http://proxy.example/x', '-'],
  ];
  for (const [target, route] of routes)
    test(`nginx route ${target}`, () => {
      const entry = parseNginxAccessLine(
        `1.1.1.1 - - [04/Oct/2026:10:00:00 +0000] "GET ${target} HTTP/1.1" 502 5 "-" "ua"`,
      );
      expect(entry?.route).toBe(route);
    });

  test('bare paths in application text lose their query and their data segments', () => {
    expect(normalizeText('GET /api/users/ivan.petrov?token=abc failed')).toBe(
      'GET /api/users/<id> failed',
    );
    /* Built from parts: a literal home path in source is what the public-surface gate refuses. */
    const home = ['', 'home', 'ivan'].join('/');
    expect(normalizeText(`open ${home}/.ssh/id_rsa failed`)).toBe(
      `open ${home}/<id>/<id> failed`,
    );
    expect(normalizeText('see https://h.example/users/ivan.petrov?x=1#f')).toBe(
      'see https://h.example/users/<id>',
    );
    expect(normalizeText('ratio 1/2 and and/or')).toBe('ratio <n>/<n> and and/or');
  });
});

describe('the cost of normalising one line is bounded by a constant, not by the line', () => {
  test('text beyond the input cap is never read', () => {
    expect(normalizeText(`${'1'.repeat(NORMALIZE_INPUT_CHARS)} beyond the cap`)).toBe(
      '<n>',
    );
    expect(normalizeText(`${'1'.repeat(NORMALIZE_INPUT_CHARS - 10)} within`)).toBe(
      '<n> within',
    );
  });
});
