import { afterEach, describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { releaseRedactionValues } from '../src/engine/run/stage-runner.ts';
import { deactivateStageLog, StageLog } from '../src/engine/stage-log.ts';
import {
  StageLogRedaction,
  selectStageLogRedactionValues,
} from '../src/engine/stage-log-redaction.ts';
import { StageLogEntrySchema } from '../src/release/log-artifact-contract.ts';
import { createReleaseFixture } from './project-fixture.ts';

afterEach(() => {
  deactivateStageLog();
});

const tempRoot = temporaryRoots();

describe('stage log redaction value selection', () => {
  test('redacts real secrets and URL passwords while preserving systemd unit names matching non-secret env values', async () => {
    const fixture = await createReleaseFixture();
    const appSlug = 'sample-app';
    const sessionSecret = 'session-secret-canary-9876';
    const declaredOpaqueSecret = 'opaque-declared-secret-4321';
    const botToken = '123456789:AAHsyntheticBotTokenValue12345';
    const apiKey = 'sk-proj-syntheticApiKeyValue987654';
    const encodedDbPass = 'db%21Pass99';
    const decodedDbPass = 'db!Pass99';
    const dbUrl = [
      'postgres://',
      appSlug,
      ':',
      encodedDbPass,
      '@127.0.0.1:5432/',
      appSlug,
    ].join('');
    const redisPass = 'redisPass8844';
    const redisUrl = ['redis://:', redisPass, '@127.0.0.1:6379/0'].join('');
    const sentryDsn = 'https://syntheticDsnKey123@o123.ingest.example.com/456';
    const pgPassword = 'pg-password-canary-5555';
    const smtpPass = 'smtp-pass-canary-6666';
    const bearerToken = 'bearer-token-canary-7777';

    await writeFile(
      fixture.environmentFile,
      [
        `APP_SLUG=${appSlug}`,
        `APP_NAME=${appSlug}`,
        `NEXT_PUBLIC_APP_NAME=${appSlug}`,
        `NEXT_PUBLIC_SITE_URL=https://${appSlug}.example.com`,
        `APP_URL=https://${appSlug}.example.com`,
        `BETTER_AUTH_URL=https://${appSlug}.example.com`,
        `PGDATABASE=${appSlug}`,
        `PGUSER=${appSlug}`,
        `DB_NAME=${appSlug}`,
        `TOKEN_ISSUER=${appSlug}`,
        `JWT_KEY_ID=${appSlug}`,
        `CACHE_KEY_PREFIX=${appSlug}`,
        `BRAND_SLUG=${appSlug}`,
        'NODE_ENV=production',
        'PORT=4010',
        'ENABLE_METRICS=true',
        `DATABASE_URL=${dbUrl}`,
        `REDIS_URL=${redisUrl}`,
        `SENTRY_DSN=${sentryDsn}`,
        `SESSION_SECRET=${sessionSecret}`,
        `OPAQUE_SIGNING_SALT=${declaredOpaqueSecret}`,
        `TELEGRAM_BOT_TOKEN=${botToken}`,
        `OPENAI_API_KEY=${apiKey}`,
        `PGPASSWORD=${pgPassword}`,
        `SMTP_PASS=${smtpPass}`,
        `UNDECLARED_AUTH_VALUE="Bearer ${bearerToken}"`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: {
        ...fixture.options.project,
        id: appSlug,
        environmentNames: {
          required: ['OPAQUE_SIGNING_SALT', 'DATABASE_URL'],
          ports: ['PORT'],
          database: ['DATABASE_URL'],
        },
        processes: fixture.options.project.processes.map((process) => ({
          ...process,
          environment: {
            ...(process.environment ?? {}),
            NODE_ENV: 'production',
            APP_SLUG: appSlug,
          },
        })),
      },
      nodeIssuedDatabase: {
        DIRECT_URL: 'postgres://example-user:example-password@127.0.0.1:5432/sample-app',
      },
    });

    const secrets = await releaseRedactionValues(options, createReleaseLayout(options));

    // Negative control: non-secret values must not enter the redaction list.
    expect(secrets).not.toContain(appSlug);
    expect(secrets).not.toContain('production');
    expect(secrets).not.toContain('4010');
    expect(secrets).not.toContain('true');
    expect(secrets).not.toContain(`https://${appSlug}.example.com`);

    // Positive control: real secrets, declared env.secret, and DB credentials stay redacted.
    expect(secrets).toContain(sessionSecret);
    expect(secrets).toContain(declaredOpaqueSecret);
    expect(secrets).toContain(botToken);
    expect(secrets).toContain(apiKey);
    expect(secrets).toContain(dbUrl);
    expect(secrets).toContain(encodedDbPass);
    expect(secrets).toContain(decodedDbPass);
    expect(secrets).toContain(redisUrl);
    expect(secrets).toContain(redisPass);
    expect(secrets).toContain(sentryDsn);
    expect(secrets).toContain(pgPassword);
    expect(secrets).toContain(smtpPass);
    expect(secrets).toContain(bearerToken);
    expect(secrets).toContain(
      'postgres://example-user:example-password@127.0.0.1:5432/sample-app',
    );
    expect(secrets).toContain('example-password');

    const root = await tempRoot('stage-log-redaction-');
    const logPath = path.join(root, 'attempt.log.jsonl');
    const log = new StageLog(logPath, secrets);

    log.stageStarted('activate', 'Activate services', 1);
    const stopCmd = log.commandStarted(`systemctl stop ${appSlug}-backend.service`);
    log.commandFinished(stopCmd, 0);
    const startCmd = log.commandStarted(`systemctl start -- ${appSlug}-backend.service`);
    log.output(
      startCmd,
      [
        `started ${appSlug}-backend.service with NODE_ENV=production`,
        `leaked db=${dbUrl} raw=${decodedDbPass} direct=example-password`,
        `leaked secrets=${sessionSecret} ${declaredOpaqueSecret} ${botToken} ${apiKey}`,
        `leaked creds=${redisPass} ${pgPassword} ${smtpPass} ${bearerToken} ${sentryDsn}`,
        '',
      ].join('\n'),
    );
    log.commandFinished(startCmd, 0);
    const frontendCmd = log.commandStarted(
      `systemctl reset-failed -- ${appSlug}-frontend.service`,
    );
    log.commandFinished(frontendCmd, 0);
    log.stageFinished('activate', 100);
    await log.flush();

    const rawLog = await readFile(logPath, 'utf8');
    const entries = rawLog
      .trim()
      .split('\n')
      .map((line) => StageLogEntrySchema.parse(JSON.parse(line)));

    // Negative control: systemd unit names and non-secret values stay intact in activate logs.
    const commandStarts = entries
      .filter((entry) => entry.type === 'command-start')
      .map((entry) => entry.text);
    expect(commandStarts).toEqual([
      `systemctl stop ${appSlug}-backend.service`,
      `systemctl start -- ${appSlug}-backend.service`,
      `systemctl reset-failed -- ${appSlug}-frontend.service`,
    ]);
    expect(rawLog).not.toContain('[redacted]-backend.service');
    expect(rawLog).not.toContain('[redacted]-frontend.service');

    const outputEntry = entries.find((entry) => entry.type === 'output');
    expect(outputEntry?.text).toContain(
      `started ${appSlug}-backend.service with NODE_ENV=production`,
    );

    // Positive control: zero real secret material survives in the persisted JSONL log.
    for (const secret of [
      dbUrl,
      encodedDbPass,
      decodedDbPass,
      'example-password',
      sessionSecret,
      declaredOpaqueSecret,
      botToken,
      apiKey,
      redisPass,
      pgPassword,
      smtpPass,
      bearerToken,
      sentryDsn,
    ]) {
      expect(rawLog).not.toContain(secret);
    }
    expect(outputEntry?.text).toContain(
      'leaked db=[redacted] raw=[redacted] direct=[redacted]',
    );
  });

  test('classifies public prefixes, metadata suffixes, key qualifiers, and secret value shapes accurately', () => {
    const pemKey = [
      '-----BEGIN PRIVATE KEY-----',
      'synthetic-private-key-body-123456',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.syntheticSignature987654';
    const awsKeyId = 'AKIAIOSFODNN7EXAMPLE';

    const selected = selectStageLogRedactionValues({
      environment: {
        // Non-secret keys that must stay unredacted even when carrying identifiers
        NEXT_PUBLIC_POSTHOG_KEY: 'sample-app',
        VITE_APP_SLUG: 'sample-app',
        PUBLIC_SITE_NAME: 'sample-app',
        VAPID_PUBLIC_KEY: 'public-vapid-key-value',
        STRIPE_PUBLISHABLE_KEY: 'pk_live_publishable_value',
        TURNSTILE_SITE_KEY: 'turnstile-site-key-value',
        PROJECT_KEY: 'sample-app',
        CACHE_KEY: 'sample-app',
        API_KEY_HEADER: 'x-sample-app-key',
        TOKEN_TTL: '3600',
        AUTH_TOKEN_URL: 'https://auth.example.com/token',
        PROFILE_URL: 'https://sample-app.example.com/@member',
        PWD: '/var/lib/sample-app',
        PLAIN_DECLARED_KEY: 'sample-app-plain',
        // Secret keys and secret-shaped values that must be redacted
        TURNSTILE_SECRET_KEY: 'turnstile-secret-value',
        APP_KEY: 'app-encryption-key-value',
        PRIVATE_KEY_BASE64: 'base64-private-key-value',
        BASIC_AUTH: 'basic-auth-secret-value',
        DB_PWD: 'db-pwd-secret-value',
        CUSTOM_PEM: pemKey,
        CUSTOM_JWT: jwt,
        AWS_ACCESS_KEY_ID: awsKeyId,
        DATABASE_URL: 'postgres:///sample-app',
        // Trivial literals must not be redacted even under secret-like keys
        DEV_SECRET_FLAG: 'true',
        TEST_TOKEN_MODE: 'production',
        SHORT_KEY: 'abc',
      },
      declaredSecrets: ['NEXT_PUBLIC_POSTHOG_KEY', 'APP_SLUG', 'DECLARED_CUSTOM'],
      declaredPlainNames: ['PLAIN_DECLARED_KEY'],
    });

    const redaction = new StageLogRedaction(selected);

    // Non-secret identifiers and public keys remain untouched
    expect(redaction.redact('systemctl start -- sample-app-backend.service')).toBe(
      'systemctl start -- sample-app-backend.service',
    );
    expect(
      redaction.redact('vapid=public-vapid-key-value site=turnstile-site-key-value'),
    ).toBe('vapid=public-vapid-key-value site=turnstile-site-key-value');
    expect(
      redaction.redact(
        'url=https://sample-app.example.com/@member cwd=/var/lib/sample-app',
      ),
    ).toBe('url=https://sample-app.example.com/@member cwd=/var/lib/sample-app');
    expect(redaction.redact('plain=sample-app-plain ok=true env=production')).toBe(
      'plain=sample-app-plain ok=true env=production',
    );

    // Real secrets and connection strings are redacted
    expect(redaction.redact('turnstile=turnstile-secret-value')).toBe(
      'turnstile=[redacted]',
    );
    expect(redaction.redact('appKey=app-encryption-key-value')).toBe('appKey=[redacted]');
    expect(redaction.redact('b64=base64-private-key-value')).toBe('b64=[redacted]');
    expect(redaction.redact('basic=basic-auth-secret-value')).toBe('basic=[redacted]');
    expect(redaction.redact('pwd=db-pwd-secret-value')).toBe('pwd=[redacted]');
    expect(redaction.redact(`pem=${pemKey}`)).toBe('pem=[redacted]');
    expect(redaction.redact(`jwt=${jwt}`)).toBe('jwt=[redacted]');
    expect(redaction.redact(`aws=${awsKeyId}`)).toBe('aws=[redacted]');
    expect(redaction.redact('socket=postgres:///sample-app')).toBe('socket=[redacted]');
  });

  test('declaredSecrecy from declaration v2 overrides name heuristics while preserving value-shape redaction and undeclared fallback', () => {
    const githubToken = 'ghp_1234567890abcdefghij123456';
    const dbUrl = ['postgres://', 'user', ':', 'urlPass9911', '@127.0.0.1:5432/app'].join(
      '',
    );
    const selected = selectStageLogRedactionValues({
      environment: {
        SESSION_SIGNING: 'opaque-signing-9988',
        HOST: 'secret-host-value-7766',
        NEXT_PUBLIC_WIDGET_KEY: 'public-widget-key-5544',
        CUSTOM_API_KEY: 'nonsecret-api-key-3322',
        LEAKED_SHAPE: githubToken,
        LEAKED_URL: dbUrl,
        UNDECLARED_TOKEN: 'undeclared-token-1100',
      },
      declaredSecrecy: new Map([
        ['SESSION_SIGNING', true],
        ['HOST', true],
        ['NEXT_PUBLIC_WIDGET_KEY', false],
        ['CUSTOM_API_KEY', false],
        ['LEAKED_SHAPE', false],
        ['LEAKED_URL', false],
      ]),
      declaredSecrets: ['NEXT_PUBLIC_WIDGET_KEY', 'CUSTOM_API_KEY'],
    });
    expect(selected).toContain('opaque-signing-9988');
    expect(selected).toContain('secret-host-value-7766');
    expect(selected).not.toContain('public-widget-key-5544');
    expect(selected).not.toContain('nonsecret-api-key-3322');
    expect(selected).toContain(githubToken);
    expect(selected).toContain(dbUrl);
    expect(selected).toContain('urlPass9911');
    expect(selected).toContain('undeclared-token-1100');
  });
});
