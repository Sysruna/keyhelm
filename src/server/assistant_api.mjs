// Zero-dependency OpenAI-compatible AI Remote Assistant endpoint for KeyHelm.
// Connects to any configured OpenAI-compatible gateway (set KEYHELM_LLM_BASE_URL).
// Optional KEYHELM_LLM_MODES JSON array customizes logical routing mode IDs/labels at runtime.
// Strict model privacy: exposes ONLY logical routing mode IDs to the browser,
// never raw upstream provider/model identifiers.

const MODE_ID_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;

export const LOGICAL_MODES = Object.freeze([
  Object.freeze({ id: 'default', label: '자동', desc: '균형 잡힌 기본 라우팅' }),
  Object.freeze({ id: 'fast', label: '고속', desc: '빠른 단축키·명령어 응답' }),
  Object.freeze({ id: 'coding', label: '터미널·코딩', desc: 'SSH 명령·스크립트·디버깅 특화' }),
  Object.freeze({ id: 'reasoning', label: '심층 추론', desc: '복합 장애 원인 분석·설계', temperature: 0.25 }),
]);

export function resolveModes(override) {
  let rawList = null;
  if (Array.isArray(override)) {
    rawList = override;
  } else {
    const envRaw = String(process.env.KEYHELM_LLM_MODES || '').trim();
    if (envRaw) {
      try {
        const parsed = JSON.parse(envRaw);
        if (Array.isArray(parsed)) rawList = parsed;
      } catch { /* fallback to generic defaults */ }
    }
  }
  if (!rawList || !rawList.length) return LOGICAL_MODES;
  const out = [];
  const seen = new Set();
  for (const item of rawList.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!MODE_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const entry = {
      id,
      label: String(item.label || id).trim().slice(0, 40),
      desc: String(item.desc || '').trim().slice(0, 120),
    };
    if (typeof item.temperature === 'number' && item.temperature >= 0 && item.temperature <= 2) {
      entry.temperature = item.temperature;
    }
    out.push(Object.freeze(entry));
  }
  return out.length ? Object.freeze(out) : LOGICAL_MODES;
}
const ALLOWED_ACTIONS = new Set(['type_text', 'send_key', 'open_host', 'set_preset']);
const ALLOWED_PRESETS = new Set(['auto', '1x1', '2x2', '3x3', 'cols', 'free']);
const MAX_BODY_BYTES = 32 * 1024;
const MAX_MESSAGES = 16;
const MAX_CONTENT_CHARS = 2500;
const REQUEST_TIMEOUT_MS = 45_000;

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('body_too_large'), { code: 'too_large' }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('invalid_json'), { code: 'invalid_json' }));
      }
    });
    req.on('error', reject);
  });
}

