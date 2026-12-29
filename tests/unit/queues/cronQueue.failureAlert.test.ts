import { MailType } from '@interfaces/utils.interface';
import { PLATFORM_ALERT_EMAIL } from '@utils/constants';

// Minimal Bull stand-in: records event handlers so tests can fire 'failed' directly
const handlers: Record<string, (...args: any[]) => any> = {};
jest.mock('bull', () =>
  jest.fn().mockImplementation((name: string) => ({
    name,
    on: jest.fn((event: string, cb: any) => {
      if (name !== 'dead-letter-queue') handlers[event] = cb;
    }),
    once: jest.fn(),
    add: jest.fn().mockResolvedValue(undefined),
    clean: jest.fn(),
    process: jest.fn(),
  }))
);

jest.mock('@sentry/node', () => ({
  withScope: jest.fn((callback: (s: unknown) => void) =>
    callback({ setFingerprint: jest.fn(), setTags: jest.fn(), setContext: jest.fn() })
  ),
  captureException: jest.fn(),
}));

const addToEmailQueue = jest.fn().mockResolvedValue(undefined);
jest.mock('@di/setup', () => ({
  container: { resolve: jest.fn(() => ({ addToEmailQueue })) },
}));

import { CronQueue } from '@queues/cron.queue';

// Cron jobs run once (Bull's default attempts is 1), so the first failure is permanent
const cronJob = (jobName: string) => ({
  id: `repeat:cron:${jobName}:1`,
  name: jobName,
  attemptsMade: 1,
  opts: { attempts: 1 },
  data: { jobName, service: 'PaymentCronService' },
});

describe('CronQueue failure alert', () => {
  beforeAll(() => {
    new CronQueue();
  });

  beforeEach(() => {
    addToEmailQueue.mockClear();
  });

  it('emails our inbox when a cron job fails', async () => {
    await handlers.failed(cronJob('payment.auto-payout-vendors'), new Error('Stripe down'));

    expect(addToEmailQueue).toHaveBeenCalledTimes(1);
    expect(addToEmailQueue).toHaveBeenCalledWith(
      MailType.CRON_JOB_FAILED,
      expect.objectContaining({
        to: PLATFORM_ALERT_EMAIL,
        emailType: MailType.CRON_JOB_FAILED,
        data: expect.objectContaining({
          jobName: 'payment.auto-payout-vendors',
          errorMessage: 'Stripe down',
          attemptsMade: 1,
        }),
      })
    );
  });

  it('sends only one email per job within the throttle window', async () => {
    await handlers.failed(cronJob('lease.mark-expired'), new Error('first'));
    await handlers.failed(cronJob('lease.mark-expired'), new Error('second'));

    expect(addToEmailQueue).toHaveBeenCalledTimes(1);
  });

  it('still emails for a different job that fails in the same window', async () => {
    await handlers.failed(cronJob('sms:monthly-quota-reset'), new Error('boom'));
    await handlers.failed(cronJob('guestpass.expire-stale-passes'), new Error('boom'));

    expect(addToEmailQueue).toHaveBeenCalledTimes(2);
  });

  it('does not email while a job still has retries left', async () => {
    const retrying = { ...cronJob('metrics:daily-snapshot'), opts: { attempts: 3 } };

    await handlers.failed(retrying, new Error('boom'));

    expect(addToEmailQueue).not.toHaveBeenCalled();
  });
});
