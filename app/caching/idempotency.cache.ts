import crypto from 'crypto';
import { RedisService } from '@database/index';

import { BaseCache } from './base.cache';

const WEBHOOK_PROCESSING_LOCK_TTL = 60 * 30; // 30 min — enough for one webhook job; expires if worker crashes
// In production: 72 h covers Stripe's full retry window.
// Elsewhere: 24 h, so a resent test event can be processed again the next day.
const WEBHOOK_PROCESSED_TTL =
  process.env.NODE_ENV === 'production' ? 60 * 60 * 24 * 3 : 60 * 60 * 24;
// In production: 1 h. The UI resets its key after a success, so a replay only happens when a
// response was lost and the user resubmits — that happens within minutes, not a day later.
// In development: 5 min so developers can re-test the same form action without manually clearing Redis.
const ROUTE_TTL = process.env.NODE_ENV === 'production' ? 60 * 60 : 60 * 5;
// Larger responses are replayed as just { success, message } so one big list can't bloat Redis
const MAX_STORED_BODY_BYTES = 16 * 1024;
const ROUTE_PROCESSING_LOCK_TTL = 30; // 30 seconds — enough for one request; expires if handler crashes

export class IdempotencyCache extends BaseCache {
  constructor({ redisService }: { redisService: RedisService }) {
    super({ redisService });
  }

  /** Compact, collision-resistant key: idmp:r:{SHA-256(method:routePath:userId:cuid:idempotencyKey)} */
  private routeKey(
    method: string,
    routePath: string,
    userId: string,
    cuid: string,
    idempotencyKey: string
  ): string {
    const hash = crypto
      .createHash('sha256')
      .update(`${method}:${routePath}:${userId}:${cuid}:${idempotencyKey}`)
      .digest('hex');
    return `idmp:r:${hash}`;
  }

  /**
   * Atomically claim a webhook event for processing. Returns true if this process won the race.
   * Uses a short TTL so a crashed worker's claim expires quickly and Stripe's retry can reclaim it.
   */
  async claimWebhookEvent(eventId: string): Promise<boolean> {
    const key = `idmp:wh:${eventId}`;
    const result = await this.client.SET(key, 'processing', {
      NX: true,
      EX: WEBHOOK_PROCESSING_LOCK_TTL,
    });
    return result === 'OK';
  }

  /** Mark a webhook event as fully processed (72 h in production — Stripe's retry window; 24 h elsewhere). */
  async markWebhookProcessed(eventId: string): Promise<void> {
    await this.setItem(`idmp:wh:${eventId}`, 'processed', WEBHOOK_PROCESSED_TTL);
  }

  /** Release a webhook claim so Stripe's retry can reclaim it. */
  async releaseWebhookClaim(eventId: string): Promise<void> {
    await this.deleteItems([`idmp:wh:${eventId}`]);
  }

  /**
   * Atomically claim a route request for processing. Returns:
   * - 'claimed': this request won the race and should proceed
   * - 'processing': another request is still processing (return 409)
   * - { statusCode, body }: a completed cached response to replay
   *
   * Uses a Lua script to make the SET NX + GET atomic — eliminates the
   * TOCTOU race window that existed when these were two separate calls.
   */
  async claimRouteRequest(
    method: string,
    routePath: string,
    userId: string,
    cuid: string,
    idempotencyKey: string
  ): Promise<'claimed' | 'processing' | { statusCode: number; body: unknown }> {
    const key = this.routeKey(method, routePath, userId, cuid, idempotencyKey);
    const processingValue = this.serialize('processing');

    // Atomic: SET NX → if won return nil (claimed), else return current value
    const result = await this.client.sendCommand([
      'EVAL',
      `local ok = redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2])
if ok then return nil end
return redis.call('GET', KEYS[1])`,
      '1',
      key,
      processingValue,
      String(ROUTE_PROCESSING_LOCK_TTL),
    ]);

    // nil → we won the claim
    if (result === null) return 'claimed';

    // Key existed — parse the stored value
    try {
      const parsed = JSON.parse(result as string);
      if (parsed && typeof parsed === 'object' && 'statusCode' in parsed) {
        return parsed as { statusCode: number; body: unknown };
      }
    } catch {
      // Value is not JSON (e.g. serialized "processing" string) — still processing
    }
    return 'processing';
  }

  /** Store a completed route response, replacing the processing claim with the full TTL. */
  async finalizeRouteRequest(
    method: string,
    routePath: string,
    userId: string,
    cuid: string,
    idempotencyKey: string,
    statusCode: number,
    body: unknown
  ): Promise<void> {
    await this.cacheRouteResponse(
      method,
      routePath,
      userId,
      cuid,
      idempotencyKey,
      statusCode,
      body
    );
  }

  /** Release a route claim so a retry can reclaim it (e.g. on handler error). */
  async releaseRouteClaim(
    method: string,
    routePath: string,
    userId: string,
    cuid: string,
    idempotencyKey: string
  ): Promise<void> {
    await this.deleteItems([this.routeKey(method, routePath, userId, cuid, idempotencyKey)]);
  }

  /** Look up a cached route response. Returns null if not found. */
  async getCachedRouteResponse(
    method: string,
    routePath: string,
    userId: string,
    cuid: string,
    idempotencyKey: string
  ): Promise<{ statusCode: number; body: unknown } | null> {
    const result = await this.getItem<{ statusCode: number; body: unknown }>(
      this.routeKey(method, routePath, userId, cuid, idempotencyKey)
    );
    return result.data ?? null;
  }

  /** Delete a cached route key — used by dev-only flush endpoint. */
  async deleteRouteKey(
    method: string,
    routePath: string,
    userId: string,
    cuid: string,
    idempotencyKey: string
  ): Promise<void> {
    await this.deleteItems([this.routeKey(method, routePath, userId, cuid, idempotencyKey)]);
  }

  /** Store a successful route response for replay on duplicate requests. */
  async cacheRouteResponse(
    method: string,
    routePath: string,
    userId: string,
    cuid: string,
    idempotencyKey: string,
    statusCode: number,
    body: unknown
  ): Promise<void> {
    let stored = this.serialize({ statusCode, body });
    const byteLength = Buffer.byteLength(stored);
    if (byteLength > MAX_STORED_BODY_BYTES) {
      this.log.warn(
        { method, routePath, statusCode, byteLength },
        'Idempotency: response too large to replay in full, storing { success, message } only'
      );
      const { success, message } = (body ?? {}) as { success?: boolean; message?: string };
      stored = this.serialize({ statusCode, body: { success, message } });
    }
    await this.setItem(
      this.routeKey(method, routePath, userId, cuid, idempotencyKey),
      stored,
      ROUTE_TTL
    );
  }
}
