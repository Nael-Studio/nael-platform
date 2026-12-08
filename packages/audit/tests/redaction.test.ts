import { describe, expect, it } from 'bun:test';
import {
  createRedactor,
  isSensitiveKey,
  looksLikeCredential,
  maskUriCredentials,
  redact,
  redactPayload,
  summarizePayload,
} from '../src';

describe('isSensitiveKey', () => {
  it('matches deny-listed substrings case-insensitively', () => {
    for (const key of ['password', 'dbPassword', 'JWT_SECRET', 'apiKey', 'x-api-key', 'accessToken', 'Authorization', 'clientSecret', 'connectionString', 'sessionCookie', 'privateKey']) {
      expect(isSensitiveKey(key)).toBe(true);
    }
  });

  it('matches short names only exactly, so identifiers survive', () => {
    expect(isSensitiveKey('pat')).toBe(true);
    expect(isSensitiveKey('key')).toBe(true);
    expect(isSensitiveKey('projectKey')).toBe(false);
    expect(isSensitiveKey('passengerCount')).toBe(false);
    expect(isSensitiveKey('path')).toBe(false);
    expect(isSensitiveKey('name')).toBe(false);
  });

  it('is configurable', () => {
    expect(isSensitiveKey('nationalId', { extraKeys: ['nationalid'] })).toBe(true);
    expect(isSensitiveKey('password', { keys: ['custom'] })).toBe(false);
    expect(isSensitiveKey('key', { exactKeys: [] })).toBe(false);
  });
});

describe('looksLikeCredential', () => {
  it('detects credential-shaped values', () => {
    expect(looksLikeCredential('Bearer abcdefghijklmnop')).toBe(true);
    expect(looksLikeCredential('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl')).toBe(true);
    expect(looksLikeCredential('ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe(true);
    expect(looksLikeCredential('AKIAABCDEFGHIJKLMNOP')).toBe(true);
    expect(looksLikeCredential('a'.repeat(52))).toBe(true);
    expect(looksLikeCredential('-----BEGIN RSA PRIVATE KEY-----\nabc')).toBe(true);
  });

  it('leaves ordinary text alone', () => {
    expect(looksLikeCredential('Add a member to the platform team')).toBe(false);
    expect(looksLikeCredential('short')).toBe(false);
    expect(looksLikeCredential('3f2a9c1e-4b5d-4e6f-8a7b-9c0d1e2f3a4b')).toBe(false);
  });
});

describe('redact', () => {
  it('redacts sensitive keys recursively, including inside arrays', () => {
    const { value, redactedCount } = redact({
      name: 'svc',
      config: { password: 'p', nested: [{ token: 't', label: 'ok' }] },
    });
    expect(value).toEqual({
      name: 'svc',
      config: { password: '[redacted]', nested: [{ token: '[redacted]', label: 'ok' }] },
    });
    expect(redactedCount).toBe(2);
  });

  it('redacts credential-shaped values under innocent keys and masks URI credentials', () => {
    const { value } = redact({ note: 'Bearer abcdefghijklmnopqrstu', uri: 'mongodb://admin:pw@db:27017/app' });
    expect(value).toEqual({ note: '[redacted]', uri: 'mongodb://[redacted]@db:27017/app' });
    expect(maskUriCredentials('https://example.com/x')).toBe('https://example.com/x');
  });

  it('applies depth, array and string caps and flags truncation', () => {
    const deep = { a: { b: { c: { d: 1 } } } };
    expect(redact(deep, { maxDepth: 2 })).toMatchObject({ value: { a: { b: '[depth limit]' } }, truncated: true });

    const list = redact(Array.from({ length: 30 }, (_, i) => i), { maxArrayLength: 3 });
    expect(list.value).toEqual([0, 1, 2, '… 27 more']);
    expect(list.truncated).toBe(true);

    const text = redact('x '.repeat(20), { maxStringLength: 4 });
    expect(text.value).toBe('x x … (40 chars)');
  });

  it('handles cycles, dates, binary, bigint, functions and maps', () => {
    const cyclic: Record<string, unknown> = { id: 1 };
    cyclic.self = cyclic;
    const at = new Date('2026-01-01T00:00:00Z');
    const { value } = redact({
      cyclic,
      at,
      bytes: new Uint8Array(4),
      big: 10n,
      fn: () => 1,
      map: new Map([['secret', 's'], ['plain', 'p']]),
    });
    expect(value).toEqual({
      cyclic: { id: 1, self: '[circular]' },
      at: '2026-01-01T00:00:00.000Z',
      bytes: '[binary 4 bytes]',
      big: '10',
      map: { secret: '[redacted]', plain: 'p' },
    });
  });
});

describe('redactPayload', () => {
  it('returns nothing for mode none', () => {
    expect(redactPayload({ a: 1 }, 'none')).toBeUndefined();
  });

  it('keeps top-level scalars only in summary mode', () => {
    expect(summarizePayload({ id: 'x', count: 2, items: [1, 2], meta: { a: 1 }, password: 'p' })).toEqual({
      id: 'x',
      count: 2,
      items: '[2 items]',
      meta: '[object]',
      password: '[redacted]',
    });
  });

  it('falls back to a summary, then a note, over the byte cap', () => {
    const big = { id: 'x', blob: 'y '.repeat(30), list: Array.from({ length: 20 }, () => 'z '.repeat(200)) };
    const shrunk = redactPayload(big, 'full', { maxBytes: 200 }) as Record<string, unknown>;
    expect(shrunk._truncated).toBe(true);
    expect(shrunk.list).toBe('[20 items]');

    const tooBig = redactPayload({ a: 'q '.repeat(300) }, 'full', { maxBytes: 50, maxStringLength: 10_000 });
    expect(tooBig).toEqual({ note: '[payload too large to record]', _truncated: true });
  });

  it('flags a structurally truncated payload', () => {
    const result = redactPayload({ list: [1, 2, 3, 4] }, 'full', { maxArrayLength: 2 });
    expect(result).toEqual({ list: [1, 2, '… 2 more'], _truncated: true });
  });
});

describe('createRedactor', () => {
  it('binds options once', () => {
    const redactor = createRedactor({ extraKeys: ['iban'] });
    expect(redactor.isSensitiveKey('ibanNumber')).toBe(true);
    expect(redactor.payload({ iban: 'x', ok: 1 })).toEqual({ iban: '[redacted]', ok: 1 });
  });
});
