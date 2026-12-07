import { expect, it } from 'vitest';
import { LOCAL_CHANNEL_VISIBILITY } from '../src/local-web/access-policy.js';
it('keeps assist private', () => {
  expect(LOCAL_CHANNEL_VISIBILITY.assist).toBe('operator');
});
