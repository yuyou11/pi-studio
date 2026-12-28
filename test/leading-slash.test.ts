import { describe, expect, it } from 'vitest';
import { escapeLeadingSlash, isEscapedLeadingSlash, unescapeLeadingSlash } from '../src/shared/leading-slash';

describe('leading slash escapes', () => {
  it('uses // for a literal leading slash and leaves other slashes alone', () => {
    expect(isEscapedLeadingSlash('//home/shark')).toBe(true);
    expect(isEscapedLeadingSlash('  //home/shark')).toBe(true);
    expect(isEscapedLeadingSlash('/home/shark')).toBe(false);
    expect(isEscapedLeadingSlash('https://example.test/home')).toBe(false);

    expect(unescapeLeadingSlash('//home/shark')).toBe('/home/shark');
    expect(unescapeLeadingSlash('  //home/shark')).toBe('  /home/shark');
    expect(unescapeLeadingSlash('/home/shark')).toBe('/home/shark');
    expect(unescapeLeadingSlash('https://example.test/home')).toBe('https://example.test/home');
  });

  it('escapes a literal path for the message start', () => {
    expect(escapeLeadingSlash('/home/shark')).toBe('//home/shark');
    expect(escapeLeadingSlash('C:\\Users\\shark')).toBe('C:\\Users\\shark');
    expect(escapeLeadingSlash('look /home/shark')).toBe('look /home/shark');
  });
});
