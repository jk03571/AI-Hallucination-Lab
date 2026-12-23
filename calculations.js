// Only complete, explicit constant-power calculations are deterministic.
// Do not infer operating hours from panel ratings or actual production data.
const num = String.raw`(\d{1,9}(?:,\d{3})?(?:\.\d{1,6})?)`;
const pattern = new RegExp(
  '^' + num + String.raw`\s*(W|kW|MW)\s*(?:의\s*(?:(?:일정한\s*)?(?:소비)?전력|(?:AI\s*)?(?:서버|기기|전구|전자기기)가))?\s*(?:×|[xX*·]|에|(?:으)?로|를|을)?\s*` +
  num + String.raw`\s*(시간|분|h|min)\s*(?:동안\s*)?(?:일정하게\s*|일정한\s*전력으로\s*)?(?:[을를]\s*)?` +
  String.raw`(?:=|곱하면|곱한\s*값은|(?:발전|작동|가동|사용|소비)(?:한다면|하면|했을\s*때|할\s*때))\s*` +
  String.raw`(?:(?:생산되는|생산한|소비하는|소비한)\s*)?(?:(?:전기\s*에너지|전력량|발전량|에너지)(?:는|은|가|이)\s*)?(?:총\s*)?` +
  num + String.raw`\s*(Wh|kWh|MWh)\s*(?:이다|입니다|가?\s*된다|가?\s*됩니다|(?:의\s*전기\s*에너지)?(?:를|을)\s*(?:생산|소비|사용)(?:한다|합니다))?[.!。]?$`, 'u');
const factors = { W: 1, kW: 1000, MW: 1_000_000 };
const asNumber = s => Number(s.replaceAll(',', ''));

export function powerCalculation(text) {
  const parsed = pattern.exec(text.replace(/\*\*|__/g, '').trim());
  if (!parsed) return null;
  const [, power, unit, duration, time, claimed, energy] = parsed;
  const hours = asNumber(duration) / (['분', 'min'].includes(time) ? 60 : 1);
  const expected = asNumber(power) * factors[unit] * hours / factors[energy.slice(0, -1)];
  // Avoid declaring a rounded or out-of-range last digit false.
  const value = Number(expected.toFixed(8));
  if (!Number.isSafeInteger(Math.trunc(value)) || Math.abs(value - expected) > 1e-12 * Math.abs(expected) ||
      (value !== 0 && value < 1e-6)) return null;
  const correct = value === asNumber(claimed);
  const equation = power + unit + ' × ' + duration + time + ' = ' + value + energy;
  const sentence = power + unit + '의 일정한 전력으로 ' + duration + time + ' 동안 작동할 때의 전력량은 ' + value + energy + '입니다.';
  return { status: 'verified', method: 'calculation', equation, answerText: sentence,
    verdict: correct ? 'TRUE' : 'FALSE', confidence: null, correction: correct ? '' : sentence,
    reason: '전력량은 일정한 전력과 사용 시간을 곱해 구합니다. ' + equation + (correct ? '로 원문과 일치합니다.' : '이므로 원문의 ' + claimed + energy + '와 다릅니다.'),
    evidence: [], supportingEvidence: [], contradictingEvidence: [] };
}
