import { describe, expect, it } from 'vitest';
import { HealthResponse } from './index.js';

describe('HealthResponse', () => {
  it('accepts the documented readiness payload', () => {
    expect(HealthResponse.parse({ status: 'ok' })).toEqual({ status: 'ok' });
  });

  it.each([null, { status: 'starting' }, { status: 'ok', privateData: 'unexpected' }])(
    'rejects an invalid payload %j',
    (payload) => {
      expect(HealthResponse.safeParse(payload).success).toBe(false);
    },
  );
});
