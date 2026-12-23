import { marked } from 'marked';

const navigation = /^(?:본문|메뉴|검색|목차|콘텐츠)(?:으로)?\s*바로가기$|^(?:로그인|회원가입|장바구니|고객센터|이전|다음|공유|구독|login|sign in|subscribe|skip to content)$/i;
export const compact = value => String(value ?? '').replace(/\s+/g, ' ').trim();

// Parse Markdown as data, never render search-provider HTML. Drop navigation and images.
export function cleanEvidence(value) {
  function plain(tokens) {
    return (tokens || []).map(token => {
      if (['image', 'html', 'code', 'def'].includes(token.type)) return '';
      if (token.type === 'link') {
        const label = plain(token.tokens);
        return navigation.test(compact(label)) || /^(?:javascript:|#)/i.test(token.href) || /^https?:\/\//i.test(label) ? '' : label;
      }
      if (token.type === 'list') return token.items.map(item => plain(item.tokens)).join('\n');
      if (token.type === 'table') return [token.header, ...token.rows].map(row => row.map(cell => plain(cell.tokens)).join(' · ')).join('\n');
      if (token.tokens) return plain(token.tokens) + (['paragraph', 'heading', 'blockquote'].includes(token.type) ? '\n' : '');
      if (['space', 'br', 'hr'].includes(token.type)) return '\n';
      return token.text || '';
    }).join('');
  }
  const text = plain(marked.lexer(String(value || '').slice(0, 16_000)));
  const lines = [...new Set(text.split('\n').map(line => compact(line.replace(/https?:\/\/[^\s]+/g, ''))).filter(line => line && !navigation.test(line)))];
  return lines.join('\n').slice(0, 2200);
}

// Check numerical anchors against direct quotations, not a generated explanation.
// Missing numbers are cause for caution, not proof that the original is false.
function numbers(text) {
  return (compact(text).replace(/(?<=\d),(?=\d{3}(?!\d))/g, '').match(/\d+(?:\.\d+)?/g) || [])
    .map(n => n.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''));
}
function supportedNumbers(text, citations) {
  const available = new Set(citations.flatMap(c => numbers(c.quote)));
  return numbers(text).every(n => available.has(n));
}