function resolveLlmConfig(override) {
  const baseUrl = String(override?.baseUrl ?? process.env.KEYHELM_LLM_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = String(override?.apiKey ?? process.env.KEYHELM_LLM_API_KEY ?? '').trim();
  const brand = String(override?.brand ?? process.env.KEYHELM_LLM_BRAND ?? 'AI Assistant').trim() || 'AI Assistant';
  const modes = resolveModes(override?.modes);
  return {
    baseUrl,
    apiKey,
    brand,
    modes,
    enabled: Boolean(baseUrl),
  };
}

export function extractAssistantActions(rawText) {
  const actions = [];
  const src = String(rawText || '');
  const cleaned = src.replace(/```kh-action\s*([\s\S]*?)```/gi, (_, jsonBody) => {
    if (actions.length >= 6) return '';
    try {
      const obj = JSON.parse(String(jsonBody || '').trim());
      if (!obj || typeof obj !== 'object') return '';
      const action = String(obj.action || '').trim();
      if (!ALLOWED_ACTIONS.has(action)) return '';
      const label = String(obj.label || '').trim().slice(0, 48);
      if (action === 'type_text') {
        const text = String(obj.text || '').slice(0, 500);
        if (!text) return '';
        actions.push({ action, label: label || text.slice(0, 28), text, enter: Boolean(obj.enter) });
      } else if (action === 'send_key') {
        const key = String(obj.key || '').trim().slice(0, 32);
        if (!key) return '';
        const mods = Array.isArray(obj.mods)
          ? obj.mods.map((m) => String(m).toLowerCase()).filter((m) => ['ctrl', 'alt', 'meta', 'shift'].includes(m))
          : [];
        actions.push({ action, label: label || [...mods, key].join('+'), key, mods });
      } else if (action === 'open_host') {
        const hostKey = String(obj.hostKey || '').trim().slice(0, 128);
        if (!hostKey) return '';
        actions.push({ action, label: label || `열기: ${hostKey}`, hostKey });
      } else if (action === 'set_preset') {
        const preset = String(obj.preset || '').trim().toLowerCase();
        if (!ALLOWED_PRESETS.has(preset)) return '';
        actions.push({ action, label: label || `배치: ${preset}`, preset });
      }
    } catch { /* ignore invalid action block */ }
    return '';
  });
  return {
    cleanText: cleaned.replace(/\n{3,}/g, '\n\n').trim(),
    actions,
  };
}

function buildSystemPrompt(brand, context) {
  const ctx = context && typeof context === 'object' ? context : {};
  const lines = [
    `당신은 KeyHelm 통합 원격 제어 콘솔 내장 어시스턴트 "${brand}"입니다.`,
    '항상 간결하고 실용적인 한국어로 답변하세요. 공급자명이나 내부 모델 ID는 절대 언급하지 마세요.',
    '위험한 파괴적 명령(rm -rf, 포맷, 서비스 강제 삭제 등)은 경고하고 먼저 확인을 요청하세요.',
    '사용자가 원클릭으로 직접 승인 후 실행할 수 있도록, 추천하는 단일 입력/키/호스트 열기/배치 변경은 아래 형식의 블록으로 첨부할 수 있습니다(최대 3개):',
    '```kh-action',
    '{"action":"type_text","label":"디스크 확인","text":"df -h","enter":true}',
    '```',
    '가능한 action:',
    '- {"action":"type_text","label":"...","text":"...","enter":true|false}',
    '- {"action":"send_key","label":"...","mods":["ctrl"],"key":"c"}',
    '- {"action":"open_host","label":"...","hostKey":"<hosts의 key>"}',
    '- {"action":"set_preset","label":"...","preset":"auto|1x1|2x2|3x3|cols|free"}',
  ];

  const active = ctx.activeHost && typeof ctx.activeHost === 'object' ? ctx.activeHost : null;
  if (active && active.name) {
    lines.push(
      `\n[현재 선택된 원격 타일] 이름: ${String(active.name).slice(0, 80)} | 프로토콜: ${String(active.kind || '').slice(0, 16)} | OS: ${String(active.os || '-').slice(0, 24)} | 해상도: ${String(active.resolution || '-').slice(0, 24)} | 읽기전용: ${active.viewOnly ? '예' : '아니오'}`
    );
  }
  const hosts = Array.isArray(ctx.hosts) ? ctx.hosts.slice(0, 20) : [];
  if (hosts.length) {
    lines.push('\n[등록된 호스트 목록]');
    for (const h of hosts) {
      if (!h || typeof h !== 'object') continue;
      lines.push(`- key=${String(h.key || '').slice(0, 64)} | ${String(h.name || '').slice(0, 64)} | ${String(h.kind || '').slice(0, 12)} | ${h.open ? '열림' : '닫힘'}${h.portrait ? ' | 세로' : ''}`);
    }
  }
  return lines.join('\n');
}

function sanitizeMessages(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const m of input.slice(-MAX_MESSAGES)) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m.content || '').trim().slice(0, MAX_CONTENT_CHARS);
    if (!content) continue;
    out.push({ role, content });
  }
  return out;
}

export async function handleAssistantRequest({ req, res, url, llmConfig } = {}) {
  const p = url?.pathname || '';
  if (p !== '/api/assistant/status' && p !== '/api/assistant/chat') return false;

  const cfg = resolveLlmConfig(llmConfig);

  if (p === '/api/assistant/status') {
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      enabled: cfg.enabled,
      brand: cfg.brand,
      modes: cfg.modes,
    });
    return true;
  }

  // POST /api/assistant/chat
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
    return true;
  }
  if (!cfg.enabled) {
    sendJson(res, 503, { ok: false, error: 'assistant_not_configured' });
    return true;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    sendJson(res, e?.code === 'too_large' ? 413 : 400, { ok: false, error: e?.code || 'invalid_json' });
    return true;
  }

  const userMessages = sanitizeMessages(body.messages);
  if (!userMessages.length) {
    sendJson(res, 400, { ok: false, error: 'messages_required' });
    return true;
  }
  const allowedIds = new Set(cfg.modes.map((m) => m.id));
  const defaultModeId = cfg.modes[0]?.id || 'default';
  const reqMode = String(body.mode || defaultModeId).trim();
  const mode = allowedIds.has(reqMode) ? reqMode : defaultModeId;
  const activeModeObj = cfg.modes.find((m) => m.id === mode);

  const systemPrompt = buildSystemPrompt(cfg.brand, body.context);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
    headers['x-api-key'] = cfg.apiKey;
  }

  try {
    const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: mode,
        messages: [{ role: 'system', content: systemPrompt }, ...userMessages],
        temperature: typeof activeModeObj?.temperature === 'number' ? activeModeObj.temperature : (/(?:reason|think)/i.test(mode) ? 0.25 : 0.35),
        max_tokens: 900,
        stream: false,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const raw = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      sendJson(res, resp.status >= 400 && resp.status < 600 ? resp.status : 502, {
        ok: false,
        error: 'assistant_upstream_error',
        status: resp.status,
      });
      return true;
    }
    const content = String(raw?.choices?.[0]?.message?.content || '').trim();
    const { cleanText, actions } = extractAssistantActions(content);
    // Strict privacy: return ONLY logical mode ID, never raw upstream model/provider strings
    sendJson(res, 200, {
      ok: true,
      mode,
      reply: cleanText || content || '응답 내용이 비어 있습니다. 다시 질문해 주세요.',
      actions,
    });
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    sendJson(res, isTimeout ? 504 : 502, {
      ok: false,
      error: isTimeout ? 'assistant_timeout' : 'assistant_unreachable',
    });
  }
  return true;
}
