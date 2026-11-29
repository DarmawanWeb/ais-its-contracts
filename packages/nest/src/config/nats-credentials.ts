import { existsSync } from 'node:fs';

/**
 * How a service authenticates to NATS (spec §7; the accounts of
 * infra/nats/nats.conf): `none` (development bus), a user and password, a
 * token, a decentralized-JWT `.creds` file or an nkey seed.
 */
export type NatsAuthMethod =
  'none' | 'user_password' | 'token' | 'creds_file' | 'nkey';

/** The credentials resolved from the environment. */
export type NatsCredentials =
  | { readonly method: 'none' }
  | {
      readonly method: 'user_password';
      readonly user: string;
      readonly pass: string;
    }
  | { readonly method: 'token'; readonly token: string }
  | { readonly method: 'creds_file'; readonly file: string }
  | { readonly method: 'nkey'; readonly seed: string };

/** The NATS variables of the base configuration that carry credentials. */
export interface NatsCredentialsEnv {
  readonly NODE_ENV: string;
  readonly NATS_URL: readonly string[];
  readonly NATS_USER?: string | undefined;
  readonly NATS_PASSWORD?: string | undefined;
  readonly NATS_TOKEN?: string | undefined;
  readonly NATS_CREDS_FILE?: string | undefined;
  readonly NATS_NKEY_SEED?: string | undefined;
  readonly NATS_TLS_CA_FILE?: string | undefined;
  readonly NATS_ALLOW_ANONYMOUS?: boolean | undefined;
}

/** An invalid NATS variable. */
export interface NatsCredentialsIssue {
  readonly variable: string;
  readonly message: string;
}

/** Servers without credentials and the credentials to connect with. */
export interface ResolvedNatsCredentials {
  /** `NATS_URL` entries with any `user:password@` / `token@` removed. */
  readonly servers: readonly string[];
  readonly credentials: NatsCredentials;
  /** Problems of the variables; empty when the configuration is usable. */
  readonly issues: readonly NatsCredentialsIssue[];
  /**
   * Set in production when no credentials are configured and
   * `NATS_ALLOW_ANONYMOUS` is not `true`: logged as a warning at connect by
   * kit 0.3.x, refused by the next minor release.
   */
  readonly productionWarning: string | undefined;
}

/** Warning of a production configuration without NATS credentials. */
export const NATS_ANONYMOUS_PRODUCTION_WARNING =
  'NATS without credentials in production: whoever reaches the bus can read and forge every event. ' +
  'Set NATS_USER and NATS_PASSWORD, NATS_TOKEN, NATS_CREDS_FILE or NATS_NKEY_SEED (or user:password@ in NATS_URL); ' +
  'NATS_ALLOW_ANONYMOUS=true accepts a bus that is protected otherwise. The next minor release of the kit refuses to start without one of them';

/** Credentials of an explicit method (not `none`). */
type ExplicitCredentials = Exclude<NatsCredentials, { method: 'none' }>;

/** Userinfo of one server URL: `user:password@` or `token@`. */
type UrlCredentials =
  | { readonly method: 'user_password'; user: string; pass: string }
  | { readonly method: 'token'; token: string };

function decode(component: string): string {
  try {
    return decodeURIComponent(component);
  } catch {
    return component;
  }
}

/** Splits the userinfo off a server URL (the URL is kept verbatim without one). */
function splitServer(server: string): {
  readonly server: string;
  readonly credentials: UrlCredentials | undefined;
} {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return { server, credentials: undefined };
  }
  if (url.username === '' && url.password === '')
    return { server, credentials: undefined };
  const user = decode(url.username);
  const pass = url.password === '' ? undefined : decode(url.password);
  url.username = '';
  url.password = '';
  return {
    server: url.toString(),
    credentials:
      pass === undefined
        ? { method: 'token', token: user }
        : { method: 'user_password', user, pass },
  };
}

function sameCredentials(a: UrlCredentials, b: UrlCredentials): boolean {
  if (a.method === 'token' && b.method === 'token') return a.token === b.token;
  if (a.method === 'user_password' && b.method === 'user_password')
    return a.user === b.user && a.pass === b.pass;
  return false;
}

