import { Request } from 'express';
import { getClientIp } from '@utils/helpers';

function buildRequest(
  headers: Record<string, string> = {},
  ip?: string,
  remoteAddress?: string
): Request {
  return {
    get: (name: string) => headers[name.toLowerCase()],
    ip,
    socket: { remoteAddress },
  } as unknown as Request;
}

describe('getClientIp', () => {
  it('uses the visitor IP Cloudflare sends in CF-Connecting-IP', () => {
    const req = buildRequest({ 'cf-connecting-ip': '102.89.1.10' }, '172.70.4.4');

    expect(getClientIp(req)).toBe('102.89.1.10');
  });

  it('falls back to req.ip when the request did not come through Cloudflare', () => {
    expect(getClientIp(buildRequest({}, '203.0.113.7'))).toBe('203.0.113.7');
  });

  it('falls back to the socket address when Express has no req.ip', () => {
    expect(getClientIp(buildRequest({}, undefined, '10.0.0.5'))).toBe('10.0.0.5');
  });

  it('returns an empty string when no address is known', () => {
    expect(getClientIp(buildRequest())).toBe('');
  });
});
