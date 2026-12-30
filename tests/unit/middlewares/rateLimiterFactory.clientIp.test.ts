jest.mock('@utils/index', () => ({
  httpStatusCodes: { RATE_LIMITER: 429 },
  getClientIp: jest.requireActual('@utils/helpers').getClientIp,
}));
jest.mock('@database/redis-setup', () => ({ RedisService: jest.fn() }));

import express from 'express';
import request from 'supertest';
import { rateLimiterFactory } from '@shared/middlewares/rateLimiterFactory';

function buildApp() {
  const app = express();
  // Unique limits so this limiter isn't shared with other tests through the factory cache
  const limiter = rateLimiterFactory.getRateLimiter({
    max: 1,
    windowMs: 61_000,
    skip: () => false,
  });
  app.get('/limited', limiter, (_req, res) => {
    res.status(200).json({ ok: true });
  });
  return app;
}

describe('rate limiter client IP', () => {
  it('counts each Cloudflare visitor separately even though they share the proxy address', async () => {
    const app = buildApp();

    const first = await request(app).get('/limited').set('cf-connecting-ip', '102.89.1.10');
    const second = await request(app).get('/limited').set('cf-connecting-ip', '102.89.1.11');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });

  it('still limits a single visitor once they pass the limit', async () => {
    const app = buildApp();

    await request(app).get('/limited').set('cf-connecting-ip', '102.89.1.20');
    const blocked = await request(app).get('/limited').set('cf-connecting-ip', '102.89.1.20');

    expect(blocked.status).toBe(429);
  });
});

describe('speed limiter key', () => {
  it('uses a caller-supplied keyGenerator instead of the client IP', async () => {
    const keyGenerator = jest.fn(() => 'invite-token-1');
    const app = express();
    // Unique window so this limiter isn't shared with other tests through the factory cache
    const slower = rateLimiterFactory.getSpeedLimiter({
      windowMs: 62_000,
      delayAfter: 50,
      keyGenerator,
      skip: () => false,
    });
    app.get('/slowed', slower, (_req, res) => {
      res.status(200).json({ ok: true });
    });

    const response = await request(app).get('/slowed').set('cf-connecting-ip', '102.89.1.30');

    expect(response.status).toBe(200);
    expect(keyGenerator).toHaveBeenCalled();
  });
});
