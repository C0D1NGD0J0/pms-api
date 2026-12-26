import http from 'k6/http';
import { check } from 'k6';

import { PASSWORD, API } from './config.js';

/**
 * Logs in. Auth is cookie-only (no Authorization header): the VU's cookie jar keeps the
 * httpOnly accessToken cookie and sends it on every later request. Returns false on failure.
 */
export function login(email, expectedCuid) {
  const response = http.post(`${API}/auth/login`, JSON.stringify({ email, password: PASSWORD }), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'login' },
  });
  return check(response, {
    'login: 200': (r) => r.status === 200,
    'login: right account': (r) =>
      r.status !== 200 || r.json('activeAccount.cuid') === expectedCuid,
  });
}

// One identity per VU: each scenario's VUs run a single journey. load.js and stress.js set
// noCookiesReset so the login cookie survives from one iteration to the next
let loggedInAs = null;

/** Logs in on the VU's first iteration and reuses that session after. */
export function session(email, expectedCuid) {
  if (loggedInAs !== email) loggedInAs = login(email, expectedCuid) ? email : null;
  return loggedInAs === email;
}

/** After a logout: the next session() call logs in again. */
export function forgetSession() {
  loggedInAs = null;
}
