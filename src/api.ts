import { modelInfo, type ImageModel } from './models';

const BASE = 'https://openrouter.ai/api/v1';

export interface ChatMsg { role: 'system' | 'user' | 'assistant'; content: string }

function headers(key: string) {
  return {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': location.origin,
    'X-Title': 'WriteTogether',
  };
}

async function fail(res: Response, who = 'OpenRouter'): Promise<never> {
  let detail = '';
  try {
    const j = await res.json();
    detail = j?.error?.message ?? (typeof j?.error === 'string' ? j.error : j?.message ?? '');
  } catch { /* ignore */ }
  throw new Error(`${who} ${res.status}${detail ? `: ${detail}` : ''}`);
}

/** What a provider actually answered, for the diagnostics log. */
export interface CallMeta { status?: number; headers?: Record<string, string>; cost?: number; error?: string }

/** Response headers worth keeping (drops generic transport noise). Venice and OpenRouter expose theirs to the browser. */
function noteResponse(res: Response, meta?: CallMeta) {
  if (!meta) return;
  meta.status = res.status;
  meta.headers = Object.fromEntries([...res.headers.entries()]
    .filter(([k]) => !/^(date|server|connection|vary|cf-cache-status|alt-svc|strict-transport-security|content-length|access-control-.*|x-content-type-options|report-to|nel|content-encoding|transfer-encoding)$/i.test(k)));
}

/** Like fail(), but also records the provider's error text in `meta`. */
async function failWith(res: Response, who: string, meta?: CallMeta, fallbackDetail = ''): Promise<never> {
  let detail = '';
  try {
    const j = await res.json();
    detail = j?.error?.message ?? (typeof j?.error === 'string' ? j.error : j?.message ?? '');
  } catch { /* ignore */ }
  detail ||= fallbackDetail;
  const msg = `${who} ${res.status}${detail ? `: ${detail}` : ''}`;
  if (meta) meta.error = msg;
  throw new Error(msg);
}

export interface Keys { openrouter: string; venice: string }
const VENICE = 'https://api.venice.ai/api/v1';

/** Text models are routed by id: "venice:<model>" goes to Venice, anything else to OpenRouter. */
function route(model: string, keys: Keys) {
  return model.startsWith('venice:')
    ? { base: VENICE, key: keys.venice, slug: model.slice(7), venice: true, who: 'Venice' }
    : { base: BASE, key: keys.openrouter, slug: model, venice: false, who: 'OpenRouter' };
}

/** A user-facing message if the key needed for this text model is missing, else null. */
export function keyProblem(model: string, keys: Keys): string | null {
  const r = route(model, keys);
  return r.key ? null : `Add your ${r.who} API key in Settings first.`;
}

// Venice-specific request fields: don't inject Venice's own system prompt (the app sends its own), and never show <think> text.
const veniceParams = { include_venice_system_prompt: false, strip_thinking_response: true };

/** Streams a chat completion, calling onToken with each text delta. Returns full text. */
export async function streamChat(
  keys: Keys, model: string, messages: ChatMsg[],
  onToken: (delta: string, full: string) => void, signal: AbortSignal,
  reasoning?: Record<string, unknown>,
): Promise<string> {
  const r = route(model, keys);
  const res = await fetch(`${r.base}/chat/completions`, {
    method: 'POST', headers: headers(r.key), signal,
    body: JSON.stringify({
      model: r.slug, messages, stream: true, ...(reasoning && { reasoning }),
      ...(r.venice && { venice_parameters: veniceParams }),
    }),
  });
  if (!res.ok) return fail(res, r.who);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '', full = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue; // also skips ": OPENROUTER PROCESSING" comments
      const data = line.slice(5).trim();
      if (data === '[DONE]') return full;
      try {
        const j = JSON.parse(data);
        if (j.error) throw new Error(j.error.message ?? 'Stream error');
        const delta: string | undefined = j.choices?.[0]?.delta?.content;
        if (delta) { full += delta; onToken(delta, full); }
      } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    }
  }
  return full;
}

