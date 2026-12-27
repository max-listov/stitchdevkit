import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import type { NetworkInterfaceInfo } from 'node:os';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  certbotArguments,
  certbotRefusal,
  removeCertificate,
} from '../src/node/address/certbot.ts';
import {
  judgeDomainGrant,
  withdrawDomainGrants,
  writeDomainGrant,
} from '../src/node/address/domain-grant.ts';
import {
  issueSiteAddress,
  type SiteAddressNode,
} from '../src/node/address/issue-address.ts';
import { publicAddresses } from '../src/node/address/public-addresses.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../src/node/route/driver.ts';

const tempRoot = temporaryRoots();
const identity = {
  schemaVersion: 1,
  projectId: 'landing',
  deploymentId: 'primary',
  environment: 'production',
} as const;
const domain = 'landing.apps.example.invalid';
const INCLUDE_ROOT = '/etc/nginx/stitchdevkit-routes';

/** nginx that answers the challenges as the fragment before it says, and remembers every change. */
function nginx(input: { foreign?: string; refuses?: string } = {}) {
  const files = new Map<string, string>();
  const calls: string[] = [];
  const driver: NginxFragmentDriver = {
    readFragment: async (file) => files.get(file) ?? null,
    writeFragment: async (file, contents) => {
      calls.push('write');
      files.set(file, contents);
    },
    removeFragment: async (file) => {
      calls.push('remove');
      files.delete(file);
    },
    effectiveConfig: async () => ({
      status: 'ok',
      text: `# configuration file /etc/nginx/nginx.conf:\nhttp { }\n${input.foreign ?? ''}`,
    }),
    test: async () =>
      input.refuses && files.size > 0
        ? { ok: false, message: input.refuses }
        : { ok: true },
    reload: async () => {
      calls.push('reload');
    },
  };
  return { files, calls, driver };
}

async function pageOf(web: ReturnType<typeof nginx>, url: string) {
  const root = /root ([^;]+);/.exec([...web.files.values()].join(''))?.[1];
  if (root === undefined) throw new Error('connection refused');
  const file = path.join(root, new URL(url).pathname);
  return { status: 200, text: await readFile(file, 'utf8') };
}

async function place(input: {
  zones?: string[];
  web?: ReturnType<typeof nginx>;
  node?: Partial<SiteAddressNode>;
  policies?: NonNullable<SiteAddressNode['ownership']['domainPolicies']>;
}) {
  const stateRoot = await tempRoot('devkit-site-address-');
  const web = input.web ?? nginx();
  const asked: string[] = [];
  let certificate: string | null = null;
  const node: SiteAddressNode = {
    ownership: {
      includeRoot: INCLUDE_ROOT,
      exposureAddresses: { public: '0.0.0.0' },
      ...(input.policies ? { domainPolicies: input.policies } : {}),
    },
    driver: web.driver,
    lock: (action) => action(),
    stateRoot,
    profileFile: '/etc/stitchdevkit/profile.json',
    zones: input.zones ?? ['apps.example.invalid'],
    publicAddresses: ['203.0.113.7'],
    /* The page is read from the directory the running server of the check names, as nginx would. */
    read: (url) => pageOf(web, url),
    resolves: async () => true,
    certificates: {
      read: async () =>
        certificate === null
          ? { status: 'missing' }
          : { status: 'ok', notAfter: '2099-01-01T00:00:00.000Z' },
      covers: async (_file, name) => certificate === name,
    },
    issue: async (request) => {
      asked.push(`issue ${request.name}`);
      certificate = domain;
      return { status: 'issued' };
    },
    grant: async () => {
      asked.push('grant');
    },
    ...input.node,
  };
  const ask = () => issueSiteAddress({ identity, domains: [domain], node });
  return { ask, asked, web, stateRoot };
}

