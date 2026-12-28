// A message that starts with "//" escapes its first slash, like "\" in a string literal:
// the text the model receives starts with a single "/" and is not interpreted as a command.

/** Where the first non-whitespace character is, or -1 when the text is blank. */
function firstNonSpace(text: string): number {
  for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i])) return i;
  return -1;
}

export function isEscapedLeadingSlash(text: string): boolean {
  const at = firstNonSpace(text);
  return at >= 0 && text[at] === '/' && text[at + 1] === '/';
}

/** Remove the extra slash of a leading "//"; other text, including "://", stays untouched. */
export function unescapeLeadingSlash(text: string): string {
  if (!isEscapedLeadingSlash(text)) return text;
  const at = firstNonSpace(text);
  return text.slice(0, at) + text.slice(at + 1);
}

/** Escape a leading "/" so the text is a literal path rather than a command. */
export function escapeLeadingSlash(text: string): string {
  const at = firstNonSpace(text);
  if (at < 0 || text[at] !== '/') return text;
  return text.slice(0, at) + '/' + text.slice(at);
}
