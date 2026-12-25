/**
 * Reusable simulated ledger time fixture for deterministic indexer handler tests (#445).
 */

export interface SimulatedLedgerContext {
  ledgerSeq: number;
  ledgerCloseTime: number;
}

export function createLedgerTimeContext(
  ledgerSeq = 10_000,
  ledgerCloseTime = 1_700_000_000,
): SimulatedLedgerContext {
  return { ledgerSeq, ledgerCloseTime };
}

export function advanceLedgerContext(
  ctx: SimulatedLedgerContext,
  deltaLedgers: number,
  secondsPerLedger = 5,
): SimulatedLedgerContext {
  return {
    ledgerSeq: ctx.ledgerSeq + deltaLedgers,
    ledgerCloseTime: ctx.ledgerCloseTime + deltaLedgers * secondsPerLedger,
  };
}

export function evaluateDeadlineWindow(
  ctx: SimulatedLedgerContext,
  deadlineCloseTime: number,
  minTtlLedgers: number,
  entryLiveUntilLedger: number,
): { expired: boolean; atBoundary: boolean; ttlAtRisk: boolean; remainingLedgers: number } {
  const remainingLedgers = Math.max(0, entryLiveUntilLedger - ctx.ledgerSeq);
  return {
    expired: ctx.ledgerCloseTime > deadlineCloseTime,
    atBoundary: ctx.ledgerCloseTime === deadlineCloseTime,
    ttlAtRisk: remainingLedgers < minTtlLedgers,
    remainingLedgers,
  };
}
