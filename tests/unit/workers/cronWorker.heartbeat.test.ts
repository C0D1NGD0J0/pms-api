import { CronWorker } from '@workers/cron.worker';
import { CRON_HEARTBEAT_KEY } from '@utils/constants';

jest.mock('@sentry/node', () => ({ withMonitor: jest.fn() }));

describe('CronWorker — heartbeat', () => {
  const getJobHandler = jest.fn();
  const getCronJob = jest.fn().mockReturnValue({ name: 'lease.expiry', schedule: '0 1 * * *' });
  const SET = jest.fn().mockResolvedValue('OK');
  const worker = new CronWorker({
    cronService: { getJobHandler, getCronJob } as any,
    redisService: { client: { SET } } as any,
  });

  const job = { data: { jobName: 'lease.expiry', service: 'LeaseService' } } as any;

  beforeEach(() => {
    SET.mockClear();
  });

  it('records the time of the last successful job', async () => {
    getJobHandler.mockReturnValue(jest.fn().mockResolvedValue(undefined));

    await worker.executeCronJob(job);

    expect(SET).toHaveBeenCalledWith(CRON_HEARTBEAT_KEY, expect.stringMatching(/^\d+$/));
  });

  it('does not record a heartbeat when the job fails', async () => {
    getJobHandler.mockReturnValue(jest.fn().mockRejectedValue(new Error('db down')));

    await expect(worker.executeCronJob(job)).rejects.toThrow('db down');
    expect(SET).not.toHaveBeenCalled();
  });

  it('still reports success when Redis cannot store the heartbeat', async () => {
    getJobHandler.mockReturnValue(jest.fn().mockResolvedValue(undefined));
    SET.mockRejectedValueOnce(new Error('redis down'));

    const result = await worker.executeCronJob(job);

    expect(result).toEqual(expect.objectContaining({ success: true }));
  });
});
