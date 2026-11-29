import {
  type AnyEventEnvelope,
  EVENT_TYPES,
  type EventType,
  SUBJECT_FILTERS,
  type StreamName,
} from '@darmawanweb/ais-its-contracts/events';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';

import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { errorMessage } from '../common/retry.js';
import { InjectConfig } from '../config/config.module.js';
import type { BaseConfig } from '../config/env-schema.js';
import { NatsConsumerRuntime } from '../nats/consumer-runtime.js';
import { DurableConsumerRunner } from '../nats/durable-consumer-runner.js';
import {
  type DurableHandlerSettings,
  durableHandlerSettings,
  type ExclusiveConsumerEvent,
  type ExclusiveConsumerTransition,
  withDurableName,
} from '../nats/event-handler.decorator.js';
import {
  OrderedConsumers,
  type OrderedSubscription,
} from '../nats/ordered-consumers.service.js';
import { StreamManager } from '../nats/stream-manager.js';
import type {
  AlertPersistence,
  AlertPublicationResult,
} from './alert-emitter.js';
import { isDetector, RegisterDetector } from './detector.js';
import { DetectorEngine } from './detector-engine.js';
import {
  DetectorRegistrationError,
  DetectorRegistry,
} from './detector-registry.js';
import {
  ALERT_PERSISTENCE,
  DETECTOR_RUNNER_OPTIONS,
  type DetectorRunnerOptions,
} from './detector-runner.options.js';
import { toVesselPosition } from './vessel-position.js';
import { VesselStateStore } from './vessel-state-store.js';

/** Default positions handled in parallel. */
const DEFAULT_CONCURRENCY = 8;

/** Interval of the runner's housekeeping (pending alerts, cooldowns, stale neighbours), ms. */
const MAINTENANCE_INTERVAL_MS = 30_000;

/** Longest durable name derived for a detector subset before hashing the ids. */
const MAX_DURABLE_NAME_LENGTH = 64;

/** Upper bound of the final publication of pending alerts at shutdown, ms. */
const SHUTDOWN_FLUSH_TIMEOUT_MS = 10_000;

/** Log line of a deactivation of the position consumer, by reason. */
const DEACTIVATION_MESSAGES: Readonly<
  Record<ExclusiveConsumerTransition, (consumer: string) => string>
> = {
  stopped: (consumer) => `Stopping the active instance of ${consumer}`,
  unpinned: (consumer) =>
    `Another instance is active for ${consumer}: detector ticks paused`,
  contact_lost: (consumer) =>
    `No contact with the NATS server: gave up the active role of ${consumer}, detector ticks paused until a new pin`,
  paused: (consumer) =>
    `This process was paused: detector ticks of ${consumer} paused until the server confirms the pin`,
  pinned: (consumer) => `Active instance of ${consumer}`,
};

/**
 * Wires the Detector SDK to NATS (spec §18). At module init it discovers the
 * `@RegisterDetector()` providers and registers them (configuration errors
 * stop the boot). At application bootstrap — after migrations — it restores
 * open alerts and mirrored vessel states, loads the `GEO` and `FLEET`
 * snapshots with ordered `last_per_subject` consumers (every instance holds
 * every zone and vessel) and waits until they are complete, then starts the
 * durable position consumer (ack / nak / DLQ semantics of the kit; single
 * active instance by default, see `DetectorRunnerOptions.exclusive`) and
 * the detector ticks. A `DETECTORS` subset consumes through its own durable
 * (`<positions>-<sorted ids>`), so differently configured deployments never
 * split the feed.
 *
 * With the exclusive consumer, an instance is active only between its
 * activation and the end of its pin: when the consumer is pinned to it
 * (the first position after a failover or at startup), dispatch waits
 * while `DetectorEngine.activate` publishes pending resolutions, reloads
 * the open alerts from `AlertPersistence.loadOpen` (replace semantics),
 * re-seeds the vessel states from the mirror and calls the detectors'
 * `onActivated`; when another instance takes over, `onDeactivated` runs.
 * Ticks run only on the active instance. On shutdown it stops ticks and
 * consumers (a graceful stop hands the pin over at once), publishes what is
 * still pending and flushes the vessel state mirror.
 */
