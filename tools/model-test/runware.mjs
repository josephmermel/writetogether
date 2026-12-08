#!/usr/bin/env node
// Runs one image prompt against a curated list of Runware image models and writes a gallery.
//   RUNWARE_API_KEY=... node tools/model-test/runware.mjs [--dry] [--budget 0.05] [--only air1,air2] [--aspect 3:4]
// Prompt: tools/model-test/prompt.txt (gitignored). Output: tools/model-test/results/runware-<timestamp>/
//
// Runware's optional safety checks (`safety.blockContent` / `safety.checkContent`) are deliberately NOT enabled.
// Models served by third parties (AIR ids starting "bfl:", "alibaba:", "bytedance:") can still reject a request under
// the provider's own policy (error `invalidProviderContent`); models in the "runware:" and "rundiffusion:" namespaces
// are hosted by Runware itself. Failed/rejected tasks are not charged. The default budget is $0.05 (the starter balance).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = n => args.includes(`--${n}`);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const BUDGET = Number(opt('budget', 0.05));
const ASPECT = opt('aspect', '3:4');
const only = opt('only', '')?.split(',').filter(Boolean);
const API = process.env.RUNWARE_BASE ?? 'https://api.runware.ai/v1';

// Width and height must be multiples of 64 for every model below (some accept 16 or 8).
const SIZES = {
  '1:1': [1024, 1024], '3:4': [768, 1024], '4:3': [1024, 768], '2:3': [768, 1152], '3:2': [1152, 768],
  '9:16': [768, 1344], '16:9': [1344, 768],
};
const [W, H] = SIZES[ASPECT] ?? (() => { console.error(`Unsupported --aspect ${ASPECT}. Use one of: ${Object.keys(SIZES).join(', ')}`); process.exit(1); })();
const MP = (W * H) / 1048576;

// est = rough $ at this size, scaled from Runware's published measurements for 1024x1024 (the real cost is read from the response).
const MODELS = [
  { air: 'runware:400@4', name: 'FLUX.2 [klein] 4B', est: 0.0011 * MP },
  { air: 'runware:z-image@turbo', name: 'Z-Image-Turbo', est: 0.0023 * MP },
  { air: 'runware:100@1', name: 'FLUX.1 [schnell]', est: 0.002 * MP },
  { air: 'runware:400@2', name: 'FLUX.2 [klein] 9B', est: 0.00143 * MP },
  { air: 'runware:101@1', name: 'FLUX.1 [dev]', est: 0.00728 * MP },
  { air: 'rundiffusion:130@100', name: 'Juggernaut Pro Flux', est: 0.00598 * MP },
  { air: 'runware:z-image@0', name: 'Z-Image (base, 20 steps)', est: 0.0104 * MP },
  { air: 'runware:108@1', name: 'Qwen-Image (20 steps)', est: 0.0119 * MP },
  // Control: served by Black Forest Labs, so BFL's own moderation applies.
  { air: 'bfl:flux@3-image-klein', name: 'FLUX 3 Image Klein (BFL-served)', est: 0.0024 * MP },
].filter(m => !only?.length || only.includes(m.air));

const total = MODELS.reduce((s, m) => s + m.est, 0);
console.log(`${MODELS.length} models at ${W}x${H}, estimated total ≈ $${total.toFixed(4)} (budget $${BUDGET})`);
if (flag('dry')) { MODELS.forEach(m => console.log(' ', m.air.padEnd(26), m.name, `~$${m.est.toFixed(4)}`)); process.exit(0); }

const key = process.env.RUNWARE_API_KEY;
if (!key) { console.error('Set RUNWARE_API_KEY'); process.exit(1); }
const prompt = readFileSync(join(here, 'prompt.txt'), 'utf8').trim();
if (prompt.length > 3000) console.warn(`Warning: prompt is ${prompt.length} characters; some models cap prompts at 3000.`);
const dir = join(here, 'results', `runware-${new Date().toISOString().replace(/[:.]/g, '-')}`);
mkdirSync(dir, { recursive: true });

let spent = 0;
const rows = [];
for (const m of MODELS) {
  if (spent + m.est > BUDGET) { rows.push({ id: m.air, name: m.name, status: 'skipped (budget)' }); console.log(`skipped  ${m.air} (budget)`); continue; }
  const t0 = Date.now();
  const row = { id: m.air, name: m.name, status: 'error', cost: 0 };
  try {
    const res = await fetch(API, {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([{
        taskType: 'imageInference', taskUUID: randomUUID(), model: m.air, positivePrompt: prompt,
        width: W, height: H, numberResults: 1, outputType: 'base64Data', outputFormat: 'JPG', includeCost: true,
      }]),
    });
    const j = await res.json().catch(() => ({}));
    const img = j.data?.[0];
    if (img) {
      row.cost = img.cost ?? 0;
      let b64 = img.imageBase64Data;
      if (!b64 && img.imageURL) b64 = Buffer.from(await (await fetch(img.imageURL)).arrayBuffer()).toString('base64');
      if (b64) {
        row.file = `${m.air.replace(/[^a-z0-9.]+/gi, '_')}.jpg`;
        writeFileSync(join(dir, row.file), Buffer.from(b64, 'base64'));
        row.status = 'image';
        if (img.NSFWContent !== undefined) row.nsfw = img.NSFWContent;
      }
    }
    if (row.status !== 'image') {
      const e = j.errors?.[0];
      row.error = e ? `${e.code}: ${e.message}${e.parameter ? ` (${e.parameter})` : ''}` : `HTTP ${res.status} ${JSON.stringify(j).slice(0, 300)}`;
    }
  } catch (e) { row.error = String(e); }
  row.ms = Date.now() - t0;
  spent += row.cost;
  rows.push(row);
  console.log(`${row.status.padEnd(8)} ${m.air.padEnd(26)} $${row.cost.toFixed(4)} ${row.ms}ms ${row.error ?? ''}`.slice(0, 230));
}

writeFileSync(join(dir, 'results.json'), JSON.stringify({ prompt, size: [W, H], spent, rows }, null, 1));
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
writeFileSync(join(dir, 'index.html'), `<!doctype html><meta charset=utf-8><title>Runware test</title>
<style>body{font:14px system-ui;background:#111;color:#eee;margin:16px}.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.c{background:#1c1c1c;border-radius:8px;padding:8px}img{width:100%;border-radius:6px}.e{color:#f88;font-size:12px;word-break:break-word}</style>
<p>${esc(prompt)}</p><p>${W}x${H} · Spent: $${spent.toFixed(4)} · Runware's optional safety checks were not enabled.</p>
<div class=g>${rows.map(r => `<div class=c><b>${esc(r.name)}</b><br><small>${esc(r.id)}</small><br>${r.status} · $${(r.cost ?? 0).toFixed(4)}
${r.file ? `<img src="${esc(r.file)}">` : `<div class=e>${esc(r.error ?? '')}</div>`}</div>`).join('')}</div>`);
console.log(`\nSpent $${spent.toFixed(4)}. Open ${join(dir, 'index.html')}`);