describe('a site gets its name from the node', () => {
  test('a free name in an open zone gets a certificate, and a second call keeps it', async () => {
    const { ask, asked, web, stateRoot } = await place({});
    expect(await ask()).toMatchObject({ status: 'ready', certificate: 'issued' });
    /* The profile is written last: a certificate that was refused leaves the node as it was. */
    expect(asked).toEqual([`issue ${domain}`, 'grant']);
    expect(web.calls).toEqual(['write', 'reload', 'remove', 'reload']);
    expect(web.files.size).toBe(0);
    expect(
      await readdir(path.join(stateRoot, 'acme-challenges/.well-known/acme-challenge')),
    ).toEqual([]);

    expect(await ask()).toMatchObject({ status: 'ready', certificate: 'kept' });
    expect(web.calls).toHaveLength(4);
  });

  test('a name outside the zones is refused before nginx is touched', async () => {
    const { ask, asked, web } = await place({ zones: ['example.com'] });
    const answer = await ask();
    expect(answer).toMatchObject({
      status: 'refused',
      code: 'site-address-domain-refused',
      nextStep: expect.stringContaining(
        `devkit settings site-zones --value '["example.com","${domain}"]'`,
      ),
    });
    expect([...asked, ...web.calls]).toEqual([]);
  });

  test('a name that does not lead here is answered with the record to add', async () => {
    const web = nginx();
    const { ask, asked } = await place({
      web,
      node: {
        read: () => Promise.resolve({ status: 200, text: 'parked' }),
      },
    });
    expect(await ask()).toMatchObject({
      code: 'site-address-dns-waits',
      records: [{ name: domain, type: 'A', value: '203.0.113.7' }],
      reason: expect.stringContaining('another server answers, with HTTP 200'),
    });
    expect(asked).toEqual([]);
    expect(web.files.size).toBe(0);
  });

  test('silence decides nothing on a machine that cannot open its own address', async () => {
    const web = nginx();
    const silent: SiteAddressNode['read'] = async () => {
      throw new Error('timed out');
    };
    const behind = await place({ web, node: { read: silent, publicAddresses: [] } });
    expect(await behind.ask()).toMatchObject({ status: 'ready' });
    const unnamed = await place({
      web,
      node: { read: silent, publicAddresses: [], resolves: async () => false },
    });
    expect(await unnamed.ask()).toMatchObject({
      code: 'site-address-dns-waits',
      records: [],
    });
  });

  test('every refusal after the check leaves nginx without the server of the check', async () => {
    const refused = await place({
      node: { issue: async () => ({ status: 'refused', detail: 'too many requests' }) },
    });
    expect(await refused.ask()).toMatchObject({
      code: 'site-address-certificate-refused',
      reason: expect.stringContaining('too many requests'),
    });
    const absent = await place({ node: { issue: async () => ({ status: 'missing' }) } });
    expect(await absent.ask()).toMatchObject({ code: 'site-address-certbot-missing' });
    const broken = await place({ web: nginx({ refuses: 'unknown directive' }) });
    await expect(broken.ask()).rejects.toThrow(
      'site-address-nginx-refused: unknown directive',
    );
    for (const { web, asked } of [refused, absent, broken]) {
      expect(web.files.size).toBe(0);
      expect(asked).toEqual([]);
    }
  });

  test('a server somebody wrote for the name is left to its owner', async () => {
    const file = '/etc/nginx/sites-enabled/landing';
    const { ask, web } = await place({
      web: nginx({
        foreign: `# configuration file ${file}:\nserver { listen 80; server_name ${domain}; }\n`,
      }),
    });
    expect(await ask()).toMatchObject({
      code: 'site-address-served-by-hand',
      reason: expect.stringContaining(file),
    });
    expect(web.calls).toEqual([]);
  });

  test('a grant that names no place for challenges could not be renewed, and is refused', async () => {
    const policy = NodeRouteDomainPolicySchema.parse({ identity, domains: [domain] });
    const without = await place({ policies: [policy], zones: [] });
    expect(await without.ask()).toMatchObject({
      code: 'site-address-domain-refused',
      nextStep: expect.stringContaining('"acme": {"root": '),
    });
    const root = await tempRoot('devkit-site-challenges-');
    const complete = await place({
      policies: [
        NodeRouteDomainPolicySchema.parse({
          ...policy,
          acme: { root, match: 'prefer-prefix' },
        }),
      ],
      zones: [],
    });
    expect(await complete.ask()).toMatchObject({ status: 'ready' });
    expect(complete.asked).toEqual([`issue ${domain}`]);
  });
});

