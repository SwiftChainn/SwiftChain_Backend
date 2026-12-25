import logger from '../config/logger';

export const CURRENT_EVENT_SCHEMA_VERSION = 1;

export type EventFamily =
  | 'delivery_status_updated'
  | 'handoff_event'
  | 'webhook_event'
  | 'onchain_event'
  | 'presence_update';

export interface VersionedEvent<T = Record<string, unknown>> {
  schemaVersion: number;
  payload: T;
}

const LEGACY_VERSIONS = new Set([0]);

export function encodeEvent<T extends object>(
  family: EventFamily,
  payload: T,
  schemaVersion = CURRENT_EVENT_SCHEMA_VERSION,
): T & { schemaVersion: number } {
  return { ...payload, schemaVersion };
}

export function decodeEvent<T extends object>(
  family: EventFamily,
  payload: T & { schemaVersion?: number },
): T & { schemaVersion: number } {
  const requested = payload.schemaVersion ?? 0;
  if (LEGACY_VERSIONS.has(requested)) {
    logger.warn(`[EventContracts] Serving deprecated ${family} schemaVersion=${requested}`);
  }
  if (requested > CURRENT_EVENT_SCHEMA_VERSION) {
    logger.warn(
      `[EventContracts] Unknown forward schema ${family} schemaVersion=${requested}; preserving payload`,
    );
  }
  return { ...payload, schemaVersion: requested || 1 };
}
