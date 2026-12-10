// Vercel serverless function: nhận ảnh (base64) → gọi Google Gemini (khóa miễn phí) → trả bảng dạng JSON.
// Khóa Gemini đặt trong biến môi trường GEMINI_API_KEY trên Vercel (không bao giờ nằm trong code).
// Tùy chọn: GEMINI_MODEL để ép dùng một model cụ thể (vd "gemini-2.5-flash").

const API = 'https://generativelanguage.googleapis.com/v1beta';

const PROMPT = `You are a meticulous accountant transcribing a scanned or photographed table (usually Vietnamese: bảng kê, báo cáo, phiếu nhập/xuất vật tư, bảng chấm công...). The image may be blurry, skewed, handwritten, low-contrast, folded or have stamps over it.

Goal: return the table's content as a grid that reproduces the original layout exactly.

Rules:
1. Grid: one array per visual row, top to bottom; every array has exactly the same number of cells = the number of columns at the finest column split. Keep empty cells as "". Merged cells: put the text in the top-left cell of the merge, the other cells "".
2. Column-title rows (possibly multi-level) come first in "rows"; set headerRowCount to how many there are. Text above the table (company, title, period, unit of measure...) goes in "title", one string per line. Text below the table (signatures, "Người lập", notes...) goes in "footer", one string per line.
3. Text: copy exactly, with correct Vietnamese diacritics. Do not translate, summarise or correct the author's wording.
4. Numbers: write them normalized: no thousands separators, "." as the decimal point, "-" for negatives (a number in parentheses is negative). Vietnamese documents usually use "." for thousands and "," for decimals: "1.234.567" → "1234567", "12,5" → "12.5", "(3.000)" → "-3000". Keep codes, IDs, phone numbers and dates exactly as written (e.g. "001", "15/03/2025"). A dash or blank meaning zero/none → "".
5. Read every digit carefully. For ambiguous digits (1/7, 3/8, 5/6, 0/6/9, 4/9, 2/7, 1/4) examine stroke shape, compare with how the same writer draws digits elsewhere in the table, and use arithmetic context (row and column totals, amount = quantity × unit price) ONLY to choose between visually plausible readings. Never change a clearly written value to make the arithmetic work: transcribe what is written even if the document's own sums are wrong.
6. For every cell you are not fully sure about, add an entry to "uncertain": row = 0-based index into "rows" (header rows included), col = 0-based column index, alt = your best alternative reading in the same normalized format ("" if none), reason = short Vietnamese explanation.
7. Printed forms filled in by hand: handwriting often sits slightly above or below the printed row line, or spills into the neighbouring column. Assign every value to the printed row and column it belongs to; when a row has a "TỔNG"/"Cộng" column, use it to confirm the row assignment (the values of one row add up to its total). Empty printed rows stay as rows of "".
8. Side-by-side blocks: when the form repeats the same columns in two or more blocks side by side (e.g. rows 87–125 on the left and 126–164 on the right), keep them side by side exactly as printed, one grid row per printed line.
9. Totals written under the table next to a label (e.g. "Tổng bao buồng: 220", "Tổng cắt bắp: ..."): put them in a grid row at the bottom of "rows" (not in "footer"): the label text in a cell of its block, and the number in the cell of the column it totals (usually that block's TỔNG column). Grand totals written further below go in one more such row.
10. "notes": brief Vietnamese remarks (part of the image cut off, illegible area, several tables...). "" if none.`;

const PASS2 = `

This is an independent SECOND reading used to cross-check a first reading. Re-read every number digit by digit, right to left, and re-check every row boundary. Do not assume anything from typical values.`;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'ARRAY', items: { type: 'STRING' } },
    headerRowCount: { type: 'INTEGER' },
    rows: { type: 'ARRAY', items: { type: 'ARRAY', items: { type: 'STRING' } } },
    footer: { type: 'ARRAY', items: { type: 'STRING' } },
    uncertain: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { row: { type: 'INTEGER' }, col: { type: 'INTEGER' }, alt: { type: 'STRING' }, reason: { type: 'STRING' } },
        required: ['row', 'col'],
      },
    },
    notes: { type: 'STRING' },
  },
  required: ['headerRowCount', 'rows'],
  propertyOrdering: ['title', 'headerRowCount', 'rows', 'footer', 'uncertain', 'notes'],
};

