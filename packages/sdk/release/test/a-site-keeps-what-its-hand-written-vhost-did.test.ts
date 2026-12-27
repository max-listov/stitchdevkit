import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { NodeRouteLoggingOwnershipSchema } from '../src/contract/route-logging.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import {
  includedFromEffective,
  nginxConfigurationPrefix,
  predecessorLosses,
  readPredecessor,
} from '../src/node/route/predecessor-parity.ts';
import {
  inspectStaticSiteHost,
  type SiteRouteSurface,
} from '../src/static-site/static-site-host-readiness.ts';
import { boundStaticSiteRelease } from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'landing',
  deploymentId: 'primary',
  environment: 'production',
};
const GUARD = 'if ($request_uri ~* "^/(wp-|\\.env)") { return 444; }';

/*
 * A vhost of the shape a certbot-managed site keeps by hand: the guard against scanners with its
 * own logs, the site's access and error logs, an index, its not-found page, an include of error
 * pages, IPv6 listeners, certbot's TLS options and dhparam, the clean-address redirects and the
 * cache of hashed assets, and on :80 certbot's `if ($host …)` redirect with a log of its own.
 * Nothing of a real node: names under `.invalid`, snippets under generic names.
 */
const vhost = (root: string) => `server {
    include ${root}/snippets/probe-guard.conf;
    server_name landing.invalid www.landing.invalid;
    include ${root}/snippets/error-pages.conf;
    access_log /var/log/nginx/landing.access.log;
    error_log /var/log/nginx/landing.error.log;
    root /srv/landing-releases/current;
    index index.html;
    error_page 404 /404.html;
    location = /404.html { internal; }
    gzip on;
    gzip_types text/css application/javascript;
    location = /index.html { return 301 /; }
    location ~ ^(?<clean_path>/.+)\\.html$ { return 301 $clean_path; }
    location /_astro/ { expires 1y; add_header Cache-Control "public, immutable"; }
    location = / { try_files /index.html =404; add_header Cache-Control "no-cache"; }
    location / { try_files $uri $uri/index.html =404; add_header Cache-Control "no-cache"; }
    listen [::]:443 ssl ipv6only=on;
    listen 443 ssl;
    ssl_certificate /etc/letsencrypt/live/landing.invalid/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/landing.invalid/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;
}
server {
    include ${root}/snippets/probe-guard.conf;
    if ($host = www.landing.invalid) { return 301 https://$host$request_uri; }
    if ($host = landing.invalid) { return 301 https://$host$request_uri; }
    server_name landing.invalid www.landing.invalid;
    access_log /var/log/nginx/landing-redirect.access.log;
    listen 80;
    listen [::]:80;
    return 404;
}
`;

async function node(root: string) {
  const file = path.join(root, 'sites/landing.conf');
  await mkdir(path.dirname(file), { recursive: true });
  const text = vhost(root);
  await writeFile(file, text);
  const sections: Record<string, string> = {
    '/etc/nginx/nginx.conf': `http { include ${file}; }\n`,
    [file]: text,
    [`${root}/snippets/probe-guard.conf`]: `${GUARD}\naccess_log /var/log/nginx/probes.log probe_json;\n`,
    [`${root}/snippets/error-pages.conf`]: 'error_page 502 /502.html;\n',
    '/etc/letsencrypt/options-ssl-nginx.conf':
      'ssl_session_cache shared:le_nginx_SSL:10m;\nssl_protocols TLSv1.2 TLSv1.3;\n',
    [`${root}/snippets/node-guard.conf`]: `${GUARD}\n`,
  };
  const effective = Object.entries(sections)
    .map(([name, contents]) => `# configuration file ${name}:\n${contents}`)
    .join('');
  return { file, text, effective, sha256: await fileSha256(file) };
}

const serving = {
  root: 'dist',
  cleanUrls: true,
  immutablePrefixes: ['/_astro/'],
  notFoundPage: '404.html',
};