describe('the grant of a name', () => {
  test('a name of another deployment is not free in an open zone', () => {
    const other = NodeRouteDomainPolicySchema.parse({
      identity: { ...identity, projectId: 'shop' },
      domains: [domain],
    });
    const judge = (domains: string[]) =>
      judgeDomainGrant({
        identity,
        domains,
        domainPolicies: [other],
        zones: ['apps.example.invalid'],
      }).status;
    expect(judge([domain])).toBe('refused');
    expect(judge(['new.apps.example.invalid'])).toBe('open');
    /* The end of a name is not a zone: the dot before it is part of the question. */
    expect(judge(['myapps.example.invalid'])).toBe('refused');
  });

  test('a site that adds a name keeps the ones it has when their zone is closed', () => {
    const own = NodeRouteDomainPolicySchema.parse({ identity, domains: [domain] });
    const judge = (domains: string[], zones: string[]) =>
      judgeDomainGrant({ identity, domains, domainPolicies: [own], zones }).status;
    expect(judge([domain, 'landing.example.com'], ['example.com'])).toBe('open');
    expect(judge([domain, 'landing.example.com'], [])).toBe('refused');
  });

  async function profileOf(domainPolicies: unknown[] = []) {
    const root = await tempRoot('devkit-site-grant-');
    const stateRoot = path.join(root, 'state');
    await mkdir(stateRoot);
    const profileFile = path.join(root, 'profile.json');
    const document = {
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node',
      environment: 'production',
      stateRoot,
      routes: {
        includeRoot: INCLUDE_ROOT,
        exposureAddresses: { public: '0.0.0.0' },
        domainPolicies,
      },
    };
    await writeFile(profileFile, JSON.stringify(document));
    const node = { identity, profileFile, stateRoot };
    return {
      node,
      document,
      grant: (...domains: string[]) =>
        writeDomainGrant({ ...node, domains, zones: ['apps.example.invalid'] }),
      written: async (): Promise<unknown> =>
        JSON.parse(await readFile(profileFile, 'utf8')),
    };
  }

  test('the profile gains one entry and keeps every other line', async () => {
    const { node, document, grant, written } = await profileOf();
    await grant(domain);
    await grant(domain);
    expect(await written()).toEqual({
      ...document,
      routes: {
        ...document.routes,
        domainPolicies: [
          {
            identity,
            domains: [domain],
            redirectHttpToHttps: true,
            acme: {
              root: path.join(node.stateRoot, 'acme-challenges'),
              match: 'prefer-prefix',
            },
          },
        ],
      },
    });
  });

  test('a site that leaves gives its name back, and what the owner wrote stays', async () => {
    const byOwner = {
      identity,
      domains: ['*.example.com'],
      acme: { root: '/var/www/challenges' },
    };
    const { node, document, grant, written } = await profileOf([byOwner]);
    await grant(domain);
    const removed: string[] = [];
    const leave = () =>
      withdrawDomainGrants({
        ...node,
        removeCertificate: async ({ name }) => {
          removed.push(name);
        },
      });
    /* A certificate that could not go leaves the grant, so the step can be repeated. */
    await expect(
      withdrawDomainGrants({
        ...node,
        removeCertificate: async () => {
          throw new Error('certbot is busy');
        },
      }),
    ).rejects.toThrow('certbot is busy');
    await leave();
    await leave();
    expect(removed).toEqual([domain]);
    expect(await written()).toEqual(document);
  });

  test('a site that adds a name keeps the certificate both grants have', async () => {
    const other = `z.${domain}`;
    const { node, grant, written } = await profileOf();
    await grant(domain);
    await grant(domain, other);
    const removed: string[] = [];
    await withdrawDomainGrants({
      ...node,
      keep: [[other, domain]],
      removeCertificate: async ({ name }) => {
        removed.push(name);
      },
    });
    expect(removed).toEqual([]);
    expect(await written()).toMatchObject({
      routes: { domainPolicies: [{ domains: [domain, other] }] },
    });
  });
});

test('certbot forgets only a certificate the node asked for', async () => {
  const renewalRoot = await tempRoot('devkit-site-renewal-');
  const root = '/var/lib/node/acme-challenges';
  const renewal = (place: string) =>
    `[renewalparams]\nauthenticator = webroot\nwebroot_path = ${place},\n`;
  await writeFile(path.join(renewalRoot, 'ours.conf'), renewal(root));
  await writeFile(path.join(renewalRoot, 'theirs.conf'), renewal(`${root}-of-others`));
  const asked: string[] = [];
  const remove = (name: string, exitCode = 0) =>
    removeCertificate({
      name,
      root,
      renewalRoot,
      capture: async ({ args }) => {
        asked.push(args.join(' '));
        return {
          exitCode,
          stdout: '',
          stderr: exitCode === 0 ? '' : 'another is running',
        };
      },
    });
  for (const name of ['ours', 'theirs', 'gone']) await remove(name);
  expect(asked).toEqual(['delete --non-interactive --cert-name ours']);
  await expect(remove('ours', 1)).rejects.toThrow(
    'site-certificate-not-removed: certbot kept ours: another is running',
  );
});

test('certbot keeps the reload of nginx with the certificate it renews', () => {
  const args = certbotArguments({
    name: domain,
    domains: [domain, `www.${domain}`],
    root: '/var/lib/node/acme-challenges',
    nginx: '/usr/sbin/nginx',
  });
  expect(args[args.indexOf('--deploy-hook') + 1]).toBe('/usr/sbin/nginx -s reload');
  expect(args.filter((_, index) => args[index - 1] === '--domain')).toEqual([
    domain,
    `www.${domain}`,
  ]);
  expect(
    certbotRefusal(
      'Saving debug log to /var/log/letsencrypt/letsencrypt.log\n  Detail: no valid A records\nAsk for help or search',
    ),
  ).toBe('Detail: no valid A records');
});

test('a record names only an address the internet can open', () => {
  const address = (
    address: string,
    family: 'IPv4' | 'IPv6',
    internal = false,
  ): NetworkInterfaceInfo => {
    const rest = { address, internal, netmask: '', mac: '', cidr: null };
    return family === 'IPv6' ? { ...rest, family, scopeid: 0 } : { ...rest, family };
  };
  const interfaces = {
    lo: [address('127.0.0.1', 'IPv4', true)],
    eth0: [address('203.0.113.7', 'IPv4'), address('2001:db8::7', 'IPv6')],
    private: [address('10.0.0.4', 'IPv4'), address('100.80.1.2', 'IPv4')],
    link: [address('fe80::1', 'IPv6')],
  };
  expect(publicAddresses('0.0.0.0', interfaces)).toEqual(['203.0.113.7']);
  expect(publicAddresses('[::]', interfaces)).toEqual(['2001:db8::7']);
  expect(publicAddresses('192.168.1.5', interfaces)).toEqual([]);
  expect(publicAddresses('203.0.113.9', interfaces)).toEqual(['203.0.113.9']);
});
