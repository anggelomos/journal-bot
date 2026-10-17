import type { WebhookPayload } from './core.ts';
import type { Logger } from './log.ts';

/** POSTs the new message to the Grok Bot routine. No retries: failures are logged to debug later. */
export function createWebhook(url: string | undefined, key: string | undefined, log: Logger, timeoutMs = 10_000) {
  return async (payload: WebhookPayload): Promise<void> => {
    if (!url || !key) {
      log.warn({ id: payload.id }, 'webhook not configured; skipping');
      return;
    }
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        log.error({ id: payload.id, status: res.status, body: (await res.text()).slice(0, 500) }, 'webhook rejected');
        return;
      }
      log.info({ id: payload.id, status: res.status }, 'webhook delivered');
    } catch (err) {
      log.error({ id: payload.id, err }, 'webhook failed');
    }
  };
}
