import { isSubscriptionTopicAllowed } from '../src/sockets/topics';

describe('subscription topic scopes', () => {
  it('only allows explicitly granted rooms and topics', () => {
    const scope = {
      rooms: ['delivery:delivery-1'],
      topics: ['message'] as const,
    };

    expect(isSubscriptionTopicAllowed(scope, 'delivery:delivery-1', 'message')).toBe(true);
    expect(isSubscriptionTopicAllowed(scope, 'delivery:delivery-1', 'typing')).toBe(false);
    expect(isSubscriptionTopicAllowed(scope, 'delivery:delivery-2', 'message')).toBe(false);
  });
});
