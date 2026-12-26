import { z } from 'zod';
import { SOCKET_EVENT_TOPICS } from '../sockets/topics';

const subscriptionTokenRequestSchema = z
  .object({
    userId: z.string().optional(),
    topics: z.array(z.enum(SOCKET_EVENT_TOPICS)).min(1).max(SOCKET_EVENT_TOPICS.length),
    rooms: z.array(z.string().min(1)).min(1).max(100),
    expiresInSeconds: z.number().int().positive().optional(),
  })
  .strict();

export const issueSocketSubscriptionTokenSchema = subscriptionTokenRequestSchema;

export const rotateSocketSubscriptionTokenSchema = subscriptionTokenRequestSchema
  .extend({ previousToken: z.string().min(1) })
  .strict();

export const revokeSocketSubscriptionTokenSchema = z
  .object({ token: z.string().min(1) })
  .strict();

export type IssueSocketSubscriptionTokenRequest = z.infer<
  typeof issueSocketSubscriptionTokenSchema
>;
export type RotateSocketSubscriptionTokenRequest = z.infer<
  typeof rotateSocketSubscriptionTokenSchema
>;
