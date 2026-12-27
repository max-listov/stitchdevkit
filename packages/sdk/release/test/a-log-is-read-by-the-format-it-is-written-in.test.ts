import { expect, test } from 'bun:test';
import { effectiveNginxLogFormats } from '../src/node/nginx/nginx-effective-logging.ts';
import {
  NGINX_COMBINED_FORMAT,
  nginxLineReader,
} from '../src/node/route-logs/nginx-log-format.ts';

const NOTHING = {
  at: null,
  status: null,
  method: null,
  path: null,
  host: null,
  requestId: null,
  agent: null,
  durationMs: null,
};

test('a combined line says when, what and by whom, and leaves the target as it was asked for', () => {
  const read = nginxLineReader(NGINX_COMBINED_FORMAT);
  expect(
    read(
      '192.0.2.1 - - [19/Dec/2026:11:59:20 +0400] "GET /items?key=one HTTP/1.1" 200 512 "-" "a \\x22quoted\\x22 agent \\xD0\\x96"',
    ),
  ).toEqual({
    ...NOTHING,
    at: '2026-12-19T07:59:20.000Z',
    status: 200,
    method: 'GET',
    path: '/items?key=one',
    agent: 'a "quoted" agent Ж',
  });
  /* What is not a request has no method, and the line still counts by its status. */
  expect(
    read('192.0.2.1 - - [19/Dec/2026:11:59:20 +0000] "\\x16\\x03\\x01" 400 0 "-" "-"'),
  ).toEqual({ ...NOTHING, at: '2026-12-19T11:59:20.000Z', status: 400 });
});

test('the keys of a JSON format are of no matter, only where the format puts its variables', () => {
  const [format] = [
    ...effectiveNginxLogFormats(
      `http { log_format site escape=json '{"timestamp":"$time_iso8601",' '"rid":"$request_id",'
        '"verb":"$request_method","code":$status,"took":$request_time,"site":"\${host}",'
        '"asked":"$request_uri","upstream":"$upstream_response_time"}'; }`,
    ),
  ].flatMap(([name, text]) => (name === 'site' ? [text] : []));
  const read = nginxLineReader(format ?? '');
  expect(
    read(
      '{"timestamp":"2026-12-19T11:59:10+00:00","rid":"r1","verb":"POST","code":201,"took":0.042,"site":"shop.example.com","asked":"/a\\"b\\\\","upstream":"0.010, 0.020"}',
    ),
  ).toEqual({
    ...NOTHING,
    at: '2026-12-19T11:59:10.000Z',
    status: 201,
    method: 'POST',
    path: '/a"b\\',
    host: 'shop.example.com',
    requestId: 'r1',
    durationMs: 42,
  });
});

test('several upstreams, a moment in seconds and a format of its own are read by their places', () => {
  const read = nginxLineReader(
    '$msec $upstream_response_time $status $request_time $host',
  );
  expect(read('1766145550.123 0.010, 0.020 : 0.005 502 1.500 shop.example.com')).toEqual({
    ...NOTHING,
    at: '2025-12-19T11:59:10.123Z',
    status: 502,
    host: 'shop.example.com',
    durationMs: 1_500,
  });
  expect(read('1766145550.123 - 200 0.001 -')).toMatchObject({ status: 200, host: null });
});

test('a line the format could not have written is no line, however long it is', () => {
  const read = nginxLineReader(NGINX_COMBINED_FORMAT);
  for (const line of [
    '',
    '{"status":200}',
    '192.0.2.1 - - [19/Dec/2026:11:59:20 +0000] "GET /',
  ])
    expect(read(line)).toBeNull();
  expect(nginxLineReader('no variable')('no variable')).toBeNull();
  const from = performance.now();
  expect(read(`192.0.2.1 - - [${'" '.repeat(200_000)}`)).toBeNull();
  expect(performance.now() - from).toBeLessThan(1_000);
});

test('a site before the address, braces around a variable and a last value that holds the separator are read', () => {
  const site = nginxLineReader(
    '$host $remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent',
  );
  expect(
    site(
      'www.shop.example.test 203.0.113.7 - - [26/Dec/2026:15:50:00 +0400] "GET /v1/orders?token=1 HTTP/1.1" 502 12',
    ),
  ).toEqual({
    ...NOTHING,
    at: '2026-12-26T11:50:00.000Z',
    status: 502,
    method: 'GET',
    path: '/v1/orders?token=1',
    host: 'www.shop.example.test',
  });
  /* A connection that broke off has asked for nothing, and `-` is how nginx writes a value it does not have. */
  expect(site('- 203.0.113.7 - - [26/Dec/2026:15:50:00 +0400] "" 400 0')).toEqual({
    ...NOTHING,
    at: '2026-12-26T11:50:00.000Z',
    status: 400,
  });

  const named = nginxLineReader(
    '{"when":"$time_iso8601","verb":"$request_method","where":"$uri","code":$status,"took":$request_time}',
  );
  expect(
    named(
      '{"when":"2026-12-26T15:50:00+04:00","verb":"POST","where":"/raw","code":500,"took":0.042}',
    ),
  ).toMatchObject({ status: 500, method: 'POST', path: '/raw', durationMs: 42 });

  const piped = nginxLineReader('${msec}|$status|$request_uri|$http_user_agent');
  expect(piped('1798285800.123|404|/a b?x=1|probe/1.0 (x|y)')).toEqual({
    ...NOTHING,
    at: '2026-12-26T11:50:00.123Z',
    status: 404,
    path: '/a b?x=1',
    agent: 'probe/1.0 (x|y)',
  });
});
