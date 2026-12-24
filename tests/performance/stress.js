/**
 * Stress test: ramps in steps to the peak (100 users by default) to find where the API starts
 * to slow down or fail.
 * Thresholds are looser: the goal is to find the limit, not to pass.
 *
 *   npm run test:perf:stress          (npm run test:perf:stress:staging on staging)
 *   npm run test:perf:stress -- --vus=300 --situation=dashboards
 *
 * Watch for: the user count where p95 passes 2s, where errors start, and whether the API
 * recovers during the ramp down. Set PERF_TEST_MODE=true on staging first.
 */
import { checkConfig } from './lib/config.js';
import { journeyScenarios, describeRun, thresholds, peakUsers } from './lib/scenarios.js';

export * from './lib/journeys.js';

// Climbs in steps to the peak (100 users by default, --vus to change it)
const peak = peakUsers(100);
const atPercent = (percent) => Math.round((peak * percent) / 100);

export const options = {
  // Keep each VU's login cookie between iterations (k6 clears the jar every iteration by default)
  noCookiesReset: true,
  scenarios: journeyScenarios([
    { duration: '1m', target: atPercent(20) }, // normal load
    { duration: '3m', target: atPercent(50) }, // high load
    { duration: '3m', target: peak }, // find the ceiling
    { duration: '3m', target: peak }, // hold at peak
    { duration: '2m', target: 0 }, // does it recover?
  ]),
  thresholds: thresholds({ slack: 4, errorRate: 0.05, checkRate: 0.85 }),
};

export function setup() {
  checkConfig();
  console.log(describeRun(peak));
}
