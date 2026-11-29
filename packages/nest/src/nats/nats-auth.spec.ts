import { nkeys } from '@nats-io/transport-node';
import { describe, expect, it } from 'vitest';

import type { NatsCredentialsEnv } from '../config/nats-credentials.js';
import { natsAuthMethodLabel, natsConnectionSettings } from './nats-auth.js';

const USER = nkeys.createUser();
const SEED = new TextDecoder().decode(USER.getSeed());

const CREDS = `-----BEGIN NATS USER JWT-----
eyJ0eXAiOiJKV1QiLCJhbGciOiJlZDI1NTE5LW5rZXkifQ.e30.c2lnbmF0dXJl
------END NATS USER JWT------

-----BEGIN USER NKEY SEED-----
${SEED}
------END USER NKEY SEED------
`;

function settings(
  env: Partial<NatsCredentialsEnv>,
  read = () => new Uint8Array(),
) {
  return natsConnectionSettings(
    { NODE_ENV: 'development', NATS_URL: ['nats://nats:4222'], ...env },
    read,
  );
}

describe('natsConnectionSettings', () => {
  it('passes the servers alone without credentials', () => {
    expect(settings({})).toEqual({
      options: { servers: ['nats://nats:4222'] },
      method: 'none',
      warning: undefined,
    });
  });

  it('passes user/pass from the variables or the URL userinfo, never in the URL', () => {
    expect(
      settings({ NATS_USER: 'fleet', NATS_PASSWORD: 's3cret' }).options,
    ).toEqual({ servers: ['nats://nats:4222'], user: 'fleet', pass: 's3cret' });
    const fromUrl = settings({ NATS_URL: ['nats://fleet:s3cret@nats:4222'] });
    expect(fromUrl.options).toEqual({
      servers: ['nats://nats:4222'],
      user: 'fleet',
      pass: 's3cret',
    });
    expect(JSON.stringify(fromUrl.options.servers)).not.toContain('s3cret');
    expect(fromUrl.method).toBe('user_password');
  });

  it('passes a token', () => {
    expect(settings({ NATS_TOKEN: 't0ken' }).options).toEqual({
      servers: ['nats://nats:4222'],
      token: 't0ken',
    });
  });

  it('builds an authenticator that reads the creds file on every connect', () => {
    let reads = 0;
    const result = settings({ NATS_CREDS_FILE: '/run/fleet.creds' }, () => {
      reads += 1;
      return new TextEncoder().encode(CREDS);
    });
    expect(result.method).toBe('creds_file');
    const authenticator = result.options.authenticator;
    expect(typeof authenticator).toBe('function');
    expect(reads).toBe(0);
    const authenticate = authenticator as (nonce?: string) => unknown;
    const auth = authenticate('nonce');
    const readsPerAuth = reads;
    expect(readsPerAuth).toBeGreaterThan(0);
    authenticate('nonce-2');
    expect(reads).toBe(2 * readsPerAuth);
    expect(auth).toMatchObject({
      jwt: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJlZDI1NTE5LW5rZXkifQ.e30.c2lnbmF0dXJl',
      nkey: USER.getPublicKey(),
    });
  });

  it('builds an nkey authenticator from the seed', () => {
    const result = settings({ NATS_NKEY_SEED: SEED });
    expect(result.method).toBe('nkey');
    const auth = (result.options.authenticator as (nonce?: string) => unknown)(
      'nonce',
    );
    expect(auth).toMatchObject({ nkey: USER.getPublicKey() });
  });

  it('requires TLS for tls:// URLs and trusts NATS_TLS_CA_FILE', () => {
    expect(settings({ NATS_URL: ['tls://nats:4222'] }).options.tls).toEqual({});
    expect(
      settings({
        NATS_URL: ['tls://nats:4222'],
        NATS_TLS_CA_FILE: '/etc/ca.crt',
      }).options.tls,
    ).toEqual({ caFile: '/etc/ca.crt' });
    expect(settings({}).options).not.toHaveProperty('tls');
  });

  it('carries the production warning and names the method for the log line', () => {
    expect(settings({ NODE_ENV: 'production' }).warning).toMatch(
      /^NATS without credentials in production/,
    );
    expect(natsAuthMethodLabel('none')).toBe('without credentials');
    expect(natsAuthMethodLabel('user_password')).toBe('as a user (password)');
  });
});
