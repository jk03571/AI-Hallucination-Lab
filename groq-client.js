import { emitLog } from './verification-logs.js';
import { retryAfterMs } from './gemini-client.js';

// Gemini uses uppercase types; Groq strict mode requires standard JSON Schema
// and disallows unknown properties at every object level.
export function toGroqSchema(schema) {
  const result = { ...schema, type: schema.type.toLowerCase() };
  if (schema.properties) {
    result.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => [name, toGroqSchema(value)]));
    result.additionalProperties = false;
  }
  if (schema.items) result.items = toGroqSchema(schema.items);
  return result;
}

const failure = (message, status, code, retryAfterMs) => Object.assign(new Error(message), { status, code, retryAfterMs });

export async function requestGroq({ prompt, schema, purpose, model, key, gate, usage, parseJson }) {
  if (!key) throw failure('Groq API 키를 설정해주세요.', 503, 'GROQ_AUTH');
  const transient = new Set([500, 502, 503, 504]);
  const maxAttempts = 2; // Retry only temporary provider server errors, not bad requests or 429.
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    emitLog('groqQueued', { purpose });
    const quota = await gate.acquire(purpose);
    usage.groqCalls++;
    emitLog('groqCall', { purpose, calls: usage.groqCalls, ...quota });
    console.log(`[verify ${usage.requestId}] Groq call=${usage.groqCalls} purpose=${purpose} attempt=${attempt} daily=${quota.dailyUsed}/${quota.rpd}`);
    let response;
    try {
      response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', signal: AbortSignal.timeout(60_000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model, messages: [{ role: 'user', content: prompt }],
          reasoning_effort: 'low',
          max_completion_tokens: 8192,
          response_format: { type: 'json_schema', json_schema: { name: 'verification', strict: true, schema: toGroqSchema(schema) } }
        })
      });
    } catch {
      console.warn(`[groq] connection error purpose=${purpose} attempt=${attempt}`);
      throw failure('Groq API에 연결하지 못했습니다.', 502, 'GROQ_NETWORK');
    }
    if (!response.ok) {
      // Provider bodies can echo prompts or secrets. Log status and phase only.
      await response.arrayBuffer().catch(() => {});
      console.warn(`[groq] upstream HTTP ${response.status} purpose=${purpose} attempt=${attempt}`);
      emitLog('groqUpstreamError', { purpose, status: response.status });
      if (response.status === 429) {
        const delay = Math.max(retryAfterMs(response), 60_100);
        await gate.cooldown(delay);
        throw failure('Groq API 요청 한도에 도달했습니다. 잠시 후 다시 시도해주세요.', 429, 'GROQ_RATE_LIMIT', delay);
      }
      if ([401, 403].includes(response.status)) throw failure('Groq API 키 또는 접근 권한을 확인해주세요.', 502, 'GROQ_AUTH');
      if ([400, 413, 422].includes(response.status)) {
        throw failure('Groq가 분석 요청 형식을 거부했습니다. 모델 설정 또는 출력 스키마를 점검해야 합니다.', 502, 'GROQ_BAD_REQUEST');
      }
      if (transient.has(response.status) && attempt < maxAttempts) {
        emitLog('groqRetry', { purpose, attempt });
        await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        continue;
      }
      throw failure('Groq 분석 요청에 실패했습니다. 잠시 후 다시 시도해주세요.', 502, 'GROQ_ERROR');
    }
    const data = await response.json().catch(() => null);
    const choice = data?.choices?.[0];
    const output = choice?.message?.content;
    if (typeof output !== 'string' || !output.trim() || choice.finish_reason === 'length') {
      console.warn(`[groq] incomplete output purpose=${purpose} finish_reason=${String(choice?.finish_reason || 'missing')}`);
      throw failure('Groq 분석 결과가 잘렸거나 응답 형식이 올바르지 않습니다.', 502, 'GROQ_INVALID_RESPONSE');
    }
    const result = parseJson(output);
    emitLog('groqSuccess', { purpose });
    return result;
  }
}
