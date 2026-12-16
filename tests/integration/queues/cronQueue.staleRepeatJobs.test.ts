import Queue from 'bull';
import { CronQueue } from '@queues/cron.queue';
import { RedisMemoryServer } from 'redis-memory-server';

jest.mock('@di/setup', () => ({ container: { resolve: jest.fn() } }));

/**
 * Runs CronQueue.removeStaleRepeatJobs against a real Redis + Bull queue, because the bug it
 * fixes lives in how Bull stores and parses repeat keys.
 */
describe('CronQueue.removeStaleRepeatJobs (real Redis)', () => {
  let redisServer: RedisMemoryServer;
  let queue: Queue.Queue;
  const log = { info: jest.fn(), error: jest.fn() };

  const schedule = (name: string, cron: string, tz = 'UTC') =>
    queue.add(name, {}, { repeat: { cron, tz }, jobId: `cron:${name}` });
  const keyFor = (name: string, cron: string, tz = 'UTC') => `${name}:cron:${name}::${tz}:${cron}`;
  const removeStale = (expected: string[]) =>
    CronQueue.prototype.removeStaleRepeatJobs.call({ queue, log }, new Set(expected));

  beforeAll(async () => {
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    queue = new Queue('cron-stale-test', { redis: { host, port } });
  });

  afterEach(async () => {
    await queue.obliterate({ force: true });
  });

  afterAll(async () => {
    await queue.close();
    await redisServer.stop();
  });

  it('keeps a registered job whose name contains a colon', async () => {
    await schedule('dsar:enforce-data-retention', '0 3 * * *');

    await removeStale([keyFor('dsar:enforce-data-retention', '0 3 * * *')]);

    const keys = (await queue.getRepeatableJobs()).map((j) => j.key);
    expect(keys).toEqual([keyFor('dsar:enforce-data-retention', '0 3 * * *')]);
  });

  it('removes the old schedule and its queued next run when the cron changes', async () => {
    await schedule('report:scheduled-generation', '0 6 * * *');
    await schedule('report:scheduled-generation', '0 7 * * *');
    expect(await queue.getDelayedCount()).toBe(2);

    await removeStale([keyFor('report:scheduled-generation', '0 7 * * *')]);

    const keys = (await queue.getRepeatableJobs()).map((j) => j.key);
    expect(keys).toEqual([keyFor('report:scheduled-generation', '0 7 * * *')]);
    expect(await queue.getDelayedCount()).toBe(1);
  });

  it('removes a job that is no longer registered', async () => {
    await schedule('payment.old-job', '0 1 * * *');
    await schedule('payment.kept-job', '0 2 * * *');

    await removeStale([keyFor('payment.kept-job', '0 2 * * *')]);

    const names = (await queue.getRepeatableJobs()).map((j) => j.key);
    expect(names).toEqual([keyFor('payment.kept-job', '0 2 * * *')]);
    expect(await queue.getDelayedCount()).toBe(1);
  });

  it('removes nothing when no stored key matches the expected format', async () => {
    await schedule('payment.kept-job', '0 2 * * *');
    await schedule('payment.other-job', '0 3 * * *');

    // Simulates Bull changing its key format: the expected keys no longer match anything
    await removeStale(['payment.kept-job|cron|0 2 * * *']);

    expect(await queue.getRepeatableJobs()).toHaveLength(2);
    expect(log.error).toHaveBeenCalled();
  });
});