test('everything the hand-written vhost did is a field of the grant or a named loss', async () => {
  const root = await tempRoot('devkit-predecessor-');
  const { file, text, effective } = await node(root);
  const included = includedFromEffective(effective);
  const reading = readPredecessor({
    file,
    contents: text,
    domains: ['landing.invalid', 'www.landing.invalid'],
    serving,
    included,
    nodeSecuritySnippet: included(`${root}/snippets/node-guard.conf`),
    configurationPrefix: '/etc/nginx',
  });
  expect(reading).toEqual({
    proposed: {
      redirectHttpToHttps: true,
      additionalListenAddresses: ['[::]'],
      http2: false,
      serverIncludes: [`${root}/snippets/error-pages.conf`],
      tlsIncludes: ['/etc/letsencrypt/options-ssl-nginx.conf'],
      sslDhparamFile: '/etc/letsencrypt/ssl-dhparams.pem',
    },
    scannerGuard: true,
    ownLogs: true,
    uncarried: [],
  });
  /* A grant of the identity, the names and the predecessor alone keeps none of it. */
  const bare = NodeRouteDomainPolicySchema.parse({
    identity,
    domains: ['landing.invalid', 'www.landing.invalid'],
  });
  expect(
    predecessorLosses({
      reading,
      grant: bare,
      routeLogging: false,
      bindAddress: '0.0.0.0',
    }),
  ).toEqual([
    'the redirect of http to https (redirectHttpToHttps)',
    'the listener on [::] (additionalListenAddresses)',
    'include /etc/letsencrypt/options-ssl-nginx.conf (tlsIncludes)',
    'ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem (sslDhparamFile)',
    `include ${root}/snippets/error-pages.conf (serverIncludes)`,
    "the node's guard against scanners and its logs (route.logging in the declaration)",
    'the access and error logs of the vhost (route.logging in the declaration)',
  ]);
  /* The entry first-host prints, and the route's logging, keep everything. */
  const kept = NodeRouteDomainPolicySchema.parse({
    identity,
    domains: ['landing.invalid', 'www.landing.invalid'],
    redirectHttpToHttps: true,
    additionalListenAddresses: ['[::]'],
    tlsIncludes: ['/etc/letsencrypt/options-ssl-nginx.conf'],
    sslDhparamFile: '/etc/letsencrypt/ssl-dhparams.pem',
    serverIncludes: [`${root}/snippets/error-pages.conf`],
  });
  expect(
    predecessorLosses({
      reading,
      grant: kept,
      routeLogging: true,
      bindAddress: '0.0.0.0',
    }),
  ).toEqual([]);
  /* The address the node listens on itself is no loss. */
  expect(
    predecessorLosses({ reading, grant: kept, routeLogging: true, bindAddress: '[::]' }),
  ).toEqual([]);
  expect(
    predecessorLosses({
      reading,
      grant: { ...kept, additionalListenAddresses: [] },
      routeLogging: true,
      bindAddress: '[::]',
    }),
  ).toEqual([]);
  /* A directive no field carries is a loss until the grant accepts it by its text. */
  const extra = readPredecessor({
    file,
    contents: text.replace('gzip on;', 'gzip on;\n    add_header X-Frame-Options DENY;'),
    domains: ['landing.invalid'],
    serving,
    included,
    nodeSecuritySnippet: included(`${root}/snippets/node-guard.conf`),
    configurationPrefix: '/etc/nginx',
  });
  expect(
    predecessorLosses({
      reading: extra,
      grant: kept,
      routeLogging: true,
      bindAddress: null,
    }),
  ).toEqual([
    'add_header X-Frame-Options DENY — no field carries it; predecessor.acceptedLosses: ["add_header X-Frame-Options DENY"] takes it as lost, once every DevKit that reads this node\'s profile is 0.270.0 or newer',
  ]);
  const accepting = NodeRouteDomainPolicySchema.parse({
    ...kept,
    predecessor: {
      file,
      sha256: 'a'.repeat(64),
      acceptedLosses: ['add_header X-Frame-Options DENY'],
    },
  });
  expect(
    predecessorLosses({
      reading: extra,
      grant: accepting,
      routeLogging: true,
      bindAddress: null,
    }),
  ).toEqual([]);
});

/* A relative path is nginx's own: resolved against the directory its main file lies in. */
test('a relative include and dhparam are read where the node keeps its configuration', () => {
  const effective =
    '# configuration file /usr/local/etc/nginx/nginx.conf:\nhttp { include sites/landing.conf; }\n' +
    '# configuration file /usr/local/etc/nginx/tls.conf:\nssl_protocols TLSv1.3;\n';
  expect(nginxConfigurationPrefix(effective)).toBe('/usr/local/etc/nginx');
  expect(nginxConfigurationPrefix(null)).toBe('/etc/nginx');
  const reading = readPredecessor({
    file: '/usr/local/etc/nginx/sites/landing.conf',
    contents:
      'server { server_name landing.invalid; listen 443 ssl; include tls.conf; ssl_dhparam dhparam.pem; }\n',
    domains: ['landing.invalid'],
    serving,
    included: includedFromEffective(effective),
    nodeSecuritySnippet: null,
    configurationPrefix: nginxConfigurationPrefix(effective),
  });
  expect(reading.proposed.tlsIncludes).toEqual(['/usr/local/etc/nginx/tls.conf']);
  expect(reading.proposed.sslDhparamFile).toBe('/usr/local/etc/nginx/dhparam.pem');
});

