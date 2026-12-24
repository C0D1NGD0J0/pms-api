/**
 * Load test: busy-day traffic. By default 20 users at once for a minute, in the `normal` mix.
 *
 *   npm run test:perf:load                                  (…:staging on staging)
 *   npm run test:perf:load -- --vus=50 --duration=5m        more users, for longer
 *   npm run test:perf:load -- --situation=rentDay           a different mix (lib/scenarios.js)
 *
 * On staging, set PERF_TEST_MODE=true on the API first, or the rate limits answer 429.
 */
import { checkConfig } from './lib/config.js';
import {
  journeyScenarios,
  holdDuration,
  describeRun,
  thresholds,
  peakUsers,
} from './lib/scenarios.js';

export * from './lib/journeys.js';

const peak = peakUsers(20);

export const options = {
  // Keep each VU's login cookie between iterations (k6 clears the jar every iteration by default)
  noCookiesReset: true,
  scenarios: journeyScenarios([
    { duration: '30s', target: peak }, // ramp up
    { duration: holdDuration(), target: peak }, // hold
    { duration: '30s', target: 0 }, // ramp down
  ]),
  thresholds: thresholds(),
};

export function setup() {
  checkConfig();
  console.log(describeRun(peak));
}
