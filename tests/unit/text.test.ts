import { describe, expect, it } from 'vitest';
import { cutTitle, truncate } from '../../src/text';

/** encodeURIComponent throws on a lone surrogate, which Telegram would refuse too. */
const wellFormed = (text: string): boolean => {
  try {
    encodeURIComponent(text);
    return true;
  } catch {
    return false;
  }
};

describe('truncate', () => {
  it('cuts at the limit and ends in an ellipsis', () => {
    expect(truncate('abcdefghij', 6)).toBe('abcde…');
    expect(truncate('abc', 6)).toBe('abc');
  });

  it('never splits an emoji at the cut', () => {
    const result = truncate('abcd😀efgh', 6);
    expect(wellFormed(result)).toBe(true);
    expect(result).toBe('abcd…');
  });

  it('keeps an emoji that fits whole', () => {
    expect(truncate('abc😀efgh', 7)).toBe('abc😀e…');
  });
});

describe('cutTitle', () => {
  it('never splits an emoji at the cut, when there is no space to step back to', () => {
    const result = cutTitle(`${'x'.repeat(40)}😀zzzz`);
    expect(wellFormed(result)).toBe(true);
    expect(result).toBe(`${'x'.repeat(40)}…`);
  });

  it('still steps back to a word boundary', () => {
    expect(cutTitle('Research prices for printing the UzSU flag and banners')).toBe('Research prices for printing the UzSU…');
  });

  it('leaves a short title alone', () => {
    expect(cutTitle('Order  the\nbanners')).toBe('Order the banners');
  });
});
