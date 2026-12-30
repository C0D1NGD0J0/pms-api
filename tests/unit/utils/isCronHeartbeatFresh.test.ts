import { isCronHeartbeatFresh } from '@utils/helpers';
import { CRON_HEARTBEAT_MAX_AGE_MS } from '@utils/constants';

describe('isCronHeartbeatFresh', () => {
  const now = 1_800_000_000_000;

  it('is fresh when a cron job finished recently', () => {
    expect(isCronHeartbeatFresh(now - 15 * 60 * 1000, now)).toBe(true);
  });

  it('is still fresh one millisecond before the max age', () => {
    expect(isCronHeartbeatFresh(now - CRON_HEARTBEAT_MAX_AGE_MS + 1, now)).toBe(true);
  });

  it('is stale once no job has finished for the max age', () => {
    expect(isCronHeartbeatFresh(now - CRON_HEARTBEAT_MAX_AGE_MS, now)).toBe(false);
  });

  it('is stale when no heartbeat was ever recorded', () => {
    expect(isCronHeartbeatFresh(null, now)).toBe(false);
  });
});
