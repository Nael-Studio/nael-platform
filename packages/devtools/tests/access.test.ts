import { describe, expect, it } from 'bun:test';
import { setClientAddress } from '@nl-framework/http';
import {
  checkDevtoolsAccess,
  DEVTOOLS_ACTION_HEADER,
  isLocalHostHeader,
  isLoopbackAddress,
} from '../src/http/access';

const request = (
  options: { address?: string; host?: string; origin?: string; method?: string; action?: boolean } = {},
) => {
  const headers = new Headers();
  headers.set('host', options.host ?? 'localhost:3000');
  if (options.origin) headers.set('origin', options.origin);
  if (options.action) headers.set(DEVTOOLS_ACTION_HEADER, '1');
  const req = new Request('http://localhost:3000/__nael/api/config', {
    method: options.method ?? 'GET',
    headers,
  });
  const address = 'address' in options ? options.address : '127.0.0.1';
  if (address) setClientAddress(req, address);
  return req;
};

const local = { allowRemote: false };

describe('checkDevtoolsAccess', () => {
  it('serves loopback clients on a local Host', () => {
    expect(checkDevtoolsAccess(request(), local)).toBeNull();
    expect(checkDevtoolsAccess(request({ address: '::1', host: '[::1]:3000' }), local)).toBeNull();
    expect(checkDevtoolsAccess(request({ host: 'api.localhost:3000' }), local)).toBeNull();
  });

  it('refuses remote peers and unknown peers by default', () => {
    expect(checkDevtoolsAccess(request({ address: '10.1.2.3' }), local)?.status).toBe(403);
    expect(checkDevtoolsAccess(request({ address: undefined }), local)?.status).toBe(403);
  });

  it('refuses a non-local Host (DNS rebinding, proxied traffic)', () => {
    expect(checkDevtoolsAccess(request({ host: 'evil.example' }), local)?.status).toBe(403);
    expect(checkDevtoolsAccess(request({ host: 'app.example.com' }), local)?.status).toBe(403);
  });

  it('refuses cross-origin requests even when remote access is allowed', () => {
    expect(checkDevtoolsAccess(request({ origin: 'https://evil.example' }), local)?.status).toBe(403);
    expect(
      checkDevtoolsAccess(request({ address: '10.1.2.3', origin: 'https://evil.example' }), { allowRemote: true })
        ?.status,
    ).toBe(403);
    expect(checkDevtoolsAccess(request({ origin: 'http://localhost:3000' }), local)).toBeNull();
  });

  it('requires the action header on state-changing requests', () => {
    expect(checkDevtoolsAccess(request({ method: 'POST' }), local)?.status).toBe(403);
    expect(checkDevtoolsAccess(request({ method: 'DELETE' }), local)?.status).toBe(403);
    expect(checkDevtoolsAccess(request({ method: 'POST', action: true }), local)).toBeNull();
  });

  it('allowRemote lifts the peer and Host checks', () => {
    expect(checkDevtoolsAccess(request({ address: '10.1.2.3', host: 'app.example.com' }), { allowRemote: true })).toBeNull();
  });
});

describe('address helpers', () => {
  it('recognises loopback peers and local hosts', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('192.168.1.2')).toBe(false);
    expect(isLocalHostHeader('127.0.0.1:8080')).toBe(true);
    expect(isLocalHostHeader('localhost.evil.com')).toBe(false);
  });
});
