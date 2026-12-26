export function isWebhookSocketForMerchant(
  socketUserId: string | undefined,
  merchantId: string,
): boolean {
  return typeof socketUserId === 'string' && socketUserId === merchantId;
}
