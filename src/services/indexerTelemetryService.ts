import { EventEmitter } from 'events';
import logger from '../config/logger';

/**
 * In-process hub for indexer health updates.
 *
 * The ingestion pipeline (event poller) and the lag monitor publish a report
 * here whenever a metric actually changes: a poll cycle completes, a handler
 * fails, or a lag check runs. Subscribers, such as the admin live channel,
 * react to those updates. Frames therefore follow real metric changes instead
 * of a timer or busy loop.
 *
 * Publishing never throws into the pipeline. A failing subscriber is logged
 * and isolated, so monitoring cannot break ingestion.
 */

export type IndexerLagSource = 'poller' | 'monitor';

export interface IndexerLagReport {
  /** `poller`: observed at the start of a poll cycle; `monitor`: periodic DB-vs-RPC check. */
  source: IndexerLagSource;
  network: string;
  /** Checkpoint (highest fully processed ledger) when the lag was measured. */
  processedLedger: number;
  /** Network head ledger at the same moment. */
  networkLedger: number;
  lagLedgers: number;
  thresholdLedgers: number;
  breached: boolean;
  observedAt: string;
}

export interface IndexerProcessedReport {
  network: string;
  fromLedger: number;
  /** Ledger the checkpoint was advanced to. */
  toLedger: number;
  fetched: number;
  processed: number;
  duplicates: number;
  failed: number;
  observedAt: string;
}

export type IndexerErrorKind =
  | 'cycle_failed'
  | 'handler_failed'
  | 'ingestion_paused'
  | 'lag_check_failed';

export interface IndexerErrorReport {
  kind: IndexerErrorKind;
  network: string;
  message: string;
  eventType?: string;
  ledger?: number;
  transactionHash?: string;
  observedAt: string;
}

export interface IndexerTelemetryReports {
  lag: IndexerLagReport;
  processed: IndexerProcessedReport;
  failure: IndexerErrorReport;
}

export type IndexerTelemetryKind = keyof IndexerTelemetryReports;

/** Error text can carry whole RPC responses; keep frames and logs bounded. */
const MAX_MESSAGE_LENGTH = 500;

export class IndexerTelemetryService {
  // Event names are the report kinds. None of them is 'error', which Node's
  // EventEmitter would throw on when nobody is listening.
  private readonly emitter = new EventEmitter();

  constructor() {
    // One subscriber per admin-channel instance; the default cap (10) only
    // guards against leaks, which `subscribe` returning an unsubscribe prevents.
    this.emitter.setMaxListeners(50);
  }

  /**
   * Listen for one kind of report.
   *
   * @returns A function that removes the listener.
   */
  subscribe<K extends IndexerTelemetryKind>(
    kind: K,
    listener: (report: IndexerTelemetryReports[K]) => void,
  ): () => void {
    this.emitter.on(kind, listener);
    return () => {
      this.emitter.off(kind, listener);
    };
  }

  publishLag(report: Omit<IndexerLagReport, 'observedAt'>): void {
    this.publish('lag', { ...report, observedAt: new Date().toISOString() });
  }

  publishProcessed(report: Omit<IndexerProcessedReport, 'observedAt'>): void {
    this.publish('processed', { ...report, observedAt: new Date().toISOString() });
  }

  publishFailure(report: Omit<IndexerErrorReport, 'observedAt'>): void {
    this.publish('failure', {
      ...report,
      message: report.message.slice(0, MAX_MESSAGE_LENGTH),
      observedAt: new Date().toISOString(),
    });
  }

  /** Number of active listeners, across all report kinds. */
  get listenerCount(): number {
    return (['lag', 'processed', 'failure'] as const).reduce(
      (total, kind) => total + this.emitter.listenerCount(kind),
      0,
    );
  }

  private publish<K extends IndexerTelemetryKind>(
    kind: K,
    report: IndexerTelemetryReports[K],
  ): void {
    for (const listener of this.emitter.listeners(kind)) {
      try {
        (listener as (r: IndexerTelemetryReports[K]) => void)(report);
      } catch (error) {
        logger.error(
          `[IndexerTelemetry] ${kind} subscriber failed: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

/** Singleton shared by the ingestion pipeline and its subscribers. */
export const indexerTelemetryService = new IndexerTelemetryService();
