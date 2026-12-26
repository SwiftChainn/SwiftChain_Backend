/**
 * Versioned Event Schema Registry (#444).
 *
 * Single source of truth for Soroban contract event payload shapes across:
 *   1. Zod ingestion validators (`src/validators/eventSchemas.ts`)
 *   2. OpenAPI / Swagger component schemas (`src/docs/schemas.ts`)
 *   3. Event correlation entity mapping (`src/services/eventCorrelationService.ts`)
 */

import { z } from 'zod';
import {
  deliveryCreatedPayloadSchema,
  deliveryStatusUpdatedPayloadSchema,
  disputeOpenedPayloadSchema,
  disputeResolvedPayloadSchema,
  escrowFundedPayloadSchema,
  escrowResolutionPayloadSchema,
  EventFamily,
  reputationPayloadSchema,
  validateEventPayload as validateWithZod,
} from '../validators/eventSchemas';
import type { CorrelatedEntityType } from '../models/EventCorrelation';

export interface VersionedEventSchemaEntry {
  version: number;
  contractKey: EventFamily;
  eventType: string;
  entityType: CorrelatedEntityType;
  description: string;
  jsonSchema: Record<string, unknown>;
  zodSchema: z.ZodTypeAny;
}

export interface EventSchemaFamilyEntry {
  contractKey: EventFamily;
  eventType: string;
  entityType: CorrelatedEntityType;
  defaultVersion: number;
  versions: Record<number, VersionedEventSchemaEntry>;
}

export class UnknownEventSchemaVersionError extends Error {
  public readonly contractKey: string;
  public readonly eventType: string;
  public readonly requestedVersion: number | undefined;

  constructor(contractKey: string, eventType: string, requestedVersion?: number) {
    const verText = requestedVersion === undefined ? 'default' : `v${requestedVersion}`;
    super(`Unknown event schema for (${contractKey}, ${eventType}) at version ${verText}`);
    this.name = 'UnknownEventSchemaVersionError';
    this.contractKey = contractKey;
    this.eventType = eventType;
    this.requestedVersion = requestedVersion;
    Object.setPrototypeOf(this, UnknownEventSchemaVersionError.prototype);
  }
}

function makeEntry(
  contractKey: EventFamily,
  eventType: string,
  entityType: CorrelatedEntityType,
  version: number,
  description: string,
  jsonSchema: Record<string, unknown>,
  zodSchema: z.ZodTypeAny,
): VersionedEventSchemaEntry {
  return {
    version,
    contractKey,
    eventType,
    entityType,
    description,
    jsonSchema: {
      ...jsonSchema,
      'x-schema-version': version,
      'x-contract-key': contractKey,
      'x-event-type': eventType,
    },
    zodSchema,
  };
}

