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

// Keep provider diagnostics bounded to fixed labels, never echo the response body.
function rejectionKind(status, error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (status === 413 || ['context_length_exceeded', 'request_too_large'].includes(code) ||
      /maximum context length|request too large|input.{0,30}too (?:large|long)/i.test(message)) return 'size';
  if (['model_not_found', 'model_decommissioned'].includes(code) || status === 404) return 'model';
  if (['json_validate_failed', 'tool_use_failed', 'invalid_json_schema'].includes(code)) return 'schema';
  if (status === 429) return 'quota';
  if (status >= 500) return 'server';
  return 'format';
}

function matchesSchema(value, schema) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        (schema.required || []).every(key => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, child]) =>
          Object.hasOwn(schema.properties || {}, key) && matchesSchema(child, schema.properties[key]));
    case 'array': return Array.isArray(value) && value.every(child => matchesSchema(child, schema.items));
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    default: return false;
  }
}

const failure = (message, status, code, retryAfterMs) => Object.assign(new Error(message), { status, code, retryAfterMs });

export async function requestGroq({ prompt, schema, purpose, model, key, gate, usage, parseJson, maxOutput = 8192 }) {
  if (!key) throw failure('Groq API 키를 설정해주세요.', 503, 'GROQ_AUTH');
  const transient = new Set([500, 502, 503, 504]);
  const jsonSchema = toGroqSchema(schema);
  const strictModels = new Set(['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'meta-models/muse-spark-open']);
  let jsonMode = usage.groqJsonMode === true || !strictModels.has(model);
  let transientRetried = false;
  // Cap the entire verification as well as this request (including split batches).
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (usage.groqCalls >= 6) throw failure('이번 검증의 Groq 재요청 상한에 도달했습니다.', 429, 'GROQ_CALL_LIMIT');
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
          model,
          messages: jsonMode ? [
            { role: 'system', content: 'Return only a JSON object matching this schema exactly: ' + JSON.stringify(jsonSchema) },
            { role: 'user', content: prompt }
          ] : [{ role: 'user', content: prompt }],
          ...(!jsonMode && model.startsWith('openai/gpt-oss-') ? { reasoning_effort: 'low' } : {}),
          ...(!jsonMode ? { max_completion_tokens: maxOutput } : {}),
          response_format: jsonMode ? { type: 'json_object' } :
            { type: 'json_schema', json_schema: { name: 'verification', strict: true, schema: jsonSchema } }
        })
      });
    } catch {
      if (!transientRetried && attempt < 3) {
        transientRetried = true;
        emitLog('groqRetry', { purpose, attempt: 1 });
        continue;
      }
      console.warn(`[groq] connection error purpose=${purpose} attempt=${attempt}`);
      throw failure('Groq API에 연결하지 못했습니다.', 502, 'GROQ_NETWORK');
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const kind = rejectionKind(response.status, payload?.error);
      console.warn(`[groq] upstream HTTP ${response.status} purpose=${purpose} attempt=${attempt} category=${kind}`);
      emitLog('groqUpstreamError', { purpose, status: response.status, kind });
      if (kind === 'size' && [400, 413, 422, 429].includes(response.status)) {
        throw failure(`Groq 분석 요청의 크기 한도를 초과했습니다. (원격 HTTP ${response.status})`, 502, 'GROQ_INPUT_TOO_LARGE');
      }
      if (response.status === 429) {
        const delay = retryAfterMs(response) || 60_100;
        await gate.cooldown(delay);
        if (!transientRetried && attempt < 3 && delay <= 15_000 &&
            response.headers.get('x-ratelimit-remaining-requests') !== '0') {
          transientRetried = true;
          emitLog('groqRetry', { purpose, attempt: 1 });
          continue; // acquire() observes the provider's cooldown, including concurrent requests.
        }
        throw failure('Groq API 요청 한도에 도달했습니다. 잠시 후 다시 시도해주세요.', 429, 'GROQ_RATE_LIMIT', delay);
      }
      if ([401, 403].includes(response.status)) throw failure('Groq API 키 또는 접근 권한을 확인해주세요.', 502, 'GROQ_AUTH');
      if (kind === 'model') throw failure(`Groq 모델 이름 또는 사용 권한을 확인해주세요. (원격 HTTP ${response.status})`, 502, 'GROQ_BAD_REQUEST');
      if ([400, 422].includes(response.status)) {
        if (!jsonMode && attempt < 3) {
          jsonMode = true;
          usage.groqJsonMode = true;
          emitLog('groqFormatFallback', { purpose });
          continue;
        }
        if (kind === 'schema') throw failure('Groq가 판정 결과를 JSON 형식으로 생성하지 못했습니다.', 502, 'GROQ_INVALID_RESPONSE');
        throw failure(`Groq가 JSON 분석 요청을 거부했습니다. 모델 설정을 확인해주세요. (원격 HTTP ${response.status})`, 502, 'GROQ_BAD_REQUEST');
      }
      if (transient.has(response.status) && !transientRetried && attempt < 3) {
        transientRetried = true;
        emitLog('groqRetry', { purpose, attempt: 1 });
        await new Promise(resolve => setTimeout(resolve, 1000));
        continue;
      }
      throw failure('Groq 분석 요청에 실패했습니다. 잠시 후 다시 시도해주세요.', 502, 'GROQ_ERROR');
    }
    const data = await response.json().catch(() => null);
    const choice = data?.choices?.[0];
    const output = choice?.message?.content;
    if (typeof output !== 'string' || !output.trim() || choice.finish_reason === 'length') {
      console.warn(`[groq] incomplete output purpose=${purpose}`);
      throw failure('Groq 분석 결과가 잘렸거나 응답 형식이 올바르지 않습니다.', 502, 'GROQ_INVALID_RESPONSE');
    }
    let result;
    try { result = parseJson(output); }
    catch { throw failure('Groq 분석 결과가 올바른 JSON이 아닙니다.', 502, 'GROQ_INVALID_RESPONSE'); }
    // If one judgment is malformed, keep its valid siblings. The server
    // checks indices, rejects duplicates and only retries missing rows.
    if (purpose === 'claim-judgment' && Array.isArray(result?.judgments) && jsonSchema.properties?.judgments) {
      const shape = jsonSchema.properties.judgments.items;
      result.judgments = result.judgments.map(row => matchesSchema(row, shape) ? row : { claimIndex: row?.claimIndex });
    } else if (!matchesSchema(result, jsonSchema)) {
      throw failure('Groq 결과의 필수 항목이나 자료형이 올바르지 않습니다.', 502, 'GROQ_INVALID_RESPONSE');
    }
    emitLog('groqSuccess', { purpose });
    return result;
  }
}