export function normalizeJudgment(item, judgment = {}) {
  // Only references to supplied sources with a verbatim passage survive. This checks
  // provenance; the model still performs semantic entailment and identity matching.
  const rawCitations = (Array.isArray(judgment.citations) ? judgment.citations : []).slice(0, 25).flatMap(citation => {
    if (!citation || typeof citation !== 'object') return [];
    const index = Number(citation.evidenceIndex);
    const source = item.evidence[index - 1];
    const quote = compact(citation.quote);
    const relation = citation.relation;
    if (typeof citation.quote !== 'string' || typeof citation.evidenceIndex !== 'number' || !Number.isInteger(index) || !source || quote.length < 8 || quote.length > 600 ||
        !compact(source.content).includes(quote) || !['supporting', 'contradicting'].includes(relation) ||
        (item.requiresIdentity && citation.identityMatched !== true)) return [];
    return [{ evidenceIndex: index, quote, relation, explanation: compact(citation.explanation).slice(0, 400) }];
  });
  const citations = rawCitations.filter(c => !rawCitations.some(other =>
    other.evidenceIndex === c.evidenceIndex && other.quote === c.quote && other.relation !== c.relation));
  const supporting = [...new Set(citations.filter(c => c.relation === 'supporting').map(c => c.evidenceIndex))];
  const contradicting = [...new Set(citations.filter(c => c.relation === 'contradicting').map(c => c.evidenceIndex))];
  const proposed = typeof judgment.correction === 'string' ? compact(judgment.correction) : '';
  const hasCorrection = proposed && proposed !== compact(item.claim);
  const originalSupported = supportedNumbers(item.claim, citations.filter(c => c.relation === 'supporting'));
  const correctionSupported = hasCorrection && proposed.length <= 1500 && supportedNumbers(proposed, citations);
  const explanation = typeof judgment.reason === 'string' ? compact(judgment.reason) : '';
  const disputesOriginal = /(?:원문|주장|원래\s*답변)[^.!?]{0,42}(?:틀렸|틀리|잘못|오류(?:입|이|다)|맞지\s*않|사실이\s*아니)/.test(explanation);
  const permitted = { TRUE: supporting.length > 0 && !contradicting.length && originalSupported && !hasCorrection && !disputesOriginal,
    FALSE: contradicting.length > 0 && !supporting.length,
    PARTIALLY_TRUE: supporting.length > 0 && contradicting.length > 0, UNCERTAIN: true };
  const verdict = Object.hasOwn(permitted, judgment.verdict) && permitted[judgment.verdict] ? judgment.verdict : 'UNCERTAIN';
  const downgraded = verdict !== judgment.verdict;
  const reason = !item.evidence.length ? '관련된 검색 근거를 확보하지 못했습니다. 검색되지 않았다는 사실만으로 거짓이나 존재하지 않는다고 판단할 수 없습니다.'
    : downgraded && judgment.verdict === 'TRUE' && !originalSupported ? '인용한 자료에서 원문에 적힌 수치 또는 날짜를 모두 확인할 수 없습니다.'
    : downgraded && (hasCorrection || supporting.length && contradicting.length) ? '원문에 대한 판정과 수정 내용 또는 인용 근거가 서로 맞지 않아 결론을 보류했습니다.'
    : downgraded ? '제공된 자료에서 이 내용에 직접 대응하는 인용 근거를 확인하지 못했습니다. 관련 자료가 있다는 것과 사실 확인이 완료됐다는 것은 다릅니다.'
    : explanation.slice(0, 1500) || ({ TRUE: '직접 인용한 자료가 원문을 뒷받침합니다.', FALSE: '인용한 자료가 원문과 모순됩니다.',
        PARTIALLY_TRUE: '원문의 일부는 근거와 일치하지만 다른 부분은 다릅니다.' })[verdict] || '검색된 근거만으로 확정하기 어렵습니다.';
  const evidence = item.evidence.map((source, index) => {
    const passages = downgraded ? [] : citations.filter(c => c.evidenceIndex === index + 1);
    const support = passages.some(c => c.relation === 'supporting');
    const contradiction = passages.some(c => c.relation === 'contradicting');
    return { ...source, evidenceIndex: index + 1, passages,
      relation: support && contradiction ? 'mixed' : support ? 'supporting' : contradiction ? 'contradicting' : 'context' };
  });
  return { ...item, status: 'verified', verdict, evidence,
    confidence: verdict === 'UNCERTAIN' ? 0 : Math.max(0, Math.min(100, Number(judgment.confidence) || 0)),
    reason, supportingEvidence: downgraded ? [] : supporting, contradictingEvidence: downgraded ? [] : contradicting,
    correction: ['FALSE', 'PARTIALLY_TRUE'].includes(verdict) && correctionSupported ? proposed : '' };
}

export function summarize(claims) {
  const counts = { TRUE: 0, FALSE: 0, PARTIALLY_TRUE: 0, UNCERTAIN: 0 };
  const verified = claims.filter(item => item.status === 'verified');
  verified.forEach(item => counts[item.verdict]++);
  const checkable = counts.TRUE + counts.FALSE + counts.PARTIALLY_TRUE;
  const correctedFacts = verified.flatMap(item => {
    const text = item.verdict === 'TRUE' ? item.answerText || item.claim : ['FALSE', 'PARTIALLY_TRUE'].includes(item.verdict) ? item.correction : '';
    return text ? [{ claimId: item.id, subject: item.subject, text, original: item.claim, corrected: item.verdict !== 'TRUE' }] : [];
  });
  return { counts, totalClaims: claims.length, verifiedClaims: verified.length, unverifiedClaims: claims.length - verified.length,
    verificationCoverage: claims.length ? Math.round(verified.length / claims.length * 1000) / 10 : 0,
    hallucinationRate: checkable ? Math.round(counts.FALSE / checkable * 100) : 0,
    rateDenominator: checkable, correctedFacts,
    verifiedAnswer: correctedFacts.map(item => item.text).join('\n') || '현재 근거로 확인하거나 수정할 수 있는 사실이 없습니다.' };
}
