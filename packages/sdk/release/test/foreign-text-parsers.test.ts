import { describe, expect, test } from 'bun:test';
import {
  isRetryableGhFailure,
  isTransientGhTransportError,
  parseGhHttpStatus,
  TRANSIENT_GH_STATUSES,
} from '../src/foreign-text/gh.ts';
import { parseNginxTestFailure } from '../src/foreign-text/nginx.ts';
import {
  formatNpmCommandOutput,
  parseNpmInstallFailure,
} from '../src/foreign-text/npm.ts';
import { parsePm2DeleteFailure } from '../src/foreign-text/pm2.ts';
import { parseSshFailure } from '../src/foreign-text/ssh.ts';
import {
  parseProperties,
  parsePropertyRecords,
  scalarProperty,
} from '../src/foreign-text/systemctl.ts';
import { parseSystemdAnalyzeVerify } from '../src/foreign-text/systemd-analyze.ts';

/*
 * One parser per foreign tool, each proved on the text the tool really prints (positive) and
 * on text that merely looks related (negative). A parser that said yes to everything would
 * pass the first half; the second half is what makes it a classifier.
 */

describe('ssh', () => {
  const POSITIVE: [string, ReturnType<typeof parseSshFailure>][] = [
    ['host-a: Permission denied (publickey,password).', 'authentication'],
    ['Host key verification failed.\r\n', 'host-key'],
    [
      '@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@\n',
      'host-key',
    ],
    ['ssh: Could not resolve hostname host-a: Name or service not known', 'unreachable'],
    ['ssh: connect to host host-a port 22: Connection refused', 'unreachable'],
    ['ssh: connect to host host-a port 22: No route to host', 'unreachable'],
    [
      'rsync: [sender] link_stat "/srv/origin/channels/stable.json" failed: No such file or directory (2)',
      'remote-path-missing',
    ],
    [
      'cat: /srv/origin/channels/stable.json: No such file or directory',
      'remote-path-missing',
    ],
  ];
  for (const [text, kind] of POSITIVE)
    test(`${kind}: ${text.slice(0, 48).replaceAll('\n', ' ')}`, () => {
      expect(parseSshFailure(text)).toBe(kind);
    });

  test('text that names no connection reason is not classified', () => {
    for (const text of [
      '',
      'rsync error: some files/attrs were not transferred (see previous errors) (code 23)',
      'Connection to host-a closed by remote host.',
      'Warning: Permanently added host-a (ED25519) to the list of known hosts.',
    ])
      expect(parseSshFailure(text)).toBeNull();
  });

  test('a refused key outranks a path message in the same output', () => {
    expect(
      parseSshFailure('Permission denied (publickey).\nNo such file or directory'),
    ).toBe('authentication');
  });
});

describe('pm2', () => {
  test('an unknown process or namespace is already stopped', () => {
    expect(
      parsePm2DeleteFailure('[PM2][ERROR] Process or Namespace service-a not found'),
    ).toBe('process-unknown');
    expect(parsePm2DeleteFailure("[PM2][ERROR] Process 4 doesn't exist")).toBe(
      'process-unknown',
    );
  });

  test('a real refusal is not mistaken for an unknown process', () => {
    for (const text of [
      '',
      '[PM2][ERROR] Permission denied, to give access to current user, add it to pm2 group',
      '[PM2][ERROR] Error: connect ECONNREFUSED /var/lib/pm2/rpc.sock',
      'Error: spawn pm2 ENOENT',
    ])
      expect(parsePm2DeleteFailure(text)).toBeNull();
  });
});

