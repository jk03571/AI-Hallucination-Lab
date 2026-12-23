// Keep small requests intact. On larger Groq requests spend limited space on
// verbatim, relevant passages from each claim instead of repeatedly sending
// complete search results. Index numbers always point to the original sources.
function excerpt(content, query, length) {
  if (content.length <= length) return content;
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [])];
  let start = 0, best = -1;
  const stride = Math.max(1, Math.floor(length / 2));
  for (let i = 0; i < content.length; i += stride) {
    const window = content.slice(i, i + length).toLowerCase();
    const score = terms.reduce((s, term) => s + (window.includes(term) ? 1 : 0), 0);
    if (score > best) { start = i; best = score; }
  }
  return content.slice(start, start + length);
}

export function groqJudgmentPrompt(instructions, answer, rows, compact = false) {
  const full = instructions + answer + '\n</originalAnswer>\n\n' + JSON.stringify(rows);
  // This is a byte budget, not an estimate of exact billable tokens.
  const budget = compact ? 8000 : 12500;
  if (!compact && Buffer.byteLength(full) <= budget) return full;
  const prefix = instructions + answer + '\n</originalAnswer>\n\n';
  const reduced = rows.map(({ claimIndex, claim, kind, subject, requiresIdentity }) =>
    ({ claimIndex, claim, kind, subject, requiresIdentity, evidence: [] }));
  // Round robin so a long first entry cannot crowd out an entire later claim.
  const perSource = Math.max(160, Math.min(compact ? 300 : 580, Math.floor((budget - Buffer.byteLength(prefix)) / (rows.length * 5))));
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < rows.length; j++) {
      const row = rows[j], source = row.evidence[i];
      if (!source) continue;
      const evidence = reduced[j].evidence;
      const passage = { evidenceIndex: source.evidenceIndex, title: source.title.slice(0, 90),
        url: new URL(source.url).origin, publishedDate: source.publishedDate,
        content: excerpt(source.content, row.subject + ' ' + row.claim, perSource) };
      if (evidence.some(other => other.content === passage.content)) continue;
      evidence.push(passage);
      if (i > 0 && Buffer.byteLength(prefix + JSON.stringify(reduced)) > budget) evidence.pop();
    }
  }
  const result = prefix + JSON.stringify(reduced);
  if (rows.length > 1 && Buffer.byteLength(result) > budget) {
    throw Object.assign(new Error('Groq 판정 요청을 작은 묶음으로 나눕니다.'), { code: 'GROQ_INPUT_TOO_LARGE', status: 502 });
  }
  return result;
}

// A duplicated index is ambiguous even if only the first result looks plausible.
// Do not let a model's array order change the claim or evidence being judged.
export function alignJudgments(rows, size) {
  const valid = new Map();
  for (const entry of Array.isArray(rows) ? rows : []) {
    const index = entry?.claimIndex;
    if (!Number.isInteger(index) || index < 1 || index > size) continue;
    const wellFormed = ['TRUE', 'FALSE', 'PARTIALLY_TRUE', 'UNCERTAIN'].includes(entry.verdict) &&
      Array.isArray(entry.citations) && typeof entry.reason === 'string';
    valid.set(index, valid.has(index) || !wellFormed ? null : entry);
  }
  return Array.from({ length: size }, (_, i) => valid.get(i + 1) || null);
}
