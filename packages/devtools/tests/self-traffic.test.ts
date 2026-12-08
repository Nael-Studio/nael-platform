import { afterEach, describe, expect, it } from 'bun:test';
import { isDevtoolsContext, isDevtoolsRequest, setDevtoolsBasePath } from '../src/self-traffic';

describe('devtools self-traffic filter', () => {
  afterEach(() => setDevtoolsBasePath(undefined));

  it('matches the dashboard page and its API, not lookalike app paths', () => {
    setDevtoolsBasePath('/__nael');
    expect(isDevtoolsRequest({ url: 'http://localhost:4000/__nael' })).toBe(true);
    expect(isDevtoolsRequest({ url: 'http://localhost:4000/__nael/api/metrics?x=1' })).toBe(true);
    expect(isDevtoolsRequest({ url: 'http://localhost:4000/__naelx/api' })).toBe(false);
    expect(isDevtoolsRequest({ url: 'http://localhost:4000/orders' })).toBe(false);
  });

  it('is off until a base path is set and tolerates contexts without a request', () => {
    expect(isDevtoolsRequest({ url: '/__nael/api/metrics' })).toBe(false);
    setDevtoolsBasePath('/__nael');
    expect(isDevtoolsContext({})).toBe(false);
    expect(isDevtoolsContext({ getRequest: () => ({ url: '/__nael/api/panels' }) })).toBe(true);
  });
});