/** The variable names of each explicit method, for messages. */
const METHOD_VARIABLES = {
  user_password: 'NATS_USER/NATS_PASSWORD',
  token: 'NATS_TOKEN',
  creds_file: 'NATS_CREDS_FILE',
  nkey: 'NATS_NKEY_SEED',
} as const;

/**
 * Resolves the NATS credentials of a configuration: the explicit variables
 * (`NATS_USER` + `NATS_PASSWORD`, `NATS_TOKEN`, `NATS_CREDS_FILE`,
 * `NATS_NKEY_SEED`) or the userinfo of the `NATS_URL` entries, which nats.js
 * would otherwise ignore (it is stripped from the servers). Reports an issue
 * when more than one method is set, a user has no password (or a password no
 * user), the URLs carry different credentials or a file does not exist;
 * a production configuration without any (and without
 * `NATS_ALLOW_ANONYMOUS`) gets {@link NATS_ANONYMOUS_PRODUCTION_WARNING}.
 */
export function resolveNatsCredentials(
  env: NatsCredentialsEnv,
  fileExists: (path: string) => boolean = existsSync,
): ResolvedNatsCredentials {
  const issues: NatsCredentialsIssue[] = [];
  const parts = env.NATS_URL.map(splitServer);
  const servers = parts.map((part) => part.server);

  let fromUrl: UrlCredentials | undefined;
  for (const part of parts) {
    if (part.credentials === undefined) continue;
    if (fromUrl === undefined) fromUrl = part.credentials;
    else if (!sameCredentials(fromUrl, part.credentials)) {
      issues.push({
        variable: 'NATS_URL',
        message:
          'Every server URL with credentials must carry the same ones (or set NATS_USER/NATS_PASSWORD instead)',
      });
      break;
    }
  }

  if (env.NATS_PASSWORD !== undefined && env.NATS_USER === undefined)
    issues.push({
      variable: 'NATS_USER',
      message: 'Required with NATS_PASSWORD',
    });
  if (env.NATS_USER !== undefined && env.NATS_PASSWORD === undefined)
    issues.push({
      variable: 'NATS_PASSWORD',
      message: 'Required with NATS_USER',
    });

  const explicit: ExplicitCredentials[] = [];
  if (env.NATS_USER !== undefined && env.NATS_PASSWORD !== undefined)
    explicit.push({
      method: 'user_password',
      user: env.NATS_USER,
      pass: env.NATS_PASSWORD,
    });
  if (env.NATS_TOKEN !== undefined)
    explicit.push({ method: 'token', token: env.NATS_TOKEN });
  if (env.NATS_CREDS_FILE !== undefined)
    explicit.push({ method: 'creds_file', file: env.NATS_CREDS_FILE });
  if (env.NATS_NKEY_SEED !== undefined)
    explicit.push({ method: 'nkey', seed: env.NATS_NKEY_SEED });

  if (explicit.length > 1) {
    issues.push({
      variable: 'NATS_USER',
      message: `Set one NATS credential, not ${explicit
        .map((credentials) => METHOD_VARIABLES[credentials.method])
        .join(' and ')}`,
    });
  }
  const [first] = explicit;
  if (first !== undefined && fromUrl !== undefined) {
    issues.push({
      variable: 'NATS_URL',
      message: `Credentials in NATS_URL and in ${METHOD_VARIABLES[first.method]}: set them in one place`,
    });
  }

  for (const variable of ['NATS_CREDS_FILE', 'NATS_TLS_CA_FILE'] as const) {
    const file = env[variable];
    if (file !== undefined && !fileExists(file))
      issues.push({ variable, message: `File not found: ${file}` });
  }

  const credentials: NatsCredentials = first ?? fromUrl ?? { method: 'none' };
  const productionWarning =
    env.NODE_ENV === 'production' &&
    credentials.method === 'none' &&
    env.NATS_ALLOW_ANONYMOUS !== true
      ? NATS_ANONYMOUS_PRODUCTION_WARNING
      : undefined;
  return { servers, credentials, issues, productionWarning };
}
