/**
 * Spike test: the 9 a.m. or launch-day rush. Traffic sits at a low base, jumps to the peak
 * almost at once, holds, then drops back, in the `launch` mix by default (a third of users
 * signing in while the rest use the app).
 *
 *   npm run test:perf:spike                        (npm run test:perf:spike:staging on staging)
 *   npm run test:perf:spike -- --vus=200 --logins=10
 *
 * Watch for: errors or slow pages during the jump (a login rush is bcrypt on the API's main
 * thread, so every endpoint can slow down, not just login), and whether response times
 * return to normal in the recovery stage. Set PERF_TEST_MODE=true on staging first.
 */
import { checkConfig } from './lib/config.js';
import { journeyScenarios, describeRun, thresholds, peakUsers } from './lib/scenarios.js';

export * from './lib/journeys.js';

const peak = peakUsers(100);
const base = Math.max(1, Math.round(peak / 10));

export const options = {
  // Keep each VU's login cookie between iterations (k6 clears the jar every iteration by default)
  noCookiesReset: true,
  scenarios: journeyScenarios(
    [
      { duration: '30s', target: base }, // a quiet start
      { duration: '10s', target: peak }, // the rush: almost everyone at once
      { duration: '1m', target: peak }, // hold the rush
      { duration: '10s', target: base }, // it passes
      { duration: '1m', target: base }, // recovery: are pages fast again?
      { duration: '10s', target: 0 },
    ],
    { defaultSituation: 'launch' }
  ),
  // Looser than load: some slowdown during a spike is expected, failures are not
  thresholds: thresholds({ slack: 3, errorRate: 0.02, checkRate: 0.95 }),
};

export function setup() {
  checkConfig();
  console.log(describeRun(peak, 'launch'));
}