describe('gh', () => {
  test('reads the status of both shapes gh prints', () => {
    expect(parseGhHttpStatus('gh: Not Found (HTTP 404)')).toBe(404);
    expect(
      parseGhHttpStatus(
        'HTTP 502: Bad Gateway (https://api.github.com/repos/owner/repo/actions/runs/1)',
      ),
    ).toBe(502);
    expect(parseGhHttpStatus('HTTP 500 from api.github.com')).toBe(500);
  });

  test('a number that is not a status, or no number, names no status', () => {
    for (const text of [
      '',
      'workflow failed',
      'run 502 failed',
      'the build took 5000 ms',
      'HTTP/2 is not an error',
    ])
      expect(parseGhHttpStatus(text)).toBeNull();
  });

  test('transient means the provider hiccuped, not that the object is absent or forbidden', () => {
    for (const status of [429, 500, 502, 503, 504])
      expect(TRANSIENT_GH_STATUSES.has(status)).toBe(true);
    for (const status of [400, 401, 403, 404, 422])
      expect(TRANSIENT_GH_STATUSES.has(status)).toBe(false);
  });

  test('classifies status-less Go/gh network transport failures as retryable without matching permanent or HTTP errors', () => {
    const transientTransportSamples = [
      'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/47935164600": dial tcp 140.82.121.6:443: i/o timeout',
      'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/1": net/http: TLS handshake timeout',
      'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/1": read tcp 10.0.0.2:54321->140.82.121.6:443: read: connection reset by peer',
      'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/1": unexpected EOF',
      'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/1": EOF',
      'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/1": context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
      'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/1": dial tcp: lookup api.github.com: temporary failure in name resolution',
      'Get "https://api.github.com/repos/example-org/example-lib/actions/runs/1": dial tcp 140.82.121.5:443: connect: connection refused',
      'http2: client connection lost',
      'error connecting to api.github.com\ncheck your internet connection',
    ];
    for (const sample of transientTransportSamples) {
      expect(parseGhHttpStatus(sample), sample).toBeNull();
      expect(isTransientGhTransportError(sample), sample).toBe(true);
      expect(isRetryableGhFailure(sample), sample).toBe(true);
    }

    const nonTransientSamples = [
      '',
      'workflow failed',
      'To get started with GitHub CLI, please run:  gh auth login',
      'You are not logged into any GitHub hosts. To log in, run: gh auth login',
      'unknown flag: --nonexistent',
      'unknown command "bogus" for "gh"',
      'invalid argument "abc" for "--limit"',
      'Get "https://api.github.com/": tls: failed to verify certificate: x509: certificate signed by unknown authority',
      'Get "https://invalid.example/": dial tcp: lookup invalid.example: no such host',
      'EOF',
      'job timed out after 30 minutes',
      'gh: Bad credentials (HTTP 401)',
      'gh: Forbidden (HTTP 403): dial tcp 140.82.121.6:443: i/o timeout',
      'gh: Not Found (HTTP 404)',
    ];
    for (const sample of nonTransientSamples) {
      expect(isTransientGhTransportError(sample), sample).toBe(false);
      expect(isRetryableGhFailure(sample), sample).toBe(false);
    }

    expect(isTransientGhTransportError('HTTP 502: Bad Gateway')).toBe(false);
    expect(isRetryableGhFailure('HTTP 502: Bad Gateway')).toBe(true);
  });
});

describe('nginx', () => {
  test('names the file a diagnostic points into, not the entry file', () => {
    const output = [
      'nginx: [emerg] invalid parameter "x" in /etc/nginx/stitchdevkit-routes/app__primary.conf:6',
      'nginx: configuration file /etc/nginx/nginx.conf test failed',
    ].join('\n');
    expect(parseNginxTestFailure(output)).toEqual({
      files: ['/etc/nginx/stitchdevkit-routes/app__primary.conf'],
    });
  });

  test('keeps every diagnostic in order', () => {
    const output = [
      'nginx: [emerg] unknown directive "listn" in /etc/nginx/sites-enabled/a:3',
      'nginx: [emerg] "server" directive is not allowed here in /etc/nginx/sites-enabled/b:1',
    ].join('\n');
    expect(parseNginxTestFailure(output).files).toEqual([
      '/etc/nginx/sites-enabled/a',
      '/etc/nginx/sites-enabled/b',
    ]);
  });

  test('a passing test and a warning name no failing file', () => {
    expect(
      parseNginxTestFailure(
        'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: configuration file /etc/nginx/nginx.conf test is successful',
      ),
    ).toEqual({ files: [] });
    expect(
      parseNginxTestFailure(
        'nginx: [warn] conflicting server name "x" on 0.0.0.0:80, ignored',
      ),
    ).toEqual({ files: [] });
    expect(parseNginxTestFailure('')).toEqual({ files: [] });
  });
});

