export interface TextSegment {
  text: string;
  match: boolean;
}

/**
 * Splits `text` into segments, marking each case-insensitive occurrence of `query`.
 * Used to highlight search hits; an empty query yields the text as one plain segment.
 */
export function splitMatches(text: string, query: string): TextSegment[] {
  if (!query) return text ? [{ text, match: false }] : [];
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const segments: TextSegment[] = [];
  let pos = 0;
  for (let hit = haystack.indexOf(needle); hit !== -1; hit = haystack.indexOf(needle, pos)) {
    if (hit > pos) segments.push({ text: text.slice(pos, hit), match: false });
    segments.push({ text: text.slice(hit, hit + needle.length), match: true });
    pos = hit + needle.length;
  }
  if (pos < text.length) segments.push({ text: text.slice(pos), match: false });
  return segments;
}
