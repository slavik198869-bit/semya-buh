function json(code, payload) {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type');
  headers.set('Vary', 'Origin');
  return new Response(JSON.stringify(payload), { status: code, headers });
}

function noContent() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    }
  });
}

const FIELD_LIMITS = { name: 80, phone: 40, email: 120, message: 2000 };
const RL_WINDOW = 600;
const RL_MAX = 5;
const hits = new Map();

function clientIp(request) {
  const fwd = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || '';
  return fwd.split(',')[0].trim() || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now() / 1000;
  const list = (hits.get(ip) || []).filter((t) => now - t < RL_WINDOW);
  if (list.length >= RL_MAX) {
    hits.set(ip, list);
    return true;
  }
  list.push(now);
  hits.set(ip, list);
  return false;
}

function esc(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function clean(data) {
  const out = {};
  for (const [key, limit] of Object.entries(FIELD_LIMITS)) {
    let value = data[key];
    if (typeof value !== 'string') value = '';
    out[key] = value.replace(/\r\n/g, '\n').trim().slice(0, limit);
  }
  return out;
}

function telegramPayload(chatId, fields, ip) {
  const lines = ['<b>Новая заявка с сайта</b>', ''];
  const labels = [['name', 'Имя'], ['phone', 'Телефон'], ['email', 'E-mail'], ['message', 'Сообщение']];
  for (const [key, label] of labels) {
    if (fields[key]) lines.push('<b>' + label + ':</b> ' + esc(fields[key]));
  }
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = pad(now.getDate()) + '.' + pad(now.getMonth() + 1) + '.' + now.getFullYear() + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
  lines.push('');
  lines.push('<i>' + stamp + ' · ' + esc(ip) + '</i>');
  return JSON.stringify({
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  });
}

function maskToken(token) {
  if (!token) return 'empty';
  return 'len=' + token.length + ' tail=' + token.slice(-4);
}

async function sendToTelegram(token, chatId, fields, ip) {
  const url = 'https://api.telegram.org/bot' + token + '/sendMessage';
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: telegramPayload(chatId, fields, ip)
    });
  } catch (e) {
    console.error('telegram_fetch_failed', { chat_id: chatId, token: maskToken(token), message: e && e.message, stack: e && e.stack });
    throw new Error('telegram fetch failed: ' + (e && e.message));
  }

  let body = null;
  let rawHead = '';
  try {
    if (typeof res.text === 'function') {
      const raw = await res.text();
      rawHead = raw.slice(0, 300);
      body = JSON.parse(raw);
    } else {
      body = await res.json();
    }
  } catch (e) {
    console.error('telegram_non_json', { status: res.status, chat_id: chatId, body_head: rawHead, message: e && e.message });
    throw new Error('telegram non-json response, status ' + res.status);
  }

  if (res.ok === false || !body || !body.ok) {
    console.error('telegram_api_error', {
      status: res.status,
      error_code: body && body.error_code,
      description: body && body.description,
      chat_id: chatId,
      token: maskToken(token)
    });
    throw new Error('telegram ' + ((body && body.error_code) || res.status) + ': ' + ((body && body.description) || 'unknown'));
  }

  console.log('telegram_ok', { chat_id: chatId, message_id: body.result && body.result.message_id });
  return body.result;
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') return noContent();
  if (request.method !== 'POST') return json(405, { ok: false, error: 'not found' });

  const token = typeof env.TG_TOKEN === 'string' ? env.TG_TOKEN.trim() : '';
  const chatId = typeof env.TG_CHAT_ID === 'string' ? env.TG_CHAT_ID.trim() : '';

  if (!token || !chatId) {
    console.error('env_missing', {
      has_token: Boolean(token),
      has_chat: Boolean(chatId),
      token: maskToken(token),
      chat_id_len: chatId.length,
      env_keys: Object.keys(env).filter((k) => /TG_|TELEGRAM|CHAT/i.test(k))
    });
    return json(500, { ok: false, error: 'Приём заявок не настроен. Позвоните нам.' });
  }

  let raw;
  try {
    raw = await request.text();
  } catch (e) {
    return json(400, { ok: false, error: 'bad body' });
  }
  if (raw.length > 8192) return json(400, { ok: false, error: 'bad size' });

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return json(400, { ok: false, error: 'bad body' });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return json(400, { ok: false, error: 'bad body' });
  }

  const fields = clean(data);
  if (fields.name.length < 2) return json(400, { ok: false, error: 'Укажите имя.' });
  if (fields.phone.replace(/\D/g, '').length < 7) return json(400, { ok: false, error: 'Укажите телефон.' });
  if (fields.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fields.email)) {
    return json(400, { ok: false, error: 'Проверьте e-mail.' });
  }

  const ip = clientIp(request);
  if (rateLimited(ip)) return json(429, { ok: false, error: 'Слишком много заявок подряд. Попробуйте позже.' });

  try {
    await sendToTelegram(token, chatId, fields, ip);
  } catch (e) {
    console.error('lead_send_failed', { ip, chat_id: chatId, reason: e && e.message });
    return json(502, { ok: false, error: 'Не удалось отправить заявку. Позвоните нам.' });
  }
  return json(200, { ok: true });
}