function site(runtimeRoot: string, logging: boolean) {
  return boundStaticSiteRelease({
    site: {
      id: 'landing',
      inputs: ['src/**'],
      scripts: { build: 'build' },
      gate: { schemaVersion: 1, commands: ['bun run check'] },
      serving,
      route: {
        tls: {
          owner: 'external',
          certificateFile: '/etc/letsencrypt/live/landing.invalid/fullchain.pem',
          keyFile: '/etc/letsencrypt/live/landing.invalid/privkey.pem',
        },
        ...(logging
          ? {
              logging: {
                owner: 'node-owned',
                ordinary: { errorLevel: 'warn' },
                security: 'node-owned',
              },
            }
          : {}),
      },
      verification: { domain: 'landing.invalid', pages: ['/'] },
    },
    project: {
      branch: 'main',
      sshHost: 'node.invalid',
      runtimeRoot,
    },
  });
}

test('first-host names every loss of the takeover and the route logging a node that owns it asks for', async () => {
  const root = await tempRoot('devkit-predecessor-first-host-');
  const runtimeRoot = path.join(root, 'srv/landing');
  await mkdir(runtimeRoot, { recursive: true });
  await git(root, 'init', '--bare', '--initial-branch=main', `${runtimeRoot}/repo.git`);
  const { file, effective, sha256 } = await node(root);
  const logging = NodeRouteLoggingOwnershipSchema.parse({
    schema: 'node-route-logging-owner/v1',
    nodeId: 'node-example',
    logRoot: '/var/log/example-routes',
    securitySnippetFile: `${root}/snippets/node-guard.conf`,
    securitySnippetSha256: createHash('sha256').update(GUARD).digest('hex'),
    securityAccessFile: '/var/log/example-security.log',
    accessFormat: 'combined',
    securityFormat: 'combined',
    retentionSeconds: 864000,
    maxGenerations: 16,
    maxBytes: 268435456,
    writerUid: 0,
    writerGid: 0,
  });
  const ask = (grant: Record<string, unknown>, withLogging: boolean, owned = true) =>
    inspectStaticSiteHost({
      project: site(runtimeRoot, withLogging).project,
      domains: ['landing.invalid', 'www.landing.invalid'],
      profileFile: path.join(root, 'profile.json'),
      surface: {
        ownership: {
          includeRoot: path.join(root, 'stitchdevkit-routes'),
          exposureAddresses: { public: '0.0.0.0' },
          ...(owned ? { logging } : {}),
          domainPolicies: [
            NodeRouteDomainPolicySchema.parse({
              identity,
              domains: ['landing.invalid', 'www.landing.invalid'],
              predecessor: { file, sha256 },
              ...grant,
            }),
          ],
        },
        driver: { effectiveConfig: async () => ({ status: 'ok', text: effective }) },
      } satisfies SiteRouteSurface,
    });
  const status = (readiness: Awaited<ReturnType<typeof ask>>, id: string) =>
    readiness.checks.find((check) => check.id === id);

  const bare = await ask({}, false);
  expect(status(bare, 'domain-grant')?.status).toBe('conflicting');
  expect(status(bare, 'domain-grant')?.detail).toContain(
    'the redirect of http to https (redirectHttpToHttps)',
  );
  /* The entry to write keeps everything, and nothing of a proxy. */
  const entry = status(bare, 'domain-grant')?.remediation ?? '';
  expect(entry).toContain('"redirectHttpToHttps": true');
  expect(entry).toContain('"/etc/letsencrypt/options-ssl-nginx.conf"');
  expect(entry).toContain('"sslDhparamFile": "/etc/letsencrypt/ssl-dhparams.pem"');
  expect(entry).toContain('error-pages.conf');
  expect(entry).not.toContain('forwardedFor');
  expect(entry).not.toContain('proxyPolicies');
  expect(status(bare, 'route-logging')?.status).toBe('missing');

  const kept = await ask(
    {
      redirectHttpToHttps: true,
      additionalListenAddresses: ['[::]'],
      tlsIncludes: ['/etc/letsencrypt/options-ssl-nginx.conf'],
      sslDhparamFile: '/etc/letsencrypt/ssl-dhparams.pem',
      serverIncludes: [`${root}/snippets/error-pages.conf`],
    },
    true,
  );
  expect(status(kept, 'domain-grant')?.status).toBe('ready');
  expect(status(kept, 'route-logging')?.status).toBe('ready');
  /* A node that owns no route logs does not ask a site for them. */
  const unowned = await ask({}, false, false);
  expect(status(unowned, 'route-logging')?.status).toBe('ready');
});
