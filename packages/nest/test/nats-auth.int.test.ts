import { Logger } from '@nestjs/common';
import { nkeys } from '@nats-io/transport-node';
import {
  GenericContainer,
  type StartedTestContainer,
  Wait,
} from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { baseConfigSchema } from '../src/config/index.js';
import { NatsClient } from '../src/nats/index.js';
import { createTestConfig, TEST_IMAGES } from '../src/testing/index.js';

/**
 * A NATS server that only accepts authenticated clients (the production shape
 * of infra/nats/nats.conf): the kit must pass the credentials of the
 * configuration, wherever they are set, and never connect anonymously.
 */
describe('NatsClient authentication', () => {
  const user = nkeys.createUser();
  const seed = new TextDecoder().decode(user.getSeed());
  let container: StartedTestContainer;
  let hostPort: string;
  const clients: NatsClient[] = [];

  beforeAll(async () => {
    container = await new GenericContainer(TEST_IMAGES.nats)
      .withLabels({ 'org.ais-its.test': 'nats-auth' })
      .withCopyContentToContainer([
        {
          content: [
            'port: 4222',
            'max_payload: 4MB',
            'jetstream { store_dir: /tmp/jetstream }',
            'authorization {',
            '  users: [',
            '    { user: fleet, password: "s3cr@t" }',
            `    { nkey: ${user.getPublicKey()} }`,
            '  ]',
            '}',
          ].join('\n'),
          target: '/etc/nats/auth.conf',
        },
      ])
      .withCommand(['-c', '/etc/nats/auth.conf'])
      .withExposedPorts(4222)
      .withWaitStrategy(Wait.forLogMessage(/Server is ready/))
      .start();
    hostPort = `${container.getHost()}:${container.getMappedPort(4222)}`;
  });

  afterAll(async () => {
    for (const client of clients.splice(0))
      await client.onApplicationShutdown();
    await container.stop();
  });

  function client(env: Record<string, string>): NatsClient {
    const created = new NatsClient(
      createTestConfig(baseConfigSchema, {
        SERVICE_NAME: 'nats-auth-test',
        ...env,
      }),
      { connectTimeoutMs: 1500 },
    );
    clients.push(created);
    return created;
  }

  async function roundTrip(nats: NatsClient): Promise<void> {
    const { connection } = await nats.ready();
    const subscription = connection.subscribe('nats-auth-test.ping', {
      max: 1,
    });
    connection.publish('nats-auth-test.ping', 'pong');
    for await (const message of subscription) {
      expect(message.string()).toBe('pong');
    }
  }

  it('authenticates with NATS_USER and NATS_PASSWORD', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    await roundTrip(
      client({
        NATS_URL: `nats://${hostPort}`,
        NATS_USER: 'fleet',
        NATS_PASSWORD: 's3cr@t',
      }),
    );
    expect(log.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringMatching(/^Connected to NATS .+ as a user \(password\)$/),
    );
    log.mockRestore();
  });

  it('authenticates with user:password@ in NATS_URL (stripped before connecting)', async () => {
    await roundTrip(client({ NATS_URL: `nats://fleet:s3cr%40t@${hostPort}` }));
  });

  it('authenticates with an nkey seed', async () => {
    await roundTrip(
      client({ NATS_URL: `nats://${hostPort}`, NATS_NKEY_SEED: seed }),
    );
  });

  it('does not connect anonymously or with a wrong password', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    await expect(
      client({ NATS_URL: `nats://${hostPort}` }).ready(),
    ).rejects.toThrow();
    await expect(
      client({
        NATS_URL: `nats://${hostPort}`,
        NATS_USER: 'fleet',
        NATS_PASSWORD: 'wrong',
      }).ready(),
    ).rejects.toThrow();
    const warnings = warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.join('\n')).toMatch(/Authorization Violation/i);
    expect(warnings.join('\n')).not.toContain('wrong');
    warn.mockRestore();
  });
});
