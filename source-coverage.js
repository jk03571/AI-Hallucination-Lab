// Map normalized text back to exact input offsets, including Markdown emphasis.
function projection(text) {
  const offsets = [];
  let plain = '';
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('**', i) || text.startsWith('__', i)) { i++; continue; }
    if (/\s/u.test(text[i])) {
      if (!plain || plain.endsWith(' ')) continue;
      plain += ' ';
    } else plain += text[i];
    offsets.push(i);
  }
  return { plain: plain.trimEnd(), offsets };
}

export function originalCoverage(answer) {
  const source = projection(answer);
  const covered = new Uint8Array(answer.length);
  function find(quote) {
    const needle = projection(String(quote ?? '')).plain;
    if (!needle || !/[\p{L}\p{N}]/u.test(needle)) return null;
    let first = null;
    for (let index = source.plain.indexOf(needle); index !== -1; index = source.plain.indexOf(needle, index + needle.length)) {
      // Reject a substring of another number, even across an emphasis marker.
      const before = source.plain.slice(Math.max(0, index - 2), index);
      const after = source.plain.slice(index + needle.length, index + needle.length + 2);
      if ((/^\d/.test(needle) && /(?:\d[.,]?|[+−-])$/.test(before)) ||
          (/\d$/.test(needle) && /^[.,]?\d/.test(after))) continue;
      const start = source.offsets[index];
      const end = source.offsets[index + needle.length - 1] + 1;
      covered.fill(1, start, end);
      first ??= answer.slice(start, end);
    }
    return first;
  }
  function gaps() {
    const missing = [];
    // Keep each sentence/line and its context; decimal points do not split sentences.
    for (const match of answer.matchAll(/[^\r\n]+/g)) {
      for (const sentence of match[0].matchAll(/.*?(?:[.!?。！？](?=\s|$)|$)/gu)) {
        if (!sentence[0]) continue;
        const start = match.index + sentence.index;
        const end = start + sentence[0].length;
        let pos = start;
        while (pos < end) {
          if (covered[pos]) { pos++; continue; }
          const from = pos;
          while (pos < end && !covered[pos]) pos++;
          const quote = answer.slice(from, pos).trim();
          if (!/[\p{L}\p{N}]/u.test(quote)) continue;
          missing.push({ quote, context: sentence[0].trim() });
        }
      }
    }
    return missing;
  }
  return { find, gaps };
}