export async function completeChat(keys: Keys, model: string, messages: ChatMsg[]): Promise<string> {
  const r = route(model, keys);
  const res = await fetch(`${r.base}/chat/completions`, {
    method: 'POST', headers: headers(r.key),
    body: JSON.stringify({ model: r.slug, messages, ...(r.venice && { venice_parameters: veniceParams }) }),
  });
  if (!res.ok) return fail(res, r.who);
  const j = await res.json();
  const text = j.choices?.[0]?.message?.content;
  if (!text) throw new Error('Model returned no content');
  return String(text).trim();
}

/** Text-to-image via OpenRouter's /images endpoint. Returns a data: or http URL. */
export async function generateImage(
  key: string, model: string, prompt: string, aspect: string, refs: string[] = [], meta?: CallMeta,
): Promise<string> {
  const info = modelInfo(model);
  const prov = info?.prov;
  const res = await fetch(`${BASE}/images`, {
    method: 'POST', headers: headers(key),
    body: JSON.stringify({
      model: info?.slug ?? model, prompt, n: 1, aspect_ratio: aspect,
      ...(info?.resolution && { resolution: info.resolution }),
      ...(info?.quality && { quality: info.quality }),
      ...(prov && { provider: { options: { [prov[0]]: prov[1] } } }),
      ...(refs.length && { input_references: refs.map(url => ({ type: 'image_url', image_url: { url } })) }),
    }),
  });
  noteResponse(res, meta);
  if (!res.ok) return failWith(res, 'OpenRouter', meta);
  const j = await res.json();
  if (meta) meta.cost = j.usage?.cost;
  const item = j.data?.[0];
  if (item?.b64_json) return `data:${item.media_type ?? 'image/png'};base64,${item.b64_json}`;
  if (item?.url) return item.url;
  if (meta) meta.error = `No image in response: ${JSON.stringify(j).slice(0, 300)}`;
  throw new Error('No image returned (the model may have refused the prompt)');
}

const VENICE_SIZES: Record<string, [number, number]> = {
  '1:1': [1024, 1024], '3:4': [768, 1024], '4:3': [1024, 768], '9:16': [768, 1344], '16:9': [1344, 768],
};