describe('systemd-analyze verify', () => {
  test('the refusals of systemd own parser are read as a rejection', () => {
    for (const text of [
      '/etc/systemd/system/service-a.service:7: Executable path is not absolute: bin/run',
      'service-a.service: Failed to parse service type, ignoring: forking-ish',
      'Failed to load unit file: bad unit file setting',
      'service-a.service: invalid argument for Restart=',
    ])
      expect(parseSystemdAnalyzeVerify(text), text).toBe('parser-rejected');
  });

  test('a clean run and a warning that leaves the unit loadable are not a rejection', () => {
    for (const text of [
      '',
      'service-a.service: Command bin/run is not executable: No such file or directory',
      'Unit dependency-a.service not found, ignoring dependency',
    ])
      expect(parseSystemdAnalyzeVerify(text), text).toBeNull();
  });
});

describe('systemctl show', () => {
  const unit = [
    'Id=service-a.service',
    'LoadState=loaded',
    'ActiveState=active',
    'ExecStart={ path=/bin/a ; argv[]=/bin/a --x ; }',
    'ExecStart={ path=/bin/b ; argv[]=/bin/b ; }',
    'Description=a = b',
  ].join('\n');

  test('keeps every value of a repeated property and the whole value after the first =', () => {
    const properties = parseProperties(unit);
    expect(properties.get('ExecStart')).toHaveLength(2);
    expect(scalarProperty(properties, 'LoadState')).toBe('loaded');
    expect(scalarProperty(properties, 'Description')).toBe('a = b');
  });

  test('a repeated or missing property has no scalar value', () => {
    const properties = parseProperties(unit);
    expect(scalarProperty(properties, 'ExecStart')).toBeUndefined();
    expect(scalarProperty(properties, 'MainPID')).toBeUndefined();
  });

  test('lines that are not properties are skipped', () => {
    expect(parseProperties('=novalue\nnoequals\n\nLoadState=not-found').size).toBe(1);
  });

  test('records are the blank-line separated blocks', () => {
    const records = parsePropertyRecords(
      'Id=a.service\nLoadState=loaded\n\nId=b.service\n',
    );
    expect(records.map((record) => scalarProperty(record, 'Id'))).toEqual([
      'a.service',
      'b.service',
    ]);
  });
});

describe('npm install failure parser', () => {
  test('classifies exact subject ETARGET across npm 11 and legacy npm formats', () => {
    const npm11 = [
      'npm error code ETARGET',
      'npm error notarget No matching version found for @example/client@0.32.1.',
      'npm error notarget In most cases you or one of your dependencies are requesting',
    ].join('\n');
    expect(
      parseNpmInstallFailure(npm11, ['example-pkg@1.2.0', '@example/client@0.32.1']),
    ).toEqual({
      kind: 'subject-etarget',
      targetSpec: '@example/client@0.32.1',
    });

    const legacy = [
      'npm ERR! code ETARGET',
      'npm ERR! notarget No matching version found for example-pkg@1.2.0',
    ].join('\n');
    expect(parseNpmInstallFailure(legacy, ['example-pkg@1.2.0'])).toEqual({
      kind: 'subject-etarget',
      targetSpec: 'example-pkg@1.2.0',
    });
  });

  test('distinguishes foreign, substring-similar and prerelease ETARGET from requested subjects', () => {
    for (const badSpec of [
      'other-example-pkg@1.2.0',
      'example-pkg@1.2.0-rc.1',
      'transitive-dep@9.0.0',
    ]) {
      const text = `npm error code ETARGET\nnpm error notarget No matching version found for ${badSpec}.`;
      expect(parseNpmInstallFailure(text, ['example-pkg@1.2.0'])).toEqual({
        kind: 'foreign-etarget',
        targetSpec: badSpec,
      });
    }
  });

  test('leaves non-ETARGET errors unclassified and trims diagnostic output safely', () => {
    expect(
      parseNpmInstallFailure('npm error code E403\nnpm error 403 Forbidden', [
        'example-pkg@1.2.0',
      ]),
    ).toEqual({ kind: 'other', targetSpec: null });
    expect(parseNpmInstallFailure('', ['example-pkg@1.2.0'])).toEqual({
      kind: 'other',
      targetSpec: null,
    });
    expect(formatNpmCommandOutput('', '')).toBe('no output');
    expect(formatNpmCommandOutput('out-line', 'err-line')).toBe('err-line\nout-line');
  });
});
