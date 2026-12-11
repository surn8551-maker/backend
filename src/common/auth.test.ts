import { describe, expect, it, vi } from 'vitest';

const mockConfig = vi.hoisted(() => ({
  DEVELOPER_USERNAMES: [] as string[],
}));

vi.mock('../config', () => ({
  config: mockConfig,
}));

import { isDeveloperAccount } from './auth';

describe('isDeveloperAccount', () => {
  it('fails closed when DEVELOPER_USERNAMES is empty', () => {
    mockConfig.DEVELOPER_USERNAMES = [];
    expect(isDeveloperAccount({ role: 'OWNER', username: 'admin@example.com' })).toBe(false);
  });

  it('allows only allowlisted OWNER accounts', () => {
    mockConfig.DEVELOPER_USERNAMES = ['dev_owner'];
    expect(isDeveloperAccount({ role: 'OWNER', username: 'dev_owner' })).toBe(true);
    expect(isDeveloperAccount({ role: 'OWNER', username: 'admin@example.com' })).toBe(false);
    expect(isDeveloperAccount({ role: 'MANAGER', username: 'dev_owner' })).toBe(false);
  });
});
