import { readFileSync } from 'node:fs';

import {
  type Authenticator,
  credsAuthenticator,
  nkeyAuthenticator,
  type NodeConnectionOptions,
} from '@nats-io/transport-node';

import {
  type NatsAuthMethod,
  type NatsCredentialsEnv,
  resolveNatsCredentials,
} from '../config/nats-credentials.js';

/** The connection options of `connect()` that carry servers, credentials and TLS. */
export type NatsAuthOptions = Pick<
  NodeConnectionOptions,
  'servers' | 'user' | 'pass' | 'token' | 'authenticator' | 'tls'
>;

/** {@link NatsAuthOptions} and the method, for the connection log line. */
export interface NatsConnectionSettings {
  readonly options: NatsAuthOptions;
  readonly method: NatsAuthMethod;
  /** Production without credentials (see `resolveNatsCredentials`). */
  readonly warning: string | undefined;
}

/** Reads a credentials file (tests replace it). */
export type ReadNatsFile = (path: string) => Uint8Array;

const readFile: ReadNatsFile = (path) => readFileSync(path);

/**
 * Builds the server list, credentials and TLS options of `connect()` from
 * the configuration: userinfo is stripped from the `NATS_URL` entries (nats.js
 * ignores it) and passed as `user`/`pass` or `token`; `NATS_CREDS_FILE` is
 * read on every (re)connect, so a rotated file is picked up; TLS is required
 * for `tls://` URLs and whenever `NATS_TLS_CA_FILE` names the CA bundle.
 *
 * The configuration was validated by `defineConfig` (see
 * `resolveNatsCredentials`); remaining issues are not repeated here.
 */
export function natsConnectionSettings(
  config: NatsCredentialsEnv,
  read: ReadNatsFile = readFile,
): NatsConnectionSettings {
  const { servers, credentials, productionWarning } = resolveNatsCredentials(
    config,
    () => true,
  );
  const warning = productionWarning;
  const tlsUrl = servers.some((server) => server.startsWith('tls://'));
  const caFile = config.NATS_TLS_CA_FILE;
  const options: NatsAuthOptions = {
    servers: [...servers],
    ...(caFile !== undefined ? { tls: { caFile } } : tlsUrl ? { tls: {} } : {}),
  };
  switch (credentials.method) {
    case 'none':
      return { options, method: 'none', warning };
    case 'user_password':
      return {
        options: { ...options, user: credentials.user, pass: credentials.pass },
        method: 'user_password',
        warning,
      };
    case 'token':
      return {
        options: { ...options, token: credentials.token },
        method: 'token',
        warning,
      };
    case 'creds_file': {
      const file = credentials.file;
      const authenticator: Authenticator = credsAuthenticator(() => read(file));
      return {
        options: { ...options, authenticator },
        method: 'creds_file',
        warning,
      };
    }
    case 'nkey': {
      const seed = new TextEncoder().encode(credentials.seed);
      return {
        options: { ...options, authenticator: nkeyAuthenticator(seed) },
        method: 'nkey',
        warning,
      };
    }
  }
}

/** Human-readable name of an authentication method (log lines). */
export function natsAuthMethodLabel(method: NatsAuthMethod): string {
  switch (method) {
    case 'none':
      return 'without credentials';
    case 'user_password':
      return 'as a user (password)';
    case 'token':
      return 'with a token';
    case 'creds_file':
      return 'with a credentials file (JWT)';
    case 'nkey':
      return 'with an nkey';
  }
}