export const EVENT_SCHEMA_REGISTRY: Record<string, EventSchemaFamilyEntry> = {
  'escrow:escrow_funded': {
    contractKey: 'escrow',
    eventType: 'escrow_funded',
    entityType: 'escrow',
    defaultVersion: 1,
    versions: {
      1: makeEntry(
        'escrow',
        'escrow_funded',
        'escrow',
        1,
        'Emitted when a buyer funds a delivery escrow contract.',
        {
          type: 'object',
          required: ['deliveryId', 'amount', 'asset'],
          properties: {
            schemaVersion: { type: 'integer', example: 1 },
            deliveryId: { type: 'string' },
            amount: { type: 'number', exclusiveMinimum: 0 },
            asset: { type: 'string' },
            assetIssuer: { type: 'string' },
            fundedBy: { type: 'string' },
          },
        },
        escrowFundedPayloadSchema,
      ),
    },
  },
  'escrow:escrow_released': {
    contractKey: 'escrow',
    eventType: 'escrow_released',
    entityType: 'escrow',
    defaultVersion: 1,
    versions: {
      1: makeEntry(
        'escrow',
        'escrow_released',
        'escrow',
        1,
        'Emitted when escrowed funds are released to the recipient.',
        {
          type: 'object',
          required: [
            'escrowId',
            'amount',
            'asset',
            'recipient',
            'transactionHash',
            'ledger',
            'timestamp',
          ],
          properties: {
            schemaVersion: { type: 'integer', example: 1 },
            escrowId: { type: 'string' },
            amount: { type: 'string', pattern: '^\\d+$' },
            asset: { type: 'string' },
            recipient: { type: 'string' },
            transactionHash: { type: 'string' },
            ledger: { type: 'integer', minimum: 0 },
            timestamp: { type: 'number', minimum: 0 },
          },
        },
        escrowResolutionPayloadSchema,
      ),
    },
  },
  'escrow:escrow_refunded': {
    contractKey: 'escrow',
    eventType: 'escrow_refunded',
    entityType: 'escrow',
    defaultVersion: 1,
    versions: {
      1: makeEntry(
        'escrow',
        'escrow_refunded',
        'escrow',
        1,
        'Emitted when escrowed funds are refunded to the buyer.',
        {
          type: 'object',
          required: [
            'escrowId',
            'amount',
            'asset',
            'recipient',
            'transactionHash',
            'ledger',
            'timestamp',
          ],
          properties: {
            schemaVersion: { type: 'integer', example: 1 },
            escrowId: { type: 'string' },
            amount: { type: 'string', pattern: '^\\d+$' },
            asset: { type: 'string' },
            recipient: { type: 'string' },
            transactionHash: { type: 'string' },
            ledger: { type: 'integer', minimum: 0 },
            timestamp: { type: 'number', minimum: 0 },
          },
        },
        escrowResolutionPayloadSchema,
      ),
    },
  },
  'delivery:delivery_created': {
    contractKey: 'delivery',
    eventType: 'delivery_created',
    entityType: 'delivery',
    defaultVersion: 1,
    versions: {
      1: makeEntry(
        'delivery',
        'delivery_created',
        'delivery',
        1,
        'Emitted when a new delivery is registered on-chain.',
        {
          type: 'object',
          required: ['deliveryId'],
          properties: {
            schemaVersion: { type: 'integer', example: 1 },
            deliveryId: { type: 'string' },
          },
        },
        deliveryCreatedPayloadSchema,
      ),
    },
  },
  'delivery:delivery_status_updated': {
    contractKey: 'delivery',
    eventType: 'delivery_status_updated',
    entityType: 'delivery',
    defaultVersion: 1,
    versions: {
      1: makeEntry(
        'delivery',
        'delivery_status_updated',
        'delivery',
        1,
        'Emitted when a delivery status transitions on-chain.',
        {
          type: 'object',
          required: ['deliveryId', 'newStatus'],
          properties: {
            schemaVersion: { type: 'integer', example: 1 },
            deliveryId: { type: 'string' },
            newStatus: { type: 'string' },
            previousStatus: { type: 'string' },
            updatedBy: { type: 'string' },
          },
        },
        deliveryStatusUpdatedPayloadSchema,
      ),
    },
  },
  'dispute:dispute_opened': {
    contractKey: 'dispute',
    eventType: 'dispute_opened',
    entityType: 'dispute',
    defaultVersion: 1,
    versions: {
      1: makeEntry(
        'dispute',
        'dispute_opened',
        'dispute',
        1,
        'Emitted when a dispute is opened for a delivery.',
        {
          type: 'object',
          required: ['deliveryId'],
          properties: {
            schemaVersion: { type: 'integer', example: 1 },
            deliveryId: { type: 'string' },
            disputeId: { type: 'string' },
            reason: { type: 'string' },
            openedBy: { type: 'string' },
          },
        },
        disputeOpenedPayloadSchema,
      ),
    },
  },
  'dispute:dispute_resolved': {
    contractKey: 'dispute',
    eventType: 'dispute_resolved',
    entityType: 'dispute',
    defaultVersion: 1,
    versions: {
      1: makeEntry(
        'dispute',
        'dispute_resolved',
        'dispute',
        1,
        'Emitted when a dispute is resolved.',
        {
          type: 'object',
          required: ['deliveryId'],
          properties: {
            schemaVersion: { type: 'integer', example: 1 },
            deliveryId: { type: 'string' },
            disputeId: { type: 'string' },
            resolution: { type: 'string' },
            winner: { type: 'string' },
          },
        },
        disputeResolvedPayloadSchema,
      ),
    },
  },
  'reputation:reputation_updated': {
    contractKey: 'reputation',
    eventType: 'reputation_updated',
    entityType: 'reputation',
    defaultVersion: 1,
    versions: {
      1: makeEntry(
        'reputation',
        'reputation_updated',
        'reputation',
        1,
        'Emitted when a participant reputation score is updated.',
        {
          type: 'object',
          required: ['userId', 'score'],
          properties: {
            schemaVersion: { type: 'integer', example: 1 },
            userId: { type: 'string' },
            score: { type: 'number', minimum: 0 },
            delta: { type: 'number' },
          },
        },
        reputationPayloadSchema,
      ),
    },
  },
};

export function resolveEventSchema(
  contractKey: string,
  eventType: string,
  version?: number,
): VersionedEventSchemaEntry {
  const family = EVENT_SCHEMA_REGISTRY[`${contractKey}:${eventType}`];
  if (!family) {
    throw new UnknownEventSchemaVersionError(contractKey, eventType, version);
  }
  const targetVersion = version ?? family.defaultVersion;
  const entry = family.versions[targetVersion];
  if (!entry) {
    throw new UnknownEventSchemaVersionError(contractKey, eventType, targetVersion);
  }
  return entry;
}

export function validateRegistryEventPayload<T = Record<string, unknown>>(
  contractKey: string,
  eventType: string,
  payload: unknown,
  version?: number,
): { version: number; entityType: CorrelatedEntityType; data: T } {
  const resolvedVersion =
    version ??
    (payload && typeof payload === 'object' && 'schemaVersion' in payload
      ? Number((payload as { schemaVersion?: unknown }).schemaVersion)
      : undefined);
  const entry = resolveEventSchema(
    contractKey,
    eventType,
    Number.isFinite(resolvedVersion) ? resolvedVersion : undefined,
  );
  const data = validateWithZod<T>(entry.contractKey, entry.eventType, payload);
  return {
    version: entry.version,
    entityType: entry.entityType,
    data,
  };
}

export function getSwaggerEventSchemas(): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const family of Object.values(EVENT_SCHEMA_REGISTRY)) {
    for (const [ver, entry] of Object.entries(family.versions)) {
      const pascal = entry.eventType
        .split('_')
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join('');
      result[`${pascal}EventV${ver}`] = entry.jsonSchema;
    }
  }
  return result;
}
