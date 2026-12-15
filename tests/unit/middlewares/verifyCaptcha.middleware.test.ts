import { envVariables } from '@shared/config';
import { verifyCaptcha } from '@shared/middlewares';
import { BadRequestError } from '@shared/customErrors';
import { NextFunction, Response, Request } from 'express';

const buildRequest = (token?: string) =>
  ({
    ip: '203.0.113.7',
    originalUrl: '/api/v1/auth/signup',
    get: (header: string) => (header === 'x-captcha-token' ? token : undefined),
  }) as unknown as Request;

const turnstileAnswers = (body: unknown) =>
  jest.spyOn(global, 'fetch').mockResolvedValue({ json: async () => body } as Response as any);

describe('verifyCaptcha middleware', () => {
  const originalSecret = envVariables.CAPTCHA.TURNSTILE_SECRET_KEY;
  let next: jest.Mock;

  beforeEach(() => {
    next = jest.fn();
    envVariables.CAPTCHA.TURNSTILE_SECRET_KEY = 'turnstile-secret';
  });

  afterEach(() => {
    envVariables.CAPTCHA.TURNSTILE_SECRET_KEY = originalSecret;
    jest.restoreAllMocks();
  });

  const run = (req: Request) => verifyCaptcha(req, {} as Response, next as NextFunction);

  it('does nothing when no secret is configured (local dev and tests)', async () => {
    envVariables.CAPTCHA.TURNSTILE_SECRET_KEY = '';
    const fetchSpy = jest.spyOn(global, 'fetch');

    await run(buildRequest());

    expect(next).toHaveBeenCalledWith();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a request with no captcha token', async () => {
    await run(buildRequest());

    expect(next.mock.calls[0][0]).toBeInstanceOf(BadRequestError);
  });

  it('rejects a token Cloudflare does not accept', async () => {
    turnstileAnswers({ success: false, 'error-codes': ['invalid-input-response'] });

    await run(buildRequest('bad-token'));

    expect(next.mock.calls[0][0]).toBeInstanceOf(BadRequestError);
  });

  it('lets a valid token through and sends Cloudflare the secret, token and IP', async () => {
    const fetchSpy = turnstileAnswers({ success: true });

    await run(buildRequest('good-token'));

    expect(next).toHaveBeenCalledWith();
    const body = fetchSpy.mock.calls[0][1]?.body as URLSearchParams;
    expect(body.get('secret')).toBe('turnstile-secret');
    expect(body.get('response')).toBe('good-token');
    expect(body.get('remoteip')).toBe('203.0.113.7');
  });

  it('lets the request through when Cloudflare cannot be reached', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('timeout'));

    await run(buildRequest('any-token'));

    expect(next).toHaveBeenCalledWith();
  });
});
