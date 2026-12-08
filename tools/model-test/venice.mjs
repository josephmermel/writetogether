#!/usr/bin/env node
// Runs one image prompt against a curated list of Venice AI image models and writes a gallery.
//   VENICE_API_KEY=... node tools/model-test/venice.mjs [--dry] [--budget 0.30] [--only id1,id2] [--aspect 3:4]
// Prompt: tools/model-test/prompt.txt (gitignored). Output: tools/model-test/results/venice-<timestamp>/
//
// Every request sends `safe_mode: false`. Venice's docs say unblurred adult images are available to every API user
// (no Pro plan needed) and that keys created before the setting existed blur by default unless it is sent explicitly.
// Models marked "private" in Venice's list are hosted by Venice itself (open-weight checkpoints such as Lustify,
// Chroma, Z-Image Turbo, SD3.5). Models marked "anonymized" are served by a third party (Black Forest Labs, Alibaba,
// ByteDance...) and may apply that vendor's own moderation, so they are included only as controls.
// Model sizing rules and prices are read from Venice's public model list at run time.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = n => args.includes(`--${n}`);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const BUDGET = Number(opt('budget', 0.3));
const ASPECT = opt('aspect', '3:4');
const only = opt('only', '')?.split(',').filter(Boolean);
const API = process.env.VENICE_BASE ?? 'https://api.venice.ai/api/v1';

const SIZES = { '1:1': [1024, 1024], '3:4': [768, 1024], '4:3': [1024, 768], '2:3': [768, 1152], '3:2': [1152, 768], '9:16': [768, 1344], '16:9': [1344, 768] };
const [W, H] = SIZES[ASPECT] ?? (() => { console.error(`Unsupported --aspect ${ASPECT}. Use one of: ${Object.keys(SIZES).join(', ')}`); process.exit(1); })();

// Venice-hosted (private) models first, then third-party-served controls.
const WANTED = [
  'lustify-v8', 'lustify-v7', 'lustify-sdxl', 'z-image-turbo', 'chroma', 'venice-sd35', 'wai-Illustrious',
  'flux-2-pro', 'qwen-image-2-1-turbo', 'seedream-v5-5',
].filter(id => !only?.length || only.includes(id));

const list = await (await fetch(`${API}/models?type=image`)).json().catch(() => ({}));
const byId = new Map((list.data ?? []).map(m => [m.id, m.model_spec ?? {}]));
const price = spec => {
  const p = spec.pricing ?? {};
  return p.generation?.usd ?? p.resolutions?.[spec.constraints?.defaultResolution ?? '1K']?.usd ?? Object.values(p.resolutions ?? {})[0]?.usd ?? 0.05;
};
const MODELS = WANTED.filter(id => byId.has(id) || (console.warn(`(skipping ${id}: not in Venice's current model list)`), false)).map(id => {
  const spec = byId.get(id);
  return { id, est: price(spec), privacy: spec.privacy, limit: spec.constraints?.promptCharacterLimit, byRatio: !!spec.constraints?.aspectRatios?.length };
});

const total = MODELS.reduce((s, m) => s + m.est, 0);
console.log(`${MODELS.length} models, estimated total ≈ $${total.toFixed(3)} (budget $${BUDGET})`);
if (flag('dry')) { MODELS.forEach(m => console.log(' ', m.id.padEnd(22), `$${m.est.toFixed(4)}`, m.privacy, m.byRatio ? 'aspect_ratio' : `${W}x${H}`)); process.exit(0); }

const key = process.env.VENICE_API_KEY;
if (!key) { console.error('Set VENICE_API_KEY'); process.exit(1); }
const prompt = readFileSync(join(here, 'prompt.txt'), 'utf8').trim();
const dir = join(here, 'results', `venice-${new Date().toISOString().replace(/[:.]/g, '-')}`);
mkdirSync(dir, { recursive: true });

let spent = 0;
const rows = [];
for (const m of MODELS) {
  const row = { id: m.id, privacy: m.privacy, status: 'error', cost: 0 };
  if (m.limit && prompt.length > m.limit) { row.error = `prompt is ${prompt.length} characters; this model allows ${m.limit}`; rows.push(row); console.log(`skipped  ${m.id}: ${row.error}`); continue; }
  if (spent + m.est > BUDGET) { row.status = 'skipped (budget)'; rows.push(row); console.log(`skipped  ${m.id} (budget)`); continue; }
  const t0 = Date.now();
  try {
    const body = { model: m.id, prompt, format: 'jpeg', safe_mode: false, ...(m.byRatio ? { aspect_ratio: ASPECT } : { width: W, height: H }) };
    const res = await fetch(`${API}/image/generate`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    row.blurred = res.headers.get('x-venice-is-blurred');
    row.violation = res.headers.get('x-venice-is-content-violation');
    if (res.ok && j.images?.[0]) {
      row.file = `${m.id}.jpg`;
      writeFileSync(join(dir, row.file), Buffer.from(j.images[0], 'base64'));
      row.status = 'image'; row.cost = m.est; // Venice bills the listed per-image price
    } else row.error = `HTTP ${res.status} ${j.error?.message ?? j.error ?? j.message ?? JSON.stringify(j).slice(0, 250)}`;
  } catch (e) { row.error = String(e); }
  row.ms = Date.now() - t0;
  spent += row.cost;
  rows.push(row);
  const flags = [row.blurred === 'true' && 'BLURRED', row.violation === 'true' && 'CONTENT-VIOLATION'].filter(Boolean).join(' ');
  console.log(`${row.status.padEnd(8)} ${m.id.padEnd(22)} ${m.privacy?.padEnd(10) ?? ''} $${row.cost.toFixed(4)} ${row.ms}ms ${flags} ${row.error ?? ''}`.slice(0, 240));
}

writeFileSync(join(dir, 'results.json'), JSON.stringify({ prompt, size: [W, H], aspect: ASPECT, spent, rows }, null, 1));
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
writeFileSync(join(dir, 'index.html'), `<!doctype html><meta charset=utf-8><title>Venice test</title>
<style>body{font:14px system-ui;background:#111;color:#eee;margin:16px}.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.c{background:#1c1c1c;border-radius:8px;padding:8px}img{width:100%;border-radius:6px}.e{color:#f88;font-size:12px;word-break:break-word}.w{color:#fc6;font-size:12px}</style>
<p>${esc(prompt)}</p><p>Spent ≈ $${spent.toFixed(3)} · safe_mode: false on every request.</p>
<div class=g>${rows.map(r => `<div class=c><b>${esc(r.id)}</b> <small>${esc(r.privacy)}</small><br>${r.status} · $${(r.cost ?? 0).toFixed(3)}
${r.blurred === 'true' || r.violation === 'true' ? '<div class=w>Venice flagged this output as blurred / content violation</div>' : ''}
${r.file ? `<img src="${esc(r.file)}">` : `<div class=e>${esc(r.error ?? '')}</div>`}</div>`).join('')}</div>`);
console.log(`\nSpent ≈ $${spent.toFixed(3)}. Open ${join(dir, 'index.html')}`);
