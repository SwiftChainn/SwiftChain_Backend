export const SOCKET_EVENT_TOPICS = [
  'delivery_status_updated',
  'location:update',
  'message',
  'typing',
  'read_receipt',
] as const;

export type SocketEventTopic = (typeof SOCKET_EVENT_TOPICS)[number];

export function deliveryTopicRoom(deliveryId: string, topic: SocketEventTopic): string {
  return `delivery:${deliveryId}:topic:${topic}`;
}

export function isSubscriptionTopicAllowed(
  scope: { topics: readonly SocketEventTopic[]; rooms: readonly string[] },
  room: string,
  topic: SocketEventTopic,
): boolean {
  return scope.rooms.includes(room) && scope.topics.includes(topic);
}
