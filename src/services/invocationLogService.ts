import InvocationLog, { IInvocationLog, InvocationStatus } from '../models/InvocationLog';

export interface RecordInvocationInput {
  method: string;
  contractKey: string;
  txHash?: string;
  ledger?: number;
  status: InvocationStatus;
  latencyMs: number;
  callerContext?: string;
  errorMessage?: string;
}

export interface ListInvocationsQuery {
  method?: string;
  contract?: string;
  status?: InvocationStatus;
  from?: Date;
  to?: Date;
  page?: number;
  limit?: number;
}

export interface PaginatedInvocationsResult {
  invocations: IInvocationLog[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export class InvocationLogService {
  public async recordInvocation(input: RecordInvocationInput): Promise<IInvocationLog> {
    return InvocationLog.create({
      method: input.method,
      contractKey: input.contractKey,
      txHash: input.txHash,
      ledger: input.ledger,
      status: input.status,
      latencyMs: Math.max(0, input.latencyMs),
      callerContext: input.callerContext,
      errorMessage: input.errorMessage,
    });
  }

  public async listInvocations(
    query: ListInvocationsQuery = {},
  ): Promise<PaginatedInvocationsResult> {
    const filter: Record<string, unknown> = {};
    if (query.method) filter.method = query.method;
    if (query.contract) filter.contractKey = query.contract;
    if (query.status) filter.status = query.status;
    if (query.from || query.to) {
      const range: Record<string, Date> = {};
      if (query.from) range.$gte = query.from;
      if (query.to) range.$lte = query.to;
      filter.createdAt = range;
    }

    const page = Math.max(1, Math.floor(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 20)));
    const skip = (page - 1) * limit;

    const [invocations, total] = await Promise.all([
      InvocationLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      InvocationLog.countDocuments(filter),
    ]);

    return {
      invocations: invocations as unknown as IInvocationLog[],
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  public async pruneOldInvocations(
    retentionDays = 30,
    now: Date = new Date(),
  ): Promise<{ deletedCount: number }> {
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
    const result = await InvocationLog.deleteMany({ createdAt: { $lt: cutoff } });
    return { deletedCount: result.deletedCount ?? 0 };
  }
}

export const invocationLogService = new InvocationLogService();
