import { describe, expect, it } from 'vitest';

import {
  baseConfigSchema,
  ConfigValidationError,
  loadConfig,
} from './define-config.js';
import {
  NATS_ANONYMOUS_PRODUCTION_WARNING,
  type NatsCredentialsEnv,
  resolveNatsCredentials,
} from './nats-credentials.js';

const SEED = `SU${'A'.repeat(56)}`; // shape only: not decoded here
const exists = () => true;

function resolve(env: Partial<NatsCredentialsEnv>) {
  return resolveNatsCredentials(
    { NODE_ENV: 'development', NATS_URL: ['nats://nats:4222'], ...env },
    exists,
  );
}

describe('resolveNatsCredentials', () => {
  it('connects without credentials by default (development bus)', () => {
    expect(resolve({})).toEqual({
      servers: ['nats://nats:4222'],
      credentials: { method: 'none' },
      issues: [],
      productionWarning: undefined,
    });
  });

  it('takes user and password, token, creds file or nkey seed from the variables', () => {
    expect(
      resolve({ NATS_USER: 'fleet', NATS_PASSWORD: 's3cret' }).credentials,
    ).toEqual({ method: 'user_password', user: 'fleet', pass: 's3cret' });
    expect(resolve({ NATS_TOKEN: 't0ken' }).credentials).toEqual({
      method: 'token',
      token: 't0ken',
    });
    expect(
      resolve({ NATS_CREDS_FILE: '/var/run/nats/fleet.creds' }).credentials,
    ).toEqual({ method: 'creds_file', file: '/var/run/nats/fleet.creds' });
    expect(resolve({ NATS_NKEY_SEED: SEED }).credentials).toEqual({
      method: 'nkey',
      seed: SEED,
    });
  });

  it('strips user:password@ and token@ from the URLs and uses them (nats.js ignores them)', () => {
    const userInUrl = resolve({
      NATS_URL: [
        'nats://fleet:p%40ss@nats-0:4222',
        'nats://fleet:p%40ss@nats-1:4222',
      ],
    });
    expect(userInUrl.servers).toEqual([
      'nats://nats-0:4222',
      'nats://nats-1:4222',
    ]);
    expect(userInUrl.credentials).toEqual({
      method: 'user_password',
      user: 'fleet',
      pass: 'p@ss',
    });
    expect(userInUrl.issues).toEqual([]);

    const tokenInUrl = resolve({ NATS_URL: ['tls://t0ken@nats:4222'] });
    expect(tokenInUrl.servers).toEqual(['tls://nats:4222']);
    expect(tokenInUrl.credentials).toEqual({ method: 'token', token: 't0ken' });

    // URLs without userinfo are kept verbatim.
    expect(
      resolve({ NATS_URL: ['nats://a:4222', 'ws://b:8080/ws'] }).servers,
    ).toEqual(['nats://a:4222', 'ws://b:8080/ws']);
  });

  it('reports conflicting or incomplete credentials', () => {
    const variables = (env: Partial<NatsCredentialsEnv>) =>
      resolve(env).issues.map((issue) => issue.variable);
    expect(variables({ NATS_PASSWORD: 'x' })).toEqual(['NATS_USER']);
    expect(variables({ NATS_USER: 'fleet' })).toEqual(['NATS_PASSWORD']);
    expect(variables({ NATS_TOKEN: 't', NATS_NKEY_SEED: SEED })).toEqual([
      'NATS_USER',
    ]);
    expect(
      resolve({ NATS_TOKEN: 't', NATS_NKEY_SEED: SEED }).issues[0]?.message,
    ).toBe('Set one NATS credential, not NATS_TOKEN and NATS_NKEY_SEED');
    expect(
      variables({ NATS_URL: ['nats://a:b@nats:4222'], NATS_TOKEN: 't' }),
    ).toEqual(['NATS_URL']);
    expect(
      variables({
        NATS_URL: ['nats://a:b@nats-0:4222', 'nats://a:c@nats-1:4222'],
      }),
    ).toEqual(['NATS_URL']);
  });

  it('reports files that do not exist', () => {
    const result = resolveNatsCredentials(
      {
        NODE_ENV: 'development',
        NATS_URL: ['tls://nats:4222'],
        NATS_CREDS_FILE: '/missing/fleet.creds',
        NATS_TLS_CA_FILE: '/missing/ca.crt',
      },
      () => false,
    );
    expect(result.issues).toEqual([
      {
        variable: 'NATS_CREDS_FILE',
        message: 'File not found: /missing/fleet.creds',
      },
      {
        variable: 'NATS_TLS_CA_FILE',
        message: 'File not found: /missing/ca.crt',
      },
    ]);
  });

  it('warns about a production bus without credentials unless NATS_ALLOW_ANONYMOUS', () => {
    expect(resolve({ NODE_ENV: 'production' }).productionWarning).toBe(
      NATS_ANONYMOUS_PRODUCTION_WARNING,
    );
    expect(
      resolve({ NODE_ENV: 'production', NATS_ALLOW_ANONYMOUS: true })
        .productionWarning,
    ).toBeUndefined();
    expect(
      resolve({ NODE_ENV: 'production', NATS_TOKEN: 'a-production-token' })
        .productionWarning,
    ).toBeUndefined();
    expect(resolve({ NODE_ENV: 'test' }).productionWarning).toBeUndefined();
  });
});

describe('NATS credentials in the base configuration', () => {
  const silent = { output: null } as const;

  it('parses the credential variables and keeps production without them bootable', () => {
    const config = loadConfig(baseConfigSchema, {
      ...silent,
      env: {
        SERVICE_NAME: 'fleet',
        NATS_URL: 'tls://nats:4222',
        NATS_USER: 'fleet',
        NATS_PASSWORD: 's3cret',
        NATS_ALLOW_ANONYMOUS: 'false',
      },
    });
    expect(config).toMatchObject({
      NATS_USER: 'fleet',
      NATS_PASSWORD: 's3cret',
      NATS_ALLOW_ANONYMOUS: false,
    });
    expect(
      loadConfig(baseConfigSchema, {
        ...silent,
        env: {
          SERVICE_NAME: 'fleet',
          NODE_ENV: 'production',
          INTERNAL_TOKEN: 'a-long-production-secret',
        },
      }).NATS_ALLOW_ANONYMOUS,
    ).toBe(false);
  });

  it('refuses incomplete or conflicting credentials and malformed seeds, without printing them', () => {
    let printed = '';
    const output = {
      write: (chunk: string) => {
        printed += chunk;
        return true;
      },
    };
    expect(() =>
      loadConfig(baseConfigSchema, {
        output,
        env: {
          SERVICE_NAME: 'fleet',
          NATS_PASSWORD: 'super-secret-password',
          NATS_TOKEN: 'super-secret-token',
          NATS_NKEY_SEED: 'not-a-seed',
        },
      }),
    ).toThrow(ConfigValidationError);
    expect(printed).toContain('- NATS_USER: Required with NATS_PASSWORD');
    expect(printed).toContain('- NATS_NKEY_SEED:');
    expect(printed).not.toContain('super-secret');
  });
});
