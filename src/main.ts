import { marked } from 'marked';
import DOMPurify from 'dompurify';
import './style.css';
import { streamChat, completeChat, generateImage, generateVeniceImage, loadReasoningInfo, reasoningFor, keyProblem, type ChatMsg, type Thinking, type CallMeta } from './api';
import { IMAGE_MODELS, TEXT_MODELS, modelLabel, textLabel, modelInfo } from './models';
import { downscale, makeAvatar, analyzeImage } from './images';
import { saveTextFile, openTextFile } from './files';
import { initBuilder, renderBuilder, archiveCurrent } from './builder';
import { load, save, logLoad, logSave, uid, text, defaults, DEFAULT_IMAGE_STYLE, type Message, type State, type Who, type LogEntry } from './store';

marked.setOptions({ breaks: true, gfm: true });

const OOC_RE = /\[OOC:\s*([\s\S]*?)\]/gi;
// Highlights "straight" and “curly” quoted dialogue, and styles [OOC: …] notes.
// Code spans/fences are left untouched; quotes don't span line breaks.
const DIALOGUE_RE = /("[^"\n]+"|“[^“”\n]+”)/g;
function decorate(src: string): string {
  return src.split(/(```[\s\S]*?```|`[^`\n]*`|\[OOC:[\s\S]*?\])/i).map((part, i) => {
    if (i % 2 === 0) return part.replace(DIALOGUE_RE, '<span class="dialogue">$1</span>');
    if (/^\[OOC:/i.test(part)) return `<span class="ooc-inline">OOC · ${part.slice(5, -1).trim()}</span>`;
    return part;
  }).join('');
}
const md = (src: string) => DOMPurify.sanitize(marked.parse(decorate(src)) as string);

let state: State;
let editingId: string | null = null;
let streamingId: string | null = null;
let abort: AbortController | null = null;
// Composer holds two drafts; both are sent together (OOC note first, then the in-character message).
const drafts = { ic: '', ooc: '' };
let oocMode = false;
let banner = '';
let pageIdx: number | null = null; // paged view: null = latest page
let promptFor: string | null = null; // paged view: message whose image-prompt overlay is open
let lastPageKey = '';
const imageBusy = new Map<string, string>(); // message id -> status text

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const persist = () => save(state);
const keys = () => ({ openrouter: state.settings.apiKey, venice: state.settings.veniceKey });

const WHO: Who[] = ['you', 'them'];
const castName = (w: Who) => state.cast[w].name.trim() || (w === 'you' ? 'Character A' : 'Character B');
const withPortrait = () => WHO.filter(w => state.cast[w].image);
const portraitBusy = new Set<Who>();

function toChat(upTo: Message[]): ChatMsg[] {
  const out: ChatMsg[] = [];
  const sys = [
    state.settings.systemPrompt.trim(),
    state.settings.memories.trim() && `MEMORIES (background facts to remember and stay consistent with):\n${state.settings.memories.trim()}`,
    state.scene.trim() && `SCENE:\n${state.scene.trim()}`,
  ]
    .filter(Boolean).join('\n\n');
  if (sys) out.push({ role: 'system', content: sys });
  for (const m of upTo) {
    const t = text(m);
    out.push({ role: m.role, content: m.ooc ? `[OOC: ${t}]` : t });
  }
  return out;
}

/** Make variant `idx` of an assistant message active, keeping each variant's image with it. */
function switchVariant(m: Message, idx: number) {
  (m.variantImages ??= [])[m.active] = m.image ?? null;
  m.active = idx;
  m.image = m.variantImages[idx] ?? undefined;
}

async function generate(target?: Message) {
  const { chatModel } = state.settings;
  const kp = keyProblem(chatModel, keys());
  if (kp) { banner = kp; state.settings.sidebar = true; return render(); }
  banner = '';
  pageIdx = null;
  let msg: Message;
  let history: Message[];
  let prevActive = 0;
  if (target) {            // regenerate: add a new variant to an assistant message
    msg = target;
    prevActive = target.active;
    history = state.messages.slice(0, state.messages.indexOf(target));
    msg.variants.push('');
    switchVariant(msg, msg.variants.length - 1);
  } else {                 // reply to the last user message
    history = [...state.messages];
    msg = { id: uid(), role: 'assistant', variants: [''], active: 0 };
    state.messages.push(msg);
  }
  const variantIdx = msg.active;
  streamingId = msg.id;
  abort = new AbortController();
  render();
  const body = () => document.querySelector(`[data-id="${msg.id}"] .body`) as HTMLElement | null;
  let ok = true;
  await loadReasoningInfo();
  const reasoning = reasoningFor(chatModel, state.settings.thinking).param;
  try {
    await streamChat(keys(), chatModel, toChat(history), (_d, full) => {
      msg.variants[variantIdx] = full;
      const el = body();
      if (el) { el.innerHTML = md(full); scrollIfNear(); }
    }, abort.signal, reasoning);
  } catch (e) {
    ok = false;
    if ((e as Error).name !== 'AbortError') banner = (e as Error).message;
  }
  // Drop an empty result (error or immediate stop) instead of keeping a blank bubble.
  if (!msg.variants[variantIdx]) {
    ok = false;
    msg.variants.splice(variantIdx, 1);
    msg.variantImages?.splice(variantIdx, 1);
    if (msg.variants.length === 0) state.messages.splice(state.messages.indexOf(msg), 1);
    else {
      msg.active = Math.min(prevActive, msg.variants.length - 1);
      msg.image = msg.variantImages?.[msg.active] ?? undefined;
    }
  }
  streamingId = null; abort = null;
  persist(); render();
  if (ok && state.settings.autoImage) void makeImage(msg, 'draft');
}

function fitInput() {
  const el = $<HTMLTextAreaElement>('#input');
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 2 + 'px'; // CSS max-height caps this, then it scrolls
}

function setMode(ooc: boolean) {
  const input = $<HTMLTextAreaElement>('#input');
  drafts[oocMode ? 'ooc' : 'ic'] = input.value;
  oocMode = ooc;
  input.value = drafts[oocMode ? 'ooc' : 'ic'];
  fitInput(); render();
  input.focus();
}

function send() {
  const input = $<HTMLTextAreaElement>('#input');
  drafts[oocMode ? 'ooc' : 'ic'] = input.value;
  const ooc = drafts.ooc.trim(), ic = drafts.ic.trim();
  if (!ooc && !ic) {
    // Empty send: retry a reply to a dangling user message (e.g. after an error).
    if (state.messages.at(-1)?.role === 'user') generate();
    return;
  }
  if (ooc) state.messages.push({ id: uid(), role: 'user', ooc: true, variants: [ooc], active: 0 });
  if (ic) state.messages.push({ id: uid(), role: 'user', variants: [ic], active: 0 });
  drafts.ic = drafts.ooc = '';
  oocMode = false; // always return to in-character after sending
  input.value = '';
  fitInput();
  persist();
  generate();
}

/** Why this image model can't be used yet (missing key), or null. */
function imageKeyProblem(model: string): string | null {
  const s = state.settings;
  if (modelInfo(model)?.provider === 'venice') return s.veniceKey ? null : 'Add your Venice API key in Settings to use Venice image models.';
  return s.apiKey ? null : 'Add your OpenRouter API key in Settings first.';
}

/** Render with whichever service runs this model. */
interface Rendered { src: string; problem?: string } // problem: the picture looks filtered or blank

const activityLog: LogEntry[] = [];

function logAdd(e: LogEntry) {
  activityLog.push(e);
  if (activityLog.length > 200) activityLog.splice(0, activityLog.length - 200);
  logSave(activityLog);
  renderLog();
}

/** Newest first; each row expands to the full record (prompt, headers, brightness stats, error). */
function renderLog() {
  const box = document.getElementById('logrows');
  if (!box) return;
  if (!activityLog.length) { box.textContent = 'No image requests yet.'; return; }
  box.replaceChildren(...[...activityLog].reverse().slice(0, 25).map(e => {
    const d = document.createElement('details');
    d.className = 'logrow';
    const sm = document.createElement('summary');
    const badge = document.createElement('span');
    badge.className = `badge ${e.result}`; badge.textContent = e.result;
    const detail = e.error ? e.error.slice(0, 90) : e.flags ? e.flags : e.image ? `${e.image.w}×${e.image.h}, brightness ${e.image.mean}` : '';
    sm.append(badge, ` ${new Date(e.t).toLocaleTimeString()} · ${e.kind} · ${e.model} · ${(e.ms / 1000).toFixed(1)}s${detail ? ' · ' + detail : ''}`);
    const pre = document.createElement('pre');
    pre.textContent = JSON.stringify(e, null, 1);
    d.append(sm, pre);
    return d;
  }));
}

// WriteTogether only makes images of adult characters. Prompts that describe someone as a minor or teenager are
// never sent to an image service (providers block them anyway, and they can put an account at risk).
const MINOR_TERMS = /\b(teen(s|age|aged|ager|agers)?|under-?age|minors?|child(ren)?|kids?|schoolboys?|schoolgirls?|pre-?teens?|juveniles?|loli(ta)?|shota|(1[0-7]|[1-9])[- ]?(years?[- ]old|yo|y\/o)|ages? (1[0-7]|[1-9]))\b/i;

/** Render with whichever service runs this model, record what came back, and say if the picture looks filtered. */
async function renderWith(
  model: string, prompt: string, refs: string[] = [], kind: LogEntry['kind'] = 'image', aspect = state.settings.aspect,
): Promise<Rendered> {
  const s = state.settings, info = modelInfo(model);
  const meta: CallMeta = {};
  const entry: LogEntry = { t: new Date().toISOString(), kind, model, aspect, prompt, refs: refs.length, ms: 0, result: 'error' };
  const t0 = Date.now();
  const minor = prompt.match(MINOR_TERMS)?.[0];
  if (minor) {
    entry.error = `Not sent: the prompt describes a character as "${minor}".`;
    logAdd(entry);
    throw new Error(`Not generated: the prompt describes a character as "${minor}". WriteTogether only creates images of adult characters (18+). ` +
      'Give every character an explicit adult age in the scene and characters, then redraft the image prompt.');
  }
  try {
    const src = info?.provider === 'venice'
      ? await generateVeniceImage(s.veniceKey, info, prompt, aspect, meta)
      : await generateImage(s.apiKey, model, prompt, aspect, refs, meta);
    entry.ms = Date.now() - t0;
    const stats = await analyzeImage(src);
    const h = meta.headers ?? {};
    const flags = [h['x-venice-is-content-violation'] === 'true' && 'content-violation', h['x-venice-is-blurred'] === 'true' && 'blurred']
      .filter(Boolean).join(', ');
    Object.assign(entry, { http: meta.status, cost: meta.cost, headers: meta.headers, image: stats, flags: flags || undefined });
    entry.result = flags ? 'flagged' : stats.blank ? 'blank' : 'ok';
    logAdd(entry);
    const problem = flags ? `Venice flagged this image (${flags}).`
      : stats.blank ? `The provider returned an almost entirely ${stats.mean > 128 ? 'white' : 'black'} image. That usually means the output was filtered, or the render failed.`
      : undefined;
    return { src, problem };
  } catch (e) {
    entry.ms = Date.now() - t0;
    Object.assign(entry, { http: meta.status, headers: meta.headers, error: meta.error ?? (e as Error).message });
    logAdd(entry);
    throw e;
  }
}

/** mode 'draft': LLM drafts a fresh prompt, then renders it. 'render': render the (possibly edited) prompt as-is. */
async function makeImage(m: Message, mode: 'draft' | 'render') {
  const s = state.settings;
  const problem = imageKeyProblem(m.image?.model ?? s.imageModel);
  if (problem) { banner = problem; state.settings.sidebar = true; return render(); }
  banner = '';
  const im = (m.image ??= { prompt: '' });
  im.error = undefined;
  try {
    if (mode === 'draft' || !im.prompt.trim()) {
      const draftProblem = keyProblem(s.promptModel || s.chatModel, keys());
      if (draftProblem) throw new Error(draftProblem);
      imageBusy.set(m.id, 'Drafting image prompt…'); render();
      const idx = state.messages.indexOf(m);
      const chars = WHO.filter(w => state.cast[w].name.trim() || state.cast[w].description.trim())
        .map(w => `${w === 'you' ? "A (the user's character)" : "B (the narrator's character)"}: ${castName(w)}` +
          (state.cast[w].description.trim() ? ` — ${state.cast[w].description.trim()}` : '')).join('\n');
      const recent = state.messages.slice(0, idx + 1).filter(x => !x.ooc).slice(-6)
        .map(x => `${x.role === 'user' ? 'USER' : 'NARRATOR'}: ${text(x).replace(OOC_RE, '')}`).join('\n\n');
      const drafted = await completeChat(keys(), s.promptModel || s.chatModel, [
        { role: 'system', content:
          'You write prompts for a text-to-image model. Given a roleplay setting and the latest part of the story, ' +
          'write ONE vivid, concrete image prompt (max 130 words) depicting the final moment: subjects with physical ' +
          'appearance and clothing, pose, expression, setting, lighting, camera angle, art style. Keep character ' +
          'appearance consistent with the setting notes. No dialogue, no names without visual description, no ' +
          'commentary. Output only the prompt.\n\n' +
          'If CHARACTERS are listed, use their appearance descriptions faithfully for anyone who appears in the ' +
          'image, naming each person by name plus a short visual description (hair, build, clothing). Begin your ' +
          'reply with one line saying which listed characters are visible in the image: "PRESENT: A", "PRESENT: B", ' +
          '"PRESENT: A, B" or "PRESENT: none", then a blank line, then the prompt.\n\n' +
          'IMPORTANT: Every character in this story is an adult, always 18 or older, regardless of what the ' +
          'story text implies. Word the prompt so that every person is clearly and unambiguously depicted as an ' +
          'adult. Use each character\'s age exactly as given in the CHARACTERS list. If no age is listed, call ' +
          'them simply "an adult man" or "an adult woman" and do NOT invent an age. Use adult descriptors (man, ' +
          'woman, adult). Never use words like boy, girl, child, kid, teen, schoolboy, schoolgirl, minor, ' +
          'young-looking or childlike, and do not describe youthful or childlike features. If the story text ' +
          'itself calls someone a teenager, minor or student, describe them only as an adult and keep to what the ' +
          'CHARACTERS list says.\n\n' +
          'STAY FAITHFUL: use only details that appear in the SETTING NOTES, CHARACTERS or STORY. Do not invent ' +
          'ages, ethnicity, religion, school or student settings, uniforms, props, body details or anything else ' +
          'the text does not state; when something is unspecified, leave it out.\n\n' +
          'CONTENT: this is adult fiction between adult characters, written for an uncensored image model. ' +
          'Depict the moment exactly as the story text implies, including nudity, sexual activity and explicit ' +
          'detail whenever the text calls for it. Do not censor, soften, euphemise or add disclaimers; use direct, ' +
          'concrete visual language for bodies, clothing (or its absence), pose and action.' +
          (state.settings.imageStyle.trim()
            ? '\n\nSTYLE GUIDE: use this to shape the look, lighting, mood and attractiveness of the image. Where the ' +
              'text leaves something unspecified, follow the guide; never contradict the story or the characters\' ' +
              'stated details, and every character must still read clearly as an adult.\n' + state.settings.imageStyle.trim()
            : ''),
        },
        { role: 'user', content: `SETTING NOTES:\n${state.scene.slice(0, 3000) || '(none)'}\n\nCHARACTERS:\n${chars || '(none defined)'}\n\nSTORY SO FAR:\n${recent}` },
      ]);
      // A refusal is not an image prompt: stop here rather than paying an image model to render apology text.
      if (/^\s*(i['’]?m sorry|sorry,|i can(?:not|['’]t)|i won['’]t|i am (?:unable|not able)|i['’]m (?:unable|not able)|as an ai)/i.test(drafted)) {
        throw new Error('The image-prompt model declined to write this prompt. Pick a different "Image-prompt model" in Settings (an uncensored one), or write the prompt yourself with Prompt….');
      }
      // The drafter says who is visible; those characters' portraits become reference images.
      const pm = drafted.match(/^\s*PRESENT:\s*([^\n]*)\n+/i);
      if (pm) {
        const t = pm[1].toUpperCase();
        im.refs = WHO.filter(w => new RegExp(`\\b${w === 'you' ? 'A' : 'B'}\\b`).test(t));
        im.prompt = drafted.slice(pm[0].length).trim();
      } else im.prompt = drafted;
      persist();
    }
    imageBusy.set(m.id, 'Generating image…'); render();
    const model = im.model ?? s.imageModel;
    const info = modelInfo(model);
    const use = state.settings.useRefs && info?.maxRefs ? (im.refs ?? withPortrait()).filter(w => state.cast[w].image).slice(0, info.maxRefs) : [];
    let final = im.prompt.trim();
    if (use.length) {
      final = 'Use the reference images for character identity. ' +
        use.map((w, i) => `Reference image ${i + 1} is ${castName(w)}.`).join(' ') +
        " Keep each person's face, hair, skin tone and build faithful to their reference image." +
        (s.portraitStyle === 'photo' ? '' : ' The reference images are drawings that only define each character\'s design; render the scene in the style described below.') +
        ' Scene: ' + final;
    }
    im.note = undefined;
    try {
      const r = await renderWith(model, final, use.map(w => state.cast[w].image!));
      im.src = r.src;
      if (r.problem) im.note = `${r.problem} Prompt sent: "${im.prompt.slice(0, 500)}". See Settings → Image log for details.`;
    } catch (e) {
      // Providers often block reference images (a face plus a suggestive scene). Fall back to text only, once.
      if (!use.length || !/block|moderat|flagged|policy|safety/i.test((e as Error).message)) throw e;
      imageBusy.set(m.id, 'References were blocked — retrying without them…'); render();
      const r = await renderWith(model, im.prompt.trim());
      im.src = r.src;
      im.note = 'The model blocked the reference images, so this image was made without them.' +
        (r.problem ? ` ${r.problem} See Settings → Image log for details.` : '');
    }
  } catch (e) { im.error = (e as Error).message; }
  imageBusy.delete(m.id); persist(); render();
}

function scrollIfNear() {
  const c = $(state.settings.view === 'paged' ? '#pagetext' : '#chat');
  if (c.scrollHeight - c.scrollTop - c.clientHeight < 160) c.scrollTop = c.scrollHeight;
}

/** Which character portraits go to the image model as references, with the extra cost for this model. */
function refsRow(m: Message): HTMLElement | null {
  const avail = withPortrait();
  if (!avail.length || !state.settings.useRefs) return null;
  const row = document.createElement('div');
  row.className = 'refsrow';
  const info = modelInfo(m.image?.model ?? state.settings.imageModel);
  if (!info?.maxRefs) {
    row.innerHTML = '<small>This model ignores character references.</small>';
    return row;
  }
  const sel = m.image?.refs ?? avail;
  row.append(Object.assign(document.createElement('span'), { textContent: 'References:' }));
  for (const w of avail) {
    const lab = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = sel.includes(w);
    cb.addEventListener('change', () => {
      const chosen = avail.filter(x => (x === w ? cb.checked : sel.includes(x)));
      (m.image ??= { prompt: '' }).refs = chosen;
      persist(); render();
    });
    lab.append(cb, ' ' + castName(w));
    row.append(lab);
  }
  const n = sel.filter(w => avail.includes(w)).length;
  const small = document.createElement('small');
  small.textContent = `+$${((info.refCost ?? 0) * n).toFixed(3)}`;
  row.append(small);
  return row;
}

function msgEl(m: Message, i: number, inPager = false): HTMLElement {
  const el = document.createElement('div');
  const isLast = i === state.messages.length - 1;
  const t = text(m);
  el.className = `msg ${m.role}${m.ooc ? ' ooc' : ''}`;
  el.dataset.id = m.id;

  const head = document.createElement('div');
  head.className = 'head';
  const who: Who = m.role === 'user' ? 'you' : 'them';
  const ch = state.cast[who];
  if (!m.ooc && ch.avatar) {
    const av = document.createElement('img');
    av.className = 'avatar'; av.src = ch.avatar; av.alt = '';
    head.append(av);
  }
  const lbl = document.createElement('span');
  lbl.className = 'who';
  lbl.textContent = m.ooc ? 'OOC' : ch.name.trim() || (m.role === 'user' ? 'You' : 'Narrator');
  head.append(lbl);
  if (m.role === 'assistant' && m.variants.length > 1) {
    const nav = document.createElement('span');
    nav.className = 'variants';
    nav.innerHTML = `<button data-a="prev" title="Previous answer">‹</button>${m.active + 1}/${m.variants.length}<button data-a="next" title="Next answer">›</button>`;
    head.append(nav);
  }
  const busy = streamingId !== null;
  const actions = document.createElement('span');
  actions.className = 'actions';
  const btn = (a: string, label: string, title: string, dis = false) =>
    `<button data-a="${a}" title="${title}"${dis ? ' disabled' : ''}>${label}</button>`;
  actions.innerHTML =
    btn('edit', '✎', 'Edit', busy) +
    (!inPager ? btn('img', '🖼', 'Generate companion image', busy || imageBusy.has(m.id) || !!m.image) : '') +
    (isLast ? btn('regen', '↻', m.role === 'assistant' ? 'Get an alternative answer' : 'Get a reply', busy) : '') +
    btn('del', '🗑', 'Delete this message', busy);
  head.append(actions);
  el.append(head);

  if (editingId === m.id) {
    const ta = document.createElement('textarea');
    ta.className = 'edit'; ta.value = t;
    ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; });
    const row = document.createElement('div');
    row.className = 'editrow';
    row.innerHTML = `<button data-a="save" class="primary">Save</button><button data-a="cancel">Cancel</button>`;
    el.append(ta, row);
    queueMicrotask(() => { ta.focus(); ta.dispatchEvent(new Event('input')); });
  } else {
    const body = document.createElement('div');
    body.className = 'body';
    body.innerHTML = md(t) || (m.id === streamingId ? '<span class="dots">…</span>' : '');
    el.append(body);
  }

  if (inPager) return el; // the paged view shows the image in its own pane
  const status = imageBusy.get(m.id);
  if (status) el.insertAdjacentHTML('beforeend', `<div class="imgstatus">${status}</div>`);
  if (m.image) {
    const im = m.image;
    const working = imageBusy.has(m.id);
    const fig = document.createElement('div');
    fig.className = 'imgpanel';
    if (im.src) {
      const img = document.createElement('img');
      img.src = im.src; img.alt = im.prompt;
      fig.append(img);
    }
    if (im.note) fig.append(Object.assign(document.createElement('div'), { className: 'imgnote', textContent: im.note }));
    if (im.error) {
      const err = document.createElement('div');
      err.className = 'imgerror'; err.textContent = im.error;
      fig.append(err);
    }
    const lbl = document.createElement('label');
    lbl.textContent = 'Image prompt (editable)';
    const ta = document.createElement('textarea');
    ta.className = 'imgprompt'; ta.value = im.prompt; ta.disabled = working;
    ta.placeholder = 'Prompt for the image model…';
    const fit = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px'; };
    ta.addEventListener('input', () => { im.prompt = ta.value; fit(); persist(); });
    queueMicrotask(fit);
    const sel = document.createElement('select');
    sel.className = 'imgmodel'; sel.disabled = working;
    const cur = im.model ?? state.settings.imageModel;
    const opts = IMAGE_MODELS.map(x => `<option value="${x.id}">${modelLabel(x)}</option>`);
    if (!IMAGE_MODELS.some(x => x.id === cur)) opts.unshift(`<option value="${cur}">${cur} (custom)</option>`);
    sel.innerHTML = opts.join('');
    sel.value = cur;
    sel.addEventListener('change', () => {
      im.model = sel.value; state.settings.imageModel = sel.value; // remembered as the new default
      pickers.imageModel?.refresh();
      persist(); render();
    });
    const row = document.createElement('div');
    row.className = 'editrow';
    const b = (a: string, label: string, cls = '') =>
      `<button data-a="${a}" class="${cls}"${working ? ' disabled' : ''}>${label}</button>`;
    row.innerHTML =
      b('imgrender', im.error ? 'Retry' : im.src ? 'Regenerate image' : 'Generate image', 'primary') +
      b('imgdraft', 'Redraft prompt') + b('rmimg', 'Remove');
    fig.append(lbl, ta, sel, ...[refsRow(m)].filter((x): x is HTMLElement => !!x), row);
    el.append(fig);
  }
  return el;
}

function updateComposer() {
  const input = $<HTMLTextAreaElement>('#input');
  drafts[oocMode ? 'ooc' : 'ic'] = input.value;
  $('#composer').classList.toggle('ooc', oocMode);
  $('#tab-ic').classList.toggle('on', !oocMode);
  $('#tab-ooc').classList.toggle('on', oocMode);
  $('#tab-ic').classList.toggle('has', !!drafts.ic.trim());
  $('#tab-ooc').classList.toggle('has', !!drafts.ooc.trim());
  input.placeholder = oocMode ? 'Out-of-character note to the narrator…' : 'Write your message…';
}

interface Page { users: Message[]; reply?: Message }

/** A page is a turn: the user message(s) you sent plus the narrator's reply to them. */
function pages(): Page[] {
  const out: Page[] = [];
  let cur: Page | undefined;
  for (const m of state.messages) {
    if (!cur || cur.reply) { cur = { users: [] }; out.push(cur); }
    if (m.role === 'user') cur.users.push(m); else cur.reply = m;
  }
  return out;
}
const pageIndex = (n: number) => (n === 0 ? 0 : pageIdx === null ? n - 1 : Math.min(pageIdx, n - 1));

function goto(i: number) {
  const n = pages().length;
  i = Math.max(0, Math.min(n - 1, i));
  pageIdx = i === n - 1 ? null : i;
  editingId = null; promptFor = null;
  render();
}

function imagePane(m: Message): HTMLElement {
  const el = document.createElement('div');
  el.className = 'imgpane'; el.dataset.id = m.id;
  const im = m.image;
  const status = imageBusy.get(m.id);
  const working = !!status || streamingId === m.id;

  const stage = document.createElement('div');
  stage.className = 'stage';
  let frame: HTMLElement | null = null;
  if (im?.src) {
    // The frame hugs the picture: sized to its real aspect ratio, so the rounded corners sit on the image itself.
    stage.classList.add('has-img');
    const [aw, ah] = state.settings.aspect.split(':').map(Number);
    stage.style.setProperty('--ar-n', String(aw && ah ? aw / ah : 0.75));
    frame = document.createElement('div');
    frame.className = 'frame';
    const img = document.createElement('img');
    img.alt = im.prompt;
    img.onload = () => stage.style.setProperty('--ar-n', String(img.naturalWidth / img.naturalHeight));
    img.src = im.src;
    frame.append(img);
    stage.append(frame);
  } else {
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = streamingId === m.id
      ? (state.settings.autoImage ? 'The photo follows the reply…' : '')
      : 'No image yet';
    stage.append(hint);
  }
  if (status) (frame ?? stage).insertAdjacentHTML('beforeend', `<div class="status">${status}</div>`);
  el.append(stage);
  if (im?.note) el.append(Object.assign(document.createElement('div'), { className: 'imgnote', textContent: im.note }));
  if (im?.error) el.insertAdjacentHTML('beforeend', '<div class="imgerror"></div>');
  if (im?.error) el.querySelector('.imgerror')!.textContent = im.error;

  const sel = document.createElement('select');
  sel.className = 'imgmodel'; sel.disabled = working;
  const cur = im?.model ?? state.settings.imageModel;
  const opts = IMAGE_MODELS.map(x => `<option value="${x.id}">${modelLabel(x)}</option>`);
  if (!IMAGE_MODELS.some(x => x.id === cur)) opts.unshift(`<option value="${cur}">${cur} (custom)</option>`);
  sel.innerHTML = opts.join('');
  sel.value = cur;
  sel.addEventListener('change', () => {
    (m.image ??= { prompt: '' }).model = sel.value;
    state.settings.imageModel = sel.value; // remembered as the new default
    pickers.imageModel?.refresh();
    persist(); render(); // the references row depends on the model
  });
  const row = document.createElement('div');
  row.className = 'editrow';
  const hasPrompt = !!im?.prompt.trim();
  const b = (a: string, label: string, cls = '', dis = working) =>
    `<button data-a="${a}" class="${cls}"${dis ? ' disabled' : ''}>${label}</button>`;
  row.innerHTML =
    b(hasPrompt ? 'imgrender' : 'img', im?.src ? 'Regenerate' : im?.error ? 'Retry' : 'Generate image', 'primary') +
    b('prompt', 'Prompt…', '', false) + (im ? b('rmimg', 'Remove') : '');
  el.append(sel, ...[refsRow(m)].filter((x): x is HTMLElement => !!x), row);
  return el;
}

function promptOverlay(m: Message): HTMLElement {
  const im = (m.image ??= { prompt: '' });
  const working = imageBusy.has(m.id);
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="card" data-id="${m.id}">
    <label>Image prompt</label>
    <textarea></textarea>
    <div class="editrow">
      <button data-a="imgrender" class="primary"${working ? ' disabled' : ''}>Generate image</button>
      <button data-a="imgdraft"${working ? ' disabled' : ''}>Redraft with AI</button>
      <button data-a="closeprompt">Close</button>
    </div>
    ${working ? `<div class="imgstatus">${imageBusy.get(m.id)}</div>` : ''}
  </div>`;
  const ta = ov.querySelector('textarea') as HTMLTextAreaElement;
  ta.value = im.prompt; ta.disabled = working;
  ta.placeholder = 'Prompt for the image model… (or use Redraft)';
  ta.addEventListener('input', () => { im.prompt = ta.value; persist(); });
  ov.addEventListener('click', e => { if (e.target === ov) { promptFor = null; render(); } });
  return ov;
}

function renderPager() {
  const ps = pages();
  const n = ps.length;
  const idx = pageIndex(n);
  const page = ps[idx];
  const text = $('#pagetext');
  const key = page ? (page.users[0] ?? page.reply!).id : '';
  const prevTop = text.scrollTop;
  const sameAsBefore = key === lastPageKey;
  lastPageKey = key;

  $('#pageno').textContent = n ? `${idx + 1} / ${n}` : '–';
  ($('#p-first') as HTMLButtonElement).disabled = ($('#p-prev') as HTMLButtonElement).disabled = idx <= 0;
  ($('#p-next') as HTMLButtonElement).disabled = ($('#p-last') as HTMLButtonElement).disabled = idx >= n - 1;

  const pane = $('#pageimg');
  if (!page) {
    text.innerHTML = '<p class="empty">Set the scene in the sidebar, then write your first message.</p>';
    pane.replaceChildren();
    return;
  }
  const users = document.createElement('div');
  users.className = 'page-users';
  users.append(...page.users.map(m => msgEl(m, state.messages.indexOf(m), true)));
  text.replaceChildren(...(page.users.length ? [users] : []),
    ...(page.reply ? [msgEl(page.reply, state.messages.indexOf(page.reply), true)] : []));
  text.scrollTop = sameAsBefore ? prevTop : 0;

  if (page.reply) {
    pane.replaceChildren(imagePane(page.reply));
    if (promptFor === page.reply.id) pane.append(promptOverlay(page.reply));
  } else {
    pane.innerHTML = '<div class="stage"><div class="hint">The photo appears with the narrator\'s reply</div></div>';
  }
}

/** Keep both thinking selects and the explanatory hint in step with the setting and the chosen model. */
function updateThinkingUI() {
  const t = state.settings.thinking;
  ($('#thinking') as HTMLSelectElement).value = t;
  ($('#thinkingTop') as HTMLSelectElement).value = t;
  const note = reasoningFor(state.settings.chatModel, t).note;
  $('#thinkingHint').textContent = note;
  $('#thinkingTop').title = note;
}

function render() {
  const view = state.settings.view;
  const paged = view === 'paged', chatView = view === 'chat', builder = view === 'builder';
  $('#side').hidden = !state.settings.sidebar;
  $('#toggleSide').textContent = state.settings.sidebar ? '‹ Hide setup' : '☰ Setup';
  $('#chat').hidden = !chatView;
  $('#pager').hidden = !paged;
  $('#builder').hidden = !builder;
  document.querySelector('main')!.classList.toggle('paged', paged);
  $('#pagernav').hidden = !paged;
  document.querySelector('.toggles')!.toggleAttribute('hidden', builder);
  $('#v-paged').classList.toggle('on', paged);
  $('#v-chat').classList.toggle('on', chatView);
  $('#v-builder').classList.toggle('on', builder);
  ($('#autoImage') as HTMLInputElement).checked = state.settings.autoImage;
  ($('#useRefs') as HTMLInputElement).checked = state.settings.useRefs;

  if (paged) {
    renderPager();
    // The composer belongs to the latest page; hide it while reading back.
    const n = pages().length;
    $('#composer').hidden = n > 0 && pageIndex(n) < n - 1;
  } else if (chatView) {
    const chat = $('#chat');
    const keep = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 160;
    chat.replaceChildren(...state.messages.map((m, i) => msgEl(m, i)));
    if (!state.messages.length) chat.innerHTML = '<p class="empty">Set the scene in the sidebar, then write your first message.</p>';
    if (keep) chat.scrollTop = chat.scrollHeight;
    $('#composer').hidden = false;
  } else {
    $('#composer').hidden = true;
    renderBuilder();
  }
  const b = $('#banner');
  b.textContent = banner; b.hidden = !banner;
  $('#send').textContent = streamingId ? 'Stop' : 'Send';
  refreshCast();
  updateThinkingUI();
  updateComposer();
}

function onChatClick(e: MouseEvent) {
  const b = (e.target as HTMLElement).closest('button[data-a]') as HTMLElement | null;
  if (!b) return;
  const el = b.closest('[data-id]') as HTMLElement;
  const m = state.messages.find(x => x.id === el.dataset.id)!;
  switch (b.dataset.a) {
    case 'edit': editingId = m.id; break;
    case 'cancel': editingId = null; break;
    case 'save': {
      const v = (el.querySelector('textarea') as HTMLTextAreaElement).value.trim();
      if (v) m.variants[m.active] = v;
      editingId = null; persist(); break;
    }
    case 'prev': switchVariant(m, Math.max(0, m.active - 1)); persist(); break;
    case 'next': switchVariant(m, Math.min(m.variants.length - 1, m.active + 1)); persist(); break;
    case 'del':
      if (!confirm('Delete this message?')) return;
      state.messages.splice(state.messages.indexOf(m), 1); persist(); break;
    case 'regen': return void (m.role === 'assistant' ? generate(m) : generate());
    case 'img': return void makeImage(m, 'draft');
    case 'imgdraft': return void makeImage(m, 'draft'); // overlay stays open to show the new prompt
    case 'imgrender': promptFor = null; return void makeImage(m, 'render');
    case 'rmimg': delete m.image; promptFor = null; persist(); break;
    case 'prompt': m.image ??= { prompt: '' }; promptFor = m.id; break;
    case 'closeprompt': promptFor = null; break;
  }
  render();
}

const PORTRAIT_STYLES: Record<string, string> = {
  photo: 'photorealistic',
  illustration: 'semi-realistic digital illustration, painterly, clearly an illustration and not a photograph',
  anime: 'anime style illustration with cel shading',
  sketch: 'pencil sketch drawing, line art with light shading on white paper',
  cartoon: 'stylized cartoon illustration, flat colors and bold outlines',
};

async function setPortrait(who: Who, src: string) {
  const c = state.cast[who];
  c.image = await downscale(src, 768);
  c.avatar = await makeAvatar(c.image);
  persist(); render();
}

async function makePortrait(who: Who) {
  const s = state.settings, c = state.cast[who];
  if (!c.description.trim()) { banner = 'Describe the character first (age, build, hair, clothing…).'; return render(); }
  const problem = imageKeyProblem(s.imageModel);
  if (problem) { banner = problem; state.settings.sidebar = true; return render(); }
  banner = '';
  portraitBusy.add(who); render();
  try {
    const prompt = 'Full-body character reference portrait, standing facing the camera in a relaxed neutral pose, ' +
      `head to toe in frame, plain light background, ${PORTRAIT_STYLES[s.portraitStyle] ?? PORTRAIT_STYLES.photo}. ` +
      'An adult over 18: ' + c.description.trim();
    const r = await renderWith(s.imageModel, prompt, [], 'portrait', '3:4');
    if (r.problem) throw new Error(`${r.problem} Nothing was saved.`);
    await setPortrait(who, r.src);
  } catch (e) { banner = `Portrait failed: ${(e as Error).message}`; }
  portraitBusy.delete(who); render();
}

function uploadPortrait(who: Who) {
  const i = document.createElement('input');
  i.type = 'file'; i.accept = 'image/*';
  i.onchange = () => {
    const f = i.files?.[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => void setPortrait(who, String(r.result));
    r.readAsDataURL(f);
  };
  i.click();
}

/** Build one character editor (name, appearance, portrait). Static DOM; refreshCast() updates the dynamic parts. */
function buildCast(who: Who) {
  const root = $(`#cast-${who}`);
  // NOTE: always read state.cast[who] when an event fires. "New chat" and "Import chat" replace state.cast with new
  // objects, so a reference captured here would go stale and silently swallow edits.
  root.className = 'char';
  root.innerHTML = `<div class="char-title">${who === 'you' ? 'Your character' : "Narrator's character"}</div>
    <input class="cname" placeholder="Name" />
    <textarea class="cdesc" rows="3" placeholder="Appearance: age, build, hair, clothing… Used for the portrait and for scene images."></textarea>
    <div class="cimg"></div>
    <div class="editrow">
      <button class="cgen primary">Generate portrait</button><button class="cup">Upload…</button><button class="crm">Remove</button>
    </div>`;
  const name = root.querySelector('.cname') as HTMLInputElement;
  const desc = root.querySelector('.cdesc') as HTMLTextAreaElement;
  name.addEventListener('input', () => { state.cast[who].name = name.value; persist(); });
  name.addEventListener('change', render); // refresh names shown in the story
  desc.addEventListener('input', () => { state.cast[who].description = desc.value; persist(); });
  root.querySelector('.cgen')!.addEventListener('click', () => void makePortrait(who));
  root.querySelector('.cup')!.addEventListener('click', () => uploadPortrait(who));
  root.querySelector('.crm')!.addEventListener('click', () => {
    const c = state.cast[who];
    delete c.image; delete c.avatar; persist(); render();
  });
}

function syncCastInputs() {
  for (const w of WHO) {
    const root = $(`#cast-${w}`);
    (root.querySelector('.cname') as HTMLInputElement).value = state.cast[w].name;
    (root.querySelector('.cdesc') as HTMLTextAreaElement).value = state.cast[w].description;
  }
}

function refreshCast() {
  for (const w of WHO) {
    const root = $(`#cast-${w}`);
    const c = state.cast[w], busy = portraitBusy.has(w);
    const box = root.querySelector('.cimg') as HTMLElement;
    if (busy) box.innerHTML = '<div class="hint">Generating portrait…</div>';
    else if (c.image) {
      if ((box.firstElementChild as HTMLImageElement | null)?.src !== c.image) {
        const img = document.createElement('img');
        img.src = c.image; img.alt = 'Portrait';
        box.replaceChildren(img);
      }
    } else box.replaceChildren();
    (root.querySelector('.cgen') as HTMLButtonElement).disabled = busy;
    (root.querySelector('.cgen') as HTMLButtonElement).textContent = c.image ? 'Regenerate portrait' : 'Generate portrait';
    (root.querySelector('.crm') as HTMLButtonElement).hidden = !c.image;
  }
}

const pickers: Record<string, { refresh: () => void }> = {};

/** Dropdown of known models plus "Custom…" that reveals a text box for pasting any OpenRouter slug. */
function modelPicker(
  id: string, options: { value: string; label: string }[], get: () => string, set: (v: string) => void,
) {
  const root = $(`#${id}`);
  const sel = document.createElement('select');
  const txt = document.createElement('input');
  txt.placeholder = 'vendor/model-name'; txt.spellcheck = false;
  sel.innerHTML = options.map(o => `<option value="${o.value}">${o.label}</option>`).join('') +
    '<option value="__custom">Custom…</option>';
  root.append(sel, txt);
  const refresh = () => {
    const v = get();
    const known = options.some(o => o.value === v);
    sel.value = known ? v : '__custom';
    txt.hidden = known;
    if (!known) txt.value = v;
  };
  sel.addEventListener('change', () => {
    if (sel.value === '__custom') { txt.hidden = false; txt.value = get() || ''; txt.focus(); return; }
    set(sel.value); persist(); refresh(); updateThinkingUI();
  });
  txt.addEventListener('input', () => { set(txt.value.trim()); persist(); updateThinkingUI(); });
  refresh();
  return { refresh };
}

function buildUI() {
  $('#app').innerHTML = `
  <aside id="side">
    <h1>WriteTogether</h1>
    <label>Scene <small>(optional, saved with this chat)</small></label>
    <textarea id="scene" placeholder="Describe the setting, characters and situation for this story…"></textarea>
    <details id="cast" open>
      <summary>Characters <small>(portraits, avatars, consistent scene images)</small></summary>
      <label>Portrait style</label>
      <select id="portraitStyle"><option value="photo">Photorealistic</option><option value="illustration">Semi-realistic illustration</option><option value="anime">Anime</option><option value="sketch">Pencil sketch</option><option value="cartoon">Cartoon</option></select>
      <div id="cast-you"></div>
      <div id="cast-them"></div>
    </details>
    <details id="settings">
      <summary>Settings</summary>
      <label>System instructions <small>(saved with settings)</small></label>
      <textarea id="systemPrompt" rows="6"></textarea>
      <label>Memories <small>(short background facts, saved with settings)</small></label>
      <textarea id="memories" rows="4" placeholder="e.g. Dan hates being rushed. Leo teases when nervous. They met at the gym."></textarea>
      <label>OpenRouter API key <small>(for OpenRouter models)</small></label>
      <input id="apiKey" type="password" autocomplete="off" placeholder="sk-or-…" />
      <label>Venice API key <small>(for Venice text and image models)</small></label>
      <input id="veniceKey" type="password" autocomplete="off" placeholder="Venice key…" />
      <label>Chat model</label>
      <div id="chatModel" class="picker"></div>
      <label>Thinking <small>(reasoning before replying)</small></label>
      <select id="thinking"><option value="default">Model default</option><option value="off">Off</option><option value="low">Low</option><option value="high">High</option><option value="max">Max</option></select>
      <p class="hint" id="thinkingHint"></p>
      <label>Image-prompt model <small>(blank = chat model)</small></label>
      <div id="promptModel" class="picker"></div>
      <label>Image model</label>
      <div id="imageModel" class="picker"></div>
      <label>Image aspect ratio</label>
      <select id="aspect"><option>1:1</option><option>3:4</option><option>4:3</option><option>16:9</option><option>9:16</option></select>
      <label>Image style guide <small>(look and mood; sent to the image-prompt writer, saved with settings)</small></label>
      <textarea id="imageStyle" rows="7"></textarea>
      <div class="side-actions"><button id="styleReset" title="Restore the default style guide">Reset style</button></div>
      <p class="hint">Your keys are stored only in this browser and sent only to the matching service (openrouter.ai or venice.ai).</p>
      <div class="side-actions">
        <button id="saveSettings" title="Save API key, models and system instructions to a file">Save settings…</button>
        <button id="loadSettings" title="Load API key, models and system instructions from a file">Load settings…</button>
      </div>
      <p class="hint">Settings files include your API keys in plain text. Keep them private.</p>
      <details id="logbox">
        <summary>Image log <small>(diagnostics)</small></summary>
        <p class="hint">Every image request this browser makes: model, result (ok, blank, flagged or error), what the provider answered, and how bright the picture is. Kept in this browser only. Prompts are included.</p>
        <div id="logrows"></div>
        <div class="side-actions">
          <button id="logDl">Download log</button>
          <button id="logClear">Clear</button>
        </div>
      </details>
    </details>
    <div class="side-actions">
      <button id="export">Export chat</button>
      <button id="import">Import chat</button>
      <button id="clear" class="danger">New chat</button>
    </div>
  </aside>
  <main>
    <div id="banner" hidden></div>
    <div id="topbar">
      <button id="toggleSide" title="Show or hide the scene, characters and settings">‹ Hide setup</button>
      <div class="seg"><button id="v-paged" title="One turn per page, with a stable photo">Paged</button><button id="v-chat" title="Scrolling conversation">Chat</button><button id="v-builder" title="Plan new scenes, characters and memories from earlier chats">Builder</button></div>
      <div id="pagernav">
        <button id="p-first" title="First page">«</button><button id="p-prev" title="Previous page (←)">‹</button>
        <span id="pageno"></span>
        <button id="p-next" title="Next page (→)">›</button><button id="p-last" title="Latest page">»</button>
      </div>
      <div class="toggles">
        <label class="auto" title="Reasoning before each reply. Change it and press regenerate (↻) to compare."><span>Thinking</span> <select id="thinkingTop"><option value="default">Default</option><option value="off">Off</option><option value="low">Low</option><option value="high">High</option><option value="max">Max</option></select></label>
        <label class="auto" title="Send the character portraits to the image model as reference images. Off = rely on the written appearance descriptions only."><input type="checkbox" id="useRefs" /> Reference images</label>
        <label class="auto" title="Generate a companion image after every reply"><input type="checkbox" id="autoImage" /> Auto photo</label>
      </div>
    </div>
    <div id="builder" hidden></div>
    <div id="chat"></div>
    <div id="pager"><div id="pagetext"></div><div id="pageimg"></div></div>
    <form id="composer">
      <div class="compose-main">
        <div class="tabs" role="tablist">
          <button type="button" id="tab-ic" role="tab" title="In-character message">In character</button>
          <button type="button" id="tab-ooc" role="tab" title="Out-of-character note, sent as [OOC: …]">OOC</button>
          <span class="tabhint">Both are sent together</span>
        </div>
        <textarea id="input"></textarea>
      </div>
      <button id="send" class="primary" type="submit">Send</button>
    </form>
  </main>`;

  const bind = (id: string, get: () => string, set: (v: string) => void) => {
    const el = $<HTMLInputElement>('#' + id); el.value = get();
    el.addEventListener('input', () => { set(el.value); persist(); });
  };
  const s = state.settings;
  bind('scene', () => state.scene, v => state.scene = v);
  WHO.forEach(buildCast);
  syncCastInputs();
  bind('systemPrompt', () => s.systemPrompt, v => s.systemPrompt = v);
  bind('memories', () => s.memories, v => s.memories = v);
  bind('imageStyle', () => s.imageStyle, v => s.imageStyle = v);
  $('#styleReset').addEventListener('click', () => {
    s.imageStyle = DEFAULT_IMAGE_STYLE; $<HTMLTextAreaElement>('#imageStyle').value = s.imageStyle; persist();
  });
  bind('portraitStyle', () => s.portraitStyle, v => s.portraitStyle = v as typeof s.portraitStyle);
  bind('apiKey', () => s.apiKey, v => s.apiKey = v.trim());
  bind('veniceKey', () => s.veniceKey, v => s.veniceKey = v.trim());
  const textOpts = TEXT_MODELS.map(m => ({ value: m.id, label: textLabel(m) }));
  pickers.chatModel = modelPicker('chatModel', textOpts, () => s.chatModel, v => s.chatModel = v);
  pickers.promptModel = modelPicker('promptModel', [{ value: '', label: 'Same as chat model' }, ...textOpts],
    () => s.promptModel, v => s.promptModel = v);
  pickers.imageModel = modelPicker('imageModel', IMAGE_MODELS.map(m => ({ value: m.id, label: modelLabel(m) })),
    () => s.imageModel, v => s.imageModel = v);
  bind('aspect', () => s.aspect, v => s.aspect = v);
  if (!s.apiKey && !s.veniceKey) ($('#settings') as HTMLDetailsElement).open = true;

  $('#chat').addEventListener('click', onChatClick);
  $('#pager').addEventListener('click', onChatClick);
  const setView = (v: 'paged' | 'chat' | 'builder') => { state.settings.view = v; persist(); render(); };
  $('#toggleSide').addEventListener('click', () => { state.settings.sidebar = !state.settings.sidebar; persist(); render(); });
  $('#v-paged').addEventListener('click', () => setView('paged'));
  $('#v-chat').addEventListener('click', () => setView('chat'));
  $('#v-builder').addEventListener('click', () => setView('builder'));
  for (const id of ['thinking', 'thinkingTop']) {
    $(`#${id}`).addEventListener('change', e => {
      state.settings.thinking = (e.target as HTMLSelectElement).value as Thinking; persist(); updateThinkingUI();
    });
  }
  $('#useRefs').addEventListener('change', e => { state.settings.useRefs = (e.target as HTMLInputElement).checked; persist(); render(); });
  $('#autoImage').addEventListener('change', e => { state.settings.autoImage = (e.target as HTMLInputElement).checked; persist(); });
  const nav = () => pageIndex(pages().length);
  $('#p-first').addEventListener('click', () => goto(0));
  $('#p-prev').addEventListener('click', () => goto(nav() - 1));
  $('#p-next').addEventListener('click', () => goto(nav() + 1));
  $('#p-last').addEventListener('click', () => goto(Infinity));
  document.addEventListener('keydown', e => {
    if (state.settings.view !== 'paged' || e.altKey || e.ctrlKey || e.metaKey) return;
    if ((e.target as HTMLElement).closest('textarea, input, select')) return;
    if (e.key === 'ArrowLeft') goto(nav() - 1);
    if (e.key === 'ArrowRight') goto(nav() + 1);
  });
  $('#tab-ic').addEventListener('click', () => setMode(false));
  $('#tab-ooc').addEventListener('click', () => setMode(true));
  $('#composer').addEventListener('submit', e => {
    e.preventDefault();
    if (streamingId) abort?.abort(); else send();
  });
  $('#input').addEventListener('input', () => { fitInput(); updateComposer(); });
  $('#input').addEventListener('keydown', e => {
    const k = e as KeyboardEvent;
    if (k.key === 'Enter' && !k.shiftKey && !k.isComposing) { k.preventDefault(); if (!streamingId) send(); }
  });
  $('#logDl').addEventListener('click', () => {
    saveTextFile('writetogether-image-log.json', JSON.stringify(activityLog, null, 1)).catch(err => { banner = `Download failed: ${(err as Error).message}`; render(); });
  });
  $('#logClear').addEventListener('click', () => {
    if (!activityLog.length || !confirm('Clear the image log?')) return;
    activityLog.length = 0; logSave(activityLog); renderLog();
  });
  $('#clear').addEventListener('click', async () => {
    const had = state.messages.length > 0;
    if (!confirm('Start a new chat? ' + (had ? 'The current chat is saved to your Builder library first. ' : '') +
      'The messages, scene and characters are cleared; settings and system instructions are kept.')) return;
    if (had) { try { await archiveCurrent(); toast('Previous chat saved to the library.'); } catch (e) { banner = `Could not save to the library: ${(e as Error).message}`; } }
    state.messages = []; state.scene = ''; state.cast = structuredClone(defaults.cast);
    $<HTMLTextAreaElement>('#scene').value = '';
    syncCastInputs();
    persist(); render();
  });
  const fail = (what: string) => (err: unknown) => { banner = `${what} failed: ${(err as Error).message}`; render(); };
  $('#export').addEventListener('click', () => {
    const data = { app: 'writetogether-chat', version: 3, scene: state.scene, cast: state.cast, messages: state.messages };
    saveTextFile('writetogether-chat.json', JSON.stringify(data, null, 1)).catch(fail('Export'));
  });
  $('#import').addEventListener('click', async () => {
    try {
      const t = await openTextFile();
      if (t === null) return;
      const j = JSON.parse(t);
      if (!Array.isArray(j.messages)) throw new Error('not a chat export');
      // Older exports stored the scene under "system".
      state.scene = typeof j.scene === 'string' ? j.scene : typeof j.system === 'string' ? j.system : '';
      state.messages = j.messages;
      state.cast = {
        you: { ...defaults.cast.you, ...j.cast?.you },
        them: { ...defaults.cast.them, ...j.cast?.them },
      };
      $<HTMLTextAreaElement>('#scene').value = state.scene;
      syncCastInputs();
      persist(); render();
    } catch (err) { fail('Import')(err); }
  });
  $('#saveSettings').addEventListener('click', () => {
    const data = { app: 'writetogether-settings', version: 2, settings: state.settings };
    saveTextFile('writetogether-settings.json', JSON.stringify(data, null, 1)).catch(fail('Save settings'));
  });
  $('#loadSettings').addEventListener('click', async () => {
    try {
      const t = await openTextFile();
      if (t === null) return;
      const j = JSON.parse(t);
      if (j.app !== 'writetogether-settings' || typeof j.settings !== 'object' || !j.settings) {
        throw new Error('not a WriteTogether settings file');
      }
      // Copy only known string fields so a malformed file can't inject anything else.
      for (const k of Object.keys(state.settings) as (keyof typeof state.settings)[]) {
        if (typeof j.settings[k] === typeof state.settings[k]) (state.settings as unknown as Record<string, unknown>)[k] = j.settings[k];
      }
      // Version-1 settings files kept the system prompt at the top level.
      if (typeof j.settings.systemPrompt !== 'string' && typeof j.system === 'string') {
        state.settings.systemPrompt = j.system;
      }
      $<HTMLTextAreaElement>('#systemPrompt').value = state.settings.systemPrompt;
      $<HTMLTextAreaElement>('#memories').value = state.settings.memories;
      $<HTMLTextAreaElement>('#imageStyle').value = state.settings.imageStyle;
      $<HTMLInputElement>('#apiKey').value = state.settings.apiKey;
      $<HTMLInputElement>('#veniceKey').value = state.settings.veniceKey;
      $<HTMLSelectElement>('#aspect').value = state.settings.aspect;
      Object.values(pickers).forEach(p => p.refresh());
      banner = ''; persist(); render();
    } catch (err) { fail('Load settings')(err); }
  });
}

function toast(msg: string) {
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.append(t); }
  t.textContent = msg; t.hidden = false;
  clearTimeout((toast as unknown as { h?: number }).h);
  (toast as unknown as { h?: number }).h = window.setTimeout(() => { t!.hidden = true; }, 3500);
}

load().then(async s => {
  state = s;
  activityLog.push(...(await logLoad()));
  buildUI();
  renderLog();
  initBuilder({
    state: () => state, persist, md, toast,
    banner: m => { banner = m; render(); },
    openSidebar: () => { state.settings.sidebar = true; render(); },
  });
  pickers.builderModel = modelPicker('b-model', [{ value: '', label: 'Builder model: same as chat model' },
    ...TEXT_MODELS.map(m => ({ value: m.id, label: textLabel(m) }))], () => state.settings.builderModel, v => state.settings.builderModel = v);
  render();
  void loadReasoningInfo().then(updateThinkingUI);
});
