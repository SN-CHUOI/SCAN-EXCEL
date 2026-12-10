// Đếm số người đang mở trang (Upstash Redis, sorted set: id -> thời điểm báo gần nhất)
const WINDOW_MS = 75 * 1000;
const KEY = 'online';

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return res.status(200).json({ count: null });

  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: 'forbidden' }); }
    catch (e) { return res.status(403).json({ error: 'forbidden' }); }
  }

  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const id = String(body.id || '').replace(/[^a-z0-9]/gi, '').slice(0, 32);
  const now = Date.now();
  const cmds = [['ZREMRANGEBYSCORE', KEY, '0', String(now - WINDOW_MS)]];
  if (id && req.method === 'POST') {
    cmds.push(body.leave ? ['ZREM', KEY, id] : ['ZADD', KEY, String(now), id]);
  }
  cmds.push(['ZCARD', KEY], ['EXPIRE', KEY, '3600']);

  try {
    const r = await fetch(url.replace(/\/$/, '') + '/pipeline', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds),
    });
    const out = await r.json();
    const count = out[cmds.length - 2] && out[cmds.length - 2].result;
    return res.status(200).json({ count: typeof count === 'number' ? count : null });
  } catch (e) {
    return res.status(200).json({ count: null });
  }
};