/** Text-to-image via Venice's native endpoint. `safe_mode: false` asks for unblurred output (adult content is allowed for adults). */
export async function generateVeniceImage(key: string, info: ImageModel, prompt: string, aspect: string, meta?: CallMeta): Promise<string> {
  const [w, h] = VENICE_SIZES[aspect] ?? VENICE_SIZES['3:4'];
  const ratio = aspect === '4:3' ? '3:2' : aspect; // aspect-ratio models have no 4:3
  const res = await fetch(`${VENICE}/image/generate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: info.slug, prompt, format: 'jpeg', safe_mode: false,
      ...(info.sizing === 'ratio' ? { aspect_ratio: ratio } : { width: w, height: h }),
    }),
  });
  noteResponse(res, meta);
  if (!res.ok) return failWith(res, 'Venice', meta, res.status === 402 ? 'insufficient balance' : '');
  const j = await res.json();
  const b64 = j.images?.[0];
  if (!b64) {
    if (meta) meta.error = `No image in response: ${JSON.stringify(j).slice(0, 300)}`;
    throw new Error('Venice returned no image');
  }
  if (meta) meta.cost = info.price; // Venice bills the listed per-image price
  return `data:image/jpeg;base64,${b64}`;
}

// ---- Thinking (reasoning) control -------------------------------------------------------------
// OpenRouter takes a unified `reasoning` parameter, but what a model allows differs: some can't turn
// thinking off ("mandatory") and each supports a different set of effort levels. /models tells us which.

export type Thinking = 'default' | 'off' | 'low' | 'high' | 'max';
interface ReasoningInfo { mandatory?: boolean; default_enabled?: boolean; default_effort?: string; supported_efforts?: string[] }
let reasoningInfo: Map<string, ReasoningInfo> | null = null;
interface VeniceThinking { reasons: boolean; options: string[]; def?: string }
let veniceInfo: Map<string, VeniceThinking> | null = null;
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Fetches model capabilities once (public endpoints). Failure is harmless: requests then use best-effort values. */
export async function loadReasoningInfo(): Promise<void> {
  await Promise.allSettled([
    reasoningInfo ? null : fetch(`${BASE}/models`).then(async res => {
      if (!res.ok) return;
      const data = (await res.json()).data as { id: string; reasoning?: ReasoningInfo }[];
      reasoningInfo = new Map(data.filter(m => m.reasoning).map(m => [m.id, m.reasoning!]));
    }),
    veniceInfo ? null : fetch(`${VENICE}/models?type=text`).then(async res => {
      if (!res.ok) return;
      const data = (await res.json()).data as { id: string; model_spec?: { capabilities?: Record<string, unknown> } }[];
      veniceInfo = new Map(data.map(m => {
        const c = m.model_spec?.capabilities ?? {};
        return [m.id, {
          reasons: !!c.supportsReasoning,
          options: (c.reasoningEffortOptions as string[] | undefined) ?? [],
          def: c.defaultReasoningEffort as string | undefined,
        }];
      }));
    }),
  ]);
}

/** The `reasoning` request value for the user's setting on this model, plus a plain-language note. */
export function reasoningFor(model: string, setting: Thinking): { param?: Record<string, unknown>; note: string } {
  if (model.startsWith('venice:')) return veniceReasoning(model.slice(7), setting);
  if (setting === 'default') return { note: describeDefault(model) };
  const info = reasoningInfo?.get(model);
  const want = setting === 'off' ? 'none' : setting;
  if (!info) return { param: want === 'none' ? { enabled: false } : { effort: want }, note: 'Model capabilities unknown; sending the setting as-is.' };
  const sup = (info.supported_efforts ?? []).filter(e => e !== 'none');
  const nearest = (target: string) => sup.length
    ? sup.reduce((a, b) => (Math.abs(EFFORTS.indexOf(b) - EFFORTS.indexOf(target)) < Math.abs(EFFORTS.indexOf(a) - EFFORTS.indexOf(target)) ? b : a))
    : target;
  if (want === 'none') {
    if (!info.mandatory) return { param: { effort: 'none' }, note: 'Thinking off.' };
    const low = nearest('low');
    return { param: { effort: low }, note: `This model always thinks and cannot be switched off, so "Off" uses its lowest level (${low}).` };
  }
  const use = nearest(want);
  return { param: { effort: use }, note: use === want ? `Thinking ${use}.` : `This model has no "${want}" level; using "${use}".` };
}

function veniceReasoning(slug: string, setting: Thinking): { param?: Record<string, unknown>; note: string } {
  const v = veniceInfo?.get(slug);
  if (setting === 'default') {
    if (!v) return { note: "Uses the model's own default." };
    return { note: v.reasons ? `Model default: thinks${v.def ? ` (${v.def})` : ''}.` : 'This model does not think.' };
  }
  if (v && !v.reasons) return { note: 'This model does not think, so this setting has no effect.' };
  if (setting === 'off') {
    return { param: { enabled: false }, note: 'Thinking off (some models cannot switch it off and will keep thinking).' };
  }
  const opts = (v?.options ?? []).filter(e => e !== 'none');
  if (!opts.length) return { note: 'This model has no thinking levels; using its default.' };
  const use = opts.reduce((a, b) => (Math.abs(EFFORTS.indexOf(b) - EFFORTS.indexOf(setting)) < Math.abs(EFFORTS.indexOf(a) - EFFORTS.indexOf(setting)) ? b : a));
  return { param: { effort: use }, note: use === setting ? `Thinking ${use}.` : `This model has no "${setting}" level; using "${use}".` };
}

function describeDefault(model: string): string {
  const i = reasoningInfo?.get(model);
  if (!i) return 'Uses the model\'s own default.';
  const on = i.default_enabled ? `thinks by default${i.default_effort ? ` (${i.default_effort})` : ''}` : 'does not think by default';
  return `Model default: ${on}${i.mandatory ? '; thinking cannot be turned off' : ''}.`;
}
