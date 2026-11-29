import { describe, expect, it } from 'vitest';
import { syncDescriptions } from '../../src/bot/profile';
import { profile } from '../../src/copy';

function fakeApi(short: string, long: string) {
  const writes: string[] = [];
  return {
    writes,
    api: {
      getMyShortDescription: () => Promise.resolve({ short_description: short }),
      setMyShortDescription: (text?: string) => {
        writes.push(`short:${text}`);
        return Promise.resolve(true as const);
      },
      getMyDescription: () => Promise.resolve({ description: long }),
      setMyDescription: (text?: string) => {
        writes.push(`long:${text}`);
        return Promise.resolve(true as const);
      },
    },
  };
}

describe('syncDescriptions', () => {
  it('writes both texts when they differ', async () => {
    const { api, writes } = fakeApi('', 'old');
    expect(await syncDescriptions(api)).toBe(true);
    expect(writes).toEqual([`short:${profile.shortDescription}`, `long:${profile.description}`]);
  });

  it('writes nothing when both already match', async () => {
    const { api, writes } = fakeApi(profile.shortDescription, profile.description);
    expect(await syncDescriptions(api)).toBe(false);
    expect(writes).toEqual([]);
  });
});