// Thứ tự ưu tiên model (chỉ dùng model "flash" vì có hạn mức miễn phí).
const PREFS = [
  /^gemini-3(\.\d+)?-flash(-preview)?$/,
  /^gemini-2\.5-flash$/,
  /^gemini-3(\.\d+)?-flash(?!.*(lite|image|tts|live|audio))/,
  /^gemini-2\.5-flash(?!.*(lite|image|tts|live|audio))/,
  /^gemini-2\.0-flash$/,
];

// Loại nhẹ, nhiều lượt miễn phí hơn: chỉ dùng khi loại chính hết lượt.
const LITE = [
  /^gemini-3(\.\d+)?-flash-lite(-preview)?$/,
  /^gemini-2\.5-flash-lite$/,
  /^gemini-3(\.\d+)?-flash-lite/,
  /^gemini-2\.5-flash-lite/,
];
const isLite = (m) => /lite/i.test(m);

let modelCache = null;
async function candidateModels(key) {
  if (modelCache) return modelCache;
  let names = [];
  try {
    const r = await fetch(`${API}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key } });
    if (r.ok) {
      const j = await r.json();
      names = (j.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, ''));
    }
  } catch (e) { /* bỏ qua, dùng danh sách mặc định */ }
  let main = [];
  if (process.env.GEMINI_MODEL) main = [process.env.GEMINI_MODEL];
  else {
    for (const re of PREFS) for (const n of names) if (re.test(n) && !main.includes(n)) main.push(n);
    for (const n of ['gemini-2.5-flash', 'gemini-2.0-flash']) if (!main.includes(n)) main.push(n);
    main = main.slice(0, 3);
  }
  const lite = [];
  for (const re of LITE) for (const n of names) if (re.test(n) && !lite.includes(n)) lite.push(n);
  if (!lite.includes('gemini-2.5-flash-lite')) lite.push('gemini-2.5-flash-lite');
  modelCache = main.concat(lite.slice(0, 2).filter((n) => !main.includes(n)));
  return modelCache;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normCell(v) {
  let s = v == null ? '' : String(v).normalize('NFC').trim();
  const m = s.match(/^\((\d+(?:\.\d+)?)\)$/);
  if (m) s = '-' + m[1];
  return s;
}

function tidy(out) {
  let rows = Array.isArray(out.rows) ? out.rows.map((r) => (Array.isArray(r) ? r.map(normCell) : [normCell(r)])) : [];
  const n = Math.max(1, ...rows.map((r) => r.length));
  rows = rows.map((r) => r.concat(Array(n - r.length).fill('')));
  // bỏ cột trống hoàn toàn ở bên phải
  let w = n;
  while (w > 1 && rows.every((r) => r[w - 1] === '')) w--;
  rows = rows.map((r) => r.slice(0, w));
  const hdr = Math.max(0, Math.min(rows.length, parseInt(out.headerRowCount, 10) || 0));
  const unc = (Array.isArray(out.uncertain) ? out.uncertain : [])
    .filter((u) => Number.isInteger(u.row) && Number.isInteger(u.col) && u.row >= 0 && u.row < rows.length && u.col >= 0 && u.col < w)
    .map((u) => ({ row: u.row, col: u.col, alt: normCell(u.alt), reason: String(u.reason || '').slice(0, 200) }));
  const lines = (a) => (Array.isArray(a) ? a.map((x) => String(x).normalize('NFC').trim()).filter(Boolean) : []);
  return { title: lines(out.title), headerRowCount: hdr, rows, footer: lines(out.footer), uncertain: unc, notes: String(out.notes || '') };
}

async function callModel(key, model, mime, data, pass) {
  const gen = { responseMimeType: 'application/json', responseSchema: SCHEMA, maxOutputTokens: 32768 };
  if (!/^gemini-3/.test(model)) gen.temperature = pass === 2 ? 0.5 : 0;
  const body = {
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: mime, data } }, { text: PROMPT + (pass === 2 ? PASS2 : '') }] }],
    generationConfig: gen,
  };
  const r = await fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
  });
  const txt = await r.text();
  let j = {};
  try { j = JSON.parse(txt); } catch (e) { /* not json */ }
  if (!r.ok) {
    const msg = (j.error && j.error.message) || txt.slice(0, 300);
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  const cand = (j.candidates || [])[0];
  if (!cand) {
    const err = new Error('Gemini không trả kết quả' + (j.promptFeedback ? ' (' + JSON.stringify(j.promptFeedback).slice(0, 120) + ')' : ''));
    err.status = 502;
    throw err;
  }
  const text = ((cand.content && cand.content.parts) || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('');
  if (cand.finishReason === 'MAX_TOKENS') {
    const err = new Error('Bảng quá dài cho một lần đọc. Hãy chụp/cắt ảnh thành 2 nửa (trên/dưới) rồi đọc từng nửa.');
    err.status = 413;
    err.final = true;
    throw err;
  }
  let out;
  try { out = JSON.parse(text); } catch (e) {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) { const err = new Error('Kết quả Gemini không đọc được'); err.status = 502; throw err; }
    out = JSON.parse(m[0]);
  }
  return tidy(out);
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Chỉ nhận POST' });
  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: 'Không được phép' }); } catch (e) { return res.status(403).json({ error: 'Không được phép' }); }
  }
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'Chưa cài khóa Gemini (GEMINI_API_KEY) trên Vercel. Liên hệ người quản trị trang.' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const { image, mime = 'image/jpeg', pass = 1, tier = 'main' } = body || {};
  if (!image || typeof image !== 'string') return res.status(400).json({ error: 'Thiếu ảnh' });
  if (!/^image\/(jpeg|png|webp)$/.test(mime)) return res.status(400).json({ error: 'Chỉ nhận ảnh JPG/PNG/WEBP' });

  const all = await candidateModels(key);
  // tier 'lite': đọc nhanh bằng Flash-Lite (nhiều lượt miễn phí), hết lượt mới dùng Flash; 'main': Flash trước, hết lượt mới dùng Flash-Lite
  const models = tier === 'lite' ? all.filter(isLite).concat(all.filter((m) => !isLite(m))) : all;
  const wantLite = tier === 'lite';
  let last = null, hit429 = false;
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await callModel(key, model, mime, image, pass === 2 ? 2 : 1);
        return res.status(200).json({ ...out, model, lite: isLite(model), fallback: hit429 && isLite(model) !== wantLite });
      } catch (e) {
        last = e;
        if (e.final) return res.status(e.status || 500).json({ error: e.message });
        const m = String(e.message || '');
        if (e.status === 503 || e.status === 500) { await sleep(2500); continue; } // quá tải: thử lại 1 lần
        if (e.status === 400 && /api key|API_KEY/i.test(m)) {
          return res.status(500).json({ error: 'Khóa Gemini không hợp lệ. Người quản trị cần kiểm tra lại GEMINI_API_KEY trên Vercel.' });
        }
        if (e.status === 429) hit429 = true; // hết lượt model này → thử model kế tiếp (cuối danh sách là Flash-Lite)
        break; // model không dùng được (404, hết lượt...) → thử model kế tiếp
      }
    }
  }
  if (hit429) {
    return res.status(429).json({ error: 'Đã hết lượt miễn phí của Gemini (cả loại chính lẫn loại nhẹ). Đợi khoảng 1 phút rồi bấm đọc lại; nếu vẫn lỗi là đã hết lượt trong ngày, lượt mới có lại khoảng 14–15 giờ chiều (giờ Việt Nam).' });
  }
  return res.status((last && last.status) || 500).json({ error: 'Không đọc được ảnh: ' + ((last && last.message) || 'lỗi không rõ').slice(0, 300) });
};