@Injectable()
export class DetectorRunner
  implements OnModuleInit, OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger('DetectorRunner');
  private readonly projections: OrderedSubscription[] = [];
  private readonly timers: NodeJS.Timeout[] = [];
  private positions: DurableConsumerRunner | undefined;
  private stopping = false;

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly registry: DetectorRegistry,
    private readonly engine: DetectorEngine,
    private readonly vessels: VesselStateStore,
    private readonly runtime: NatsConsumerRuntime,
    private readonly orderedConsumers: OrderedConsumers,
    private readonly streams: StreamManager,
    @InjectConfig() private readonly config: BaseConfig,
    @Inject(DETECTOR_RUNNER_OPTIONS)
    private readonly options: DetectorRunnerOptions,
    @Optional()
    @Inject(ALERT_PERSISTENCE)
    private readonly persistence: AlertPersistence | null = null,
  ) {}

  /** Discovers and registers the detectors (no connection needed). */
  onModuleInit(): void {
    const detectors = this.discovery
      .getProviders({ metadataKey: RegisterDetector.KEY })
      .map((wrapper) => {
        const instance: unknown = wrapper.instance;
        if (!isDetector(instance)) {
          throw new DetectorRegistrationError(
            `${wrapper.name} is decorated with @RegisterDetector() but does not implement Detector (id, domain, methodIds, onPosition)`,
          );
        }
        return instance;
      });
    this.registry.register(detectors);
    const enabled = this.registry.enabled.map((entry) => entry.descriptor.id);
    this.logger.log(
      `Detectors enabled: ${enabled.length === 0 ? '(none)' : enabled.join(', ')}`,
    );
  }

  /** Restores state, loads the projections, then starts consuming positions and ticking. */
  async onApplicationBootstrap(): Promise<void> {
    const settings = this.positionsSettings();
    if (settings.definition.stream !== 'AIS_POSITION') {
      throw new DetectorRegistrationError(
        `The positions consumer ${settings.definition.durableName} reads ${settings.definition.stream}, not AIS_POSITION`,
      );
    }
    const exclusive = settings.exclusive !== undefined;
    if (exclusive) {
      // Active only once the consumer is pinned here and the activation ran.
      this.registry.setActive(false);
      if (this.persistence?.loadOpen === undefined) {
        this.logger.warn(
          'The alert persistence hook has no loadOpen(): after a failover the active instance cannot ' +
            'restore the open alerts (they are raised again and their resolutions are missed)',
        );
      }
    }
    const restored = await this.engine.services.alerts.restoreFromPersistence();
    // Without an exclusive consumer every instance is active from the start.
    if (!exclusive) {
      const unannounced = await this.engine.restoreUnannounced(
        this.persistence?.loadUnannounced?.bind(this.persistence),
      );
      if (unannounced > 0)
        this.logger.log(
          `Announced ${unannounced} resolution(s) whose announcement may have been lost`,
        );
    }
    const warmed = await this.vessels.warmUp();
    // Seeds of the neighbour index; the backlog replaces them as it arrives.
    for (const state of this.vessels.values())
      this.engine.services.pairs.upsert(state);
    if (restored > 0 || warmed > 0)
      this.logger.log(
        `Restored ${restored} open alert(s) and ${warmed} vessel state(s)`,
      );
    await this.streams.ensure(['ALERTS']);

    if (this.options.zones ?? true) {
      await this.startProjection('GEO', SUBJECT_FILTERS.GEO_ZONE, [
        EVENT_TYPES.GEO_ZONE_UPSERTED,
        EVENT_TYPES.GEO_ZONE_DELETED,
      ]);
    }
    if (this.options.fleet ?? true) {
      await this.startProjection('FLEET', SUBJECT_FILTERS.FLEET_VESSEL, [
        EVENT_TYPES.FLEET_VESSEL_UPSERTED,
        EVENT_TYPES.FLEET_VESSEL_DELETED,
      ]);
    }

    this.positions = new DurableConsumerRunner(
      this.runtime,
      settings,
      (event) => this.onPosition(event),
      'DetectorRunner.onPosition',
      exclusive
        ? {
            onActivated: (event) => this.activate(event),
            onDeactivated: (event) => this.deactivate(event),
            // Ticks stop at once when the role is lost; onDeactivated waits
            // for the handlers of the ended period first.
            onStateChange: (state) => {
              if (state !== 'active') this.registry.setActive(false);
            },
          }
        : {},
    );
    await this.positions.start();
    this.startTicks();
    this.startMaintenance();
  }

  /**
   * Stops ticks, the position consumer (an exclusive one deactivates and
   * hands its pin over) and the projections, publishes the alerts and
   * resolutions still pending (before the NATS connection drains), and
   * flushes the state mirror.
   */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    await this.positions?.stop(25_000);
    await Promise.all(
      this.projections.splice(0).map((projection) => projection.stop(5_000)),
    );
    const flushed = await Promise.race([
      this.engine.services.alerts.flush(),
      sleep(SHUTDOWN_FLUSH_TIMEOUT_MS, undefined, { ref: false }),
    ]);
    if (flushed === undefined) {
      this.logger.warn(
        `Pending alert publications did not finish within ${SHUTDOWN_FLUSH_TIMEOUT_MS} ms`,
      );
    } else {
      this.logUnpublished(flushed, 'at shutdown');
    }
    await this.vessels.flush();
  }

  /** The consumer was pinned to this instance: activate before its first position is handled. */
  private async activate(event: ExclusiveConsumerEvent): Promise<void> {
    const persistence = this.persistence;
    const activation = await this.engine.activate({
      loadOpen: persistence?.loadOpen?.bind(persistence),
      loadUnannounced: persistence?.loadUnannounced?.bind(persistence),
    });
    // The role may have been given up while the activation ran (a pause, a
    // lost contact): stay inactive, the deactivation hook follows.
    if (this.positions !== undefined && this.positions.state !== 'active')
      this.registry.setActive(false);
    const { flushed } = activation;
    this.logger.log(
      `Active instance of ${event.consumer}: ` +
        (activation.reloaded
          ? `reloaded the open alerts (${activation.restored} open, ${activation.forgotten} ended elsewhere)`
          : 'kept the open alerts (no loadOpen)') +
        `, published ${flushed.published + flushed.resolutionsPublished} pending alert event(s)` +
        (activation.unannounced > 0
          ? `, announced ${activation.unannounced} resolution(s) left unannounced`
          : '') +
        `, re-seeded ${activation.vesselsReseeded} vessel state(s)`,
    );
    this.logUnpublished(flushed, 'on activation');
  }

  /** Another instance took over, or this one stops. */
  private async deactivate(event: ExclusiveConsumerEvent): Promise<void> {
    const flushed = await this.engine.deactivate();
    this.logger.log(DEACTIVATION_MESSAGES[event.reason](event.consumer));
    this.logUnpublished(flushed, 'on deactivation');
  }

  private logUnpublished(result: AlertPublicationResult, when: string): void {
    const failed = result.failed + result.resolutionsFailed;
    if (failed > 0)
      this.logger.warn(
        `${failed} alert event(s) still unpublished ${when} (retried)`,
      );
  }

  /** Settings of the position consumer: kit prefix, detector subset and exclusivity applied. */
  private positionsSettings(): DurableHandlerSettings {
    const settings = durableHandlerSettings({
      consumer: this.options.positions,
      concurrency: this.options.concurrency ?? DEFAULT_CONCURRENCY,
      exclusive: this.options.exclusive ?? true,
    });
    let name = settings.definition.durableName;
    if (this.registry.isSubset) {
      const ids = this.registry.enabled
        .map((entry) => entry.descriptor.id)
        .sort();
      const suffix =
        ids.length === 0 ? 'none' : ids.join('-').replaceAll('_', '-');
      name =
        `${name}-${suffix}`.length <= MAX_DURABLE_NAME_LENGTH
          ? `${name}-${suffix}`
          : `${name}-${createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 12)}`;
    }
    return withDurableName(settings, `${this.runtime.durablePrefix}${name}`);
  }

  private async onPosition(event: AnyEventEnvelope): Promise<void> {
    if (event.type !== EVENT_TYPES.AIS_POSITION_RECORDED) return;
    await this.engine.ingestPosition(toVesselPosition(event.data));
  }

  private async startProjection(
    stream: StreamName,
    filter: string,
    eventTypes: readonly EventType[],
  ): Promise<void> {
    let initial = true;
    const subscription = await this.orderedConsumers.start({
      name: `${this.config.SERVICE_NAME}-${stream.toLowerCase()}-projection`,
      stream,
      filterSubjects: [filter],
      eventTypes,
      deliver: 'last_per_subject',
      handler: async (event) => {
        await this.applyProjectionEvent(event, initial);
      },
    });
    this.projections.push(subscription);
    await subscription.caughtUp(this.options.catchUpTimeoutMs ?? 60_000);
    initial = false;
    const size =
      stream === 'GEO'
        ? this.engine.services.zones.size
        : this.engine.services.fleet.size;
    this.logger.log(
      `${stream} projection loaded (${size} ${stream === 'GEO' ? 'zones' : 'vessels'})`,
    );
  }

  private async applyProjectionEvent(
    event: AnyEventEnvelope,
    initial: boolean,
  ): Promise<void> {
    if (event.type === EVENT_TYPES.GEO_ZONE_UPSERTED)
      await this.engine.upsertZone(event.data, initial);
    else if (event.type === EVENT_TYPES.GEO_ZONE_DELETED)
      await this.engine.deleteZone(event.data, initial);
    else if (event.type === EVENT_TYPES.FLEET_VESSEL_UPSERTED)
      await this.engine.upsertVessel(event.data, initial);
    else if (event.type === EVENT_TYPES.FLEET_VESSEL_DELETED)
      await this.engine.deleteVessel(event.data, initial);
  }

  /**
   * Every 30 s (on every instance): retry unpublished alerts, publish the
   * resolutions whose cooldown ended, forget expired alert cooldowns and
   * drop neighbour-index entries older than the pair search window.
   */
  private startMaintenance(): void {
    let running = false;
    const timer = setInterval(() => {
      if (running || this.stopping) return;
      running = true;
      const { alerts, pairs, clock } = this.engine.services;
      alerts
        .retryPending()
        .then(
          ({ published, failed, resolutionsPublished, resolutionsFailed }) => {
            if (published > 0)
              this.logger.log(`Published ${published} pending alert(s)`);
            if (failed > 0)
              this.logger.warn(`${failed} alert(s) still unpublished`);
            if (resolutionsFailed > 0)
              this.logger.warn(
                `${resolutionsFailed} alert resolution(s) still unpublished`,
              );
            if (resolutionsPublished > 0)
              this.logger.debug(
                `Published ${resolutionsPublished} alert resolution(s) after their cooldown`,
              );
            alerts.prune(clock());
            // Event time: a consumer catching up on a backlog keeps its neighbours.
            pairs.prune();
          },
        )
        .catch((error: unknown) => {
          this.logger.error(`Maintenance failed: ${errorMessage(error)}`);
        })
        .finally(() => {
          running = false;
        });
    }, MAINTENANCE_INTERVAL_MS);
    timer.unref();
    this.timers.push(timer);
  }

  private startTicks(): void {
    for (const entry of this.registry.enabled) {
      const interval = entry.detector.tickIntervalMs;
      if (entry.detector.onTick === undefined || interval === undefined)
        continue;
      let running = false;
      const timer = setInterval(() => {
        if (running || this.stopping) return;
        // Only the active instance ticks (standbys would duplicate alerts).
        // Reading the role first notices a pause of the process (a stale
        // role after SIGSTOP or a blocked event loop).
        const role = this.positions?.state;
        if (role === 'standby' || role === 'starting' || !this.engine.active)
          return;
        running = true;
        this.engine
          .tick(this.engine.services.clock(), [entry.descriptor.id])
          .catch((error: unknown) => {
            this.logger.error(
              `Tick of ${entry.descriptor.id} failed: ${errorMessage(error)}`,
            );
          })
          .finally(() => {
            running = false;
          });
      }, interval);
      timer.unref();
      this.timers.push(timer);
    }
  }
}
