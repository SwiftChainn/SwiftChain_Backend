import {
  EVENT_SCHEMA_REGISTRY,
  getSwaggerEventSchemas,
  resolveEventSchema,
  UnknownEventSchemaVersionError,
  validateRegistryEventPayload,
} from '../../../src/services/eventSchemaRegistry';
import { EventPayloadValidationError } from '../../../src/validators/eventSchemas';

describe('eventSchemaRegistry', () => {
  it('resolves default schema version when version is omitted', () => {
    const entry = resolveEventSchema('escrow', 'escrow_funded');
    expect(entry.version).toBe(1);
    expect(entry.contractKey).toBe('escrow');
    expect(entry.eventType).toBe('escrow_funded');
  });

  it('rejects unknown contract/eventType or unsupported schema versions with UnknownEventSchemaVersionError', () => {
    expect(() => resolveEventSchema('escrow', 'escrow_funded', 99)).toThrow(
      UnknownEventSchemaVersionError,
    );
    expect(() => resolveEventSchema('unknown', 'missing_event')).toThrow(
      UnknownEventSchemaVersionError,
    );
  });

  it('validates payloads via the registry Zod schema and rejects malformed payloads', () => {
    const validated = validateRegistryEventPayload('escrow', 'escrow_funded', {
      deliveryId: 'del-123',
      amount: 100,
      asset: 'XLM',
    });
    expect(validated.version).toBe(1);
    expect(validated.entityType).toBe('escrow');

    expect(() =>
      validateRegistryEventPayload('escrow', 'escrow_funded', {
        deliveryId: 'del-123',
        amount: -5,
        asset: 'XLM',
      }),
    ).toThrow(EventPayloadValidationError);
  });

  it('keeps registry, Swagger JSON schemas, and correlation entity types aligned', () => {
    const validEntityTypes = new Set(['delivery', 'escrow', 'dispute', 'reputation', 'milestone']);
    const swaggerSchemas = getSwaggerEventSchemas();
    for (const family of Object.values(EVENT_SCHEMA_REGISTRY)) {
      expect(validEntityTypes.has(family.entityType)).toBe(true);
      const entry = resolveEventSchema(family.contractKey, family.eventType);
      const pascal = entry.eventType
        .split('_')
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
        .join('');
      const swaggerName = `${pascal}EventV${entry.version}`;
      expect(swaggerSchemas[swaggerName]).toEqual(entry.jsonSchema);
    }
  });
});
