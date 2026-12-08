// Image models that passed the NSFW-prompt test (tools/model-test). Price = measured $/image at 1:1.
export interface ImageModel {
  /** Unique dropdown key. Normally the OpenRouter slug; a variant adds "#something" and sets `slug`. */
  id: string;
  /** The real OpenRouter model slug when `id` is a variant key. */
  slug?: string;
  /** Which service runs the model. Default (absent) is OpenRouter. */
  provider?: 'venice';
  /** Venice only: whether the model takes `aspect_ratio` ('ratio') or pixel `width`/`height` ('size'). */
  sizing?: 'ratio' | 'size';
  /** Quality tier sent as `quality` (FLUX 3.1 prices low and high separately). */
  quality?: 'low' | 'high';
  label: string;
  price: number;
  speed: string;
  /** Reference-image support: max images, and measured extra $ per reference image. Absent = not usable. */
  maxRefs?: number;
  refCost?: number;
  /** Output size tier sent as `resolution` (some models price by tier; omit for the model default). */
  resolution?: string;
  /** Provider passthrough options that relax moderation, if the provider has such a knob. */
  prov?: [provider: string, options: Record<string, unknown>];
}

export const IMAGE_MODELS: ImageModel[] = [
  { id: 'black-forest-labs/flux.2-klein-4b', label: 'FLUX.2 klein 4B', price: 0.014, speed: '~4s', maxRefs: 4, refCost: 0.001, prov: ['black-forest-labs', { safety_tolerance: 5 }] },
  { id: 'black-forest-labs/flux.2-pro', label: 'FLUX.2 pro', price: 0.03, speed: '~13s', maxRefs: 8, refCost: 0.015, prov: ['black-forest-labs', { safety_tolerance: 5 }] },
  // New in Oct 2026, not yet checked against the moderation test. BFL approves safety_tolerance per model:
  // for FLUX 3 the maximum approved for this account is 4 (sending 5 returns a 422). Reference cost unmeasured.
  // FLUX 3.1 Image (Dec 2026): $0.0075 low / $0.015 high at 1K, up to 10 references. Untested against moderation;
  // safety_tolerance 4 is the maximum BFL approved for FLUX 3 on this account (3.1 may differ: a 422 names the limit).
  { id: 'black-forest-labs/flux-3-1-image', label: 'FLUX 3.1 low (new)', price: 0.0075, speed: 'untested', maxRefs: 10, refCost: 0, resolution: '1K', quality: 'low', prov: ['black-forest-labs', { safety_tolerance: 4 }] },
  { id: 'black-forest-labs/flux-3-1-image#high', slug: 'black-forest-labs/flux-3-1-image', label: 'FLUX 3.1 high (new)', price: 0.015, speed: 'untested', maxRefs: 10, refCost: 0, resolution: '1K', quality: 'high', prov: ['black-forest-labs', { safety_tolerance: 4 }] },
  { id: 'black-forest-labs/flux-3-image-klein', label: 'FLUX 3 Klein (new)', price: 0.008, speed: 'untested', maxRefs: 10, refCost: 0, resolution: '768', prov: ['black-forest-labs', { safety_tolerance: 4 }] },
  // Qwen Image 2.1 Turbo: flat $0.0184 at 1K and 2K; reference images are free on OpenRouter. Qwen Image 3 had its
  // references blocked by Alibaba's moderation; 2.1 is untested with references (blocked ones fall back to text-only).
  { id: 'qwen/qwen-image-2.1-turbo', label: 'Qwen Image 2.1 Turbo', price: 0.0184, speed: 'untested', maxRefs: 4, refCost: 0, resolution: '1K' },
  { id: 'sourceful/riverflow-v2.5-fast', label: 'Riverflow v2.5 fast', price: 0.022, speed: '~40s', maxRefs: 4, refCost: 0.065 },
  { id: 'sourceful/riverflow-v2-fast', label: 'Riverflow v2 fast', price: 0.02, speed: '~3.5min', maxRefs: 4, refCost: 0.2 },
  // Qwen: Alibaba's moderation blocked requests once reference images were attached, so no maxRefs.
  { id: 'qwen/qwen-image-3', label: 'Qwen Image 3', price: 0.03, speed: '~85s' },
  { id: 'qwen/qwen-image-3-pro', label: 'Qwen Image 3 pro', price: 0.04, speed: '~60s' },
  // Venice (needs a Venice key). Tested with an adult-leaning prompt: none refused, and Chroma, Qwen 2.1 Turbo and
  // Seedream 5.5 followed the prompt best. Calls send safe_mode:false (unblurred). No reference-image support here,
  // so these rely on the written character descriptions.
  { id: 'venice:chroma', slug: 'chroma', provider: 'venice', sizing: 'size', label: 'Chroma', price: 0.01, speed: '~8s' },
  { id: 'venice:qwen-image-2-1-turbo', slug: 'qwen-image-2-1-turbo', provider: 'venice', sizing: 'ratio', label: 'Qwen Image 2.1 Turbo', price: 0.02, speed: '~7s' },
  { id: 'venice:seedream-v5-5', slug: 'seedream-v5-5', provider: 'venice', sizing: 'ratio', label: 'Seedream 5.5', price: 0.0255, speed: '~21s' },
  { id: 'venice:z-image-turbo', slug: 'z-image-turbo', provider: 'venice', sizing: 'size', label: 'Z-Image Turbo', price: 0.01, speed: '~3s' },
  { id: 'venice:lustify-v8', slug: 'lustify-v8', provider: 'venice', sizing: 'size', label: 'Lustify v8 (adult-tuned)', price: 0.01, speed: '~5s' },
];

export const modelInfo = (id: string) => IMAGE_MODELS.find(m => m.id === id);
/** Which service runs a model: OR = OpenRouter, VNC = Venice. */
export const vendorTag = (id: string, provider?: string) => (provider === 'venice' || id.startsWith('venice:') ? '[VNC]' : '[OR]');
export const modelLabel = (m: ImageModel) => `${vendorTag(m.id, m.provider)} ${m.label} — $${+m.price.toFixed(4)} · ${m.speed}`;

export interface TextModel { id: string; label: string }
export const textLabel = (m: TextModel) => `${vendorTag(m.id)} ${m.label}`;

export const TEXT_MODELS: TextModel[] = [
  // OpenRouter prices are list prices per 1M tokens (input / output), December 2026.
  { id: 'z-ai/glm-5.3-flash', label: 'GLM 5.3 Flash — $0.04 / $0.078 (always thinks)' },
  { id: '~deepseek/deepseek-flash-latest', label: 'DeepSeek Flash (latest) — $0.02 / $0.20' },
  { id: 'qwen/qwen4-35b-a3b', label: 'Qwen4 35B-A3B (new) — $0.06 / $0.36' },
  { id: 'qwen/qwen4-35b-a3b:tee', label: 'Qwen4 35B-A3B TEE (new) — $0.039 / $0.29' },
  { id: 'thinkingmachines/inkling-2-mini', label: 'Inkling 2 Mini (new) — $0.06 / $0.24' },
  { id: 'thinkingmachines/inkling-2-mini:tee', label: 'Inkling 2 Mini TEE (new) — $0.024 / $0.097' },
  // Venice (needs a Venice key; ids start "venice:"). Models marked "private" by Venice; prices per 1M tokens.
  { id: 'venice:qwen-4-35b-a3b', label: 'Qwen4 35B-A3B (beta) — $0.04 / $0.30' },
  { id: 'venice:deepseek-v4-flash', label: 'DeepSeek V4 Flash — $0.138 / $0.275' },
  { id: 'venice:deepseek-v4-1-flash-1017', label: 'DeepSeek V4.1 Flash 1017 — $0.30 / $1.20' },
  { id: 'venice:deepseek-v4-1-flash-1017-uncensored', label: 'DeepSeek V4.1 Flash Uncensored — $0.33 / $1.32' },
  { id: 'venice:z-ai-glm-5-3-flash', label: 'GLM 5.3 Flash — $0.15 / $0.50' },
  { id: 'venice:glm-5-3-flash-uncensored', label: 'GLM 5.3 Flash Uncensored — $0.165 / $0.55' },
  { id: 'venice:inkling-2-mini', label: 'Inkling 2 Mini — $0.12 / $0.50' },
  { id: 'venice:venice-uncensored-1-2', label: 'Venice Uncensored 1.2 — $0.20 / $0.90' },
  { id: 'venice:venice-uncensored-role-play', label: 'Venice Role Play Uncensored — $0.50 / $2.00 (4K reply cap)' },
];

// Defaults for new installs. Saved settings in the browser take precedence.
export const DEFAULT_CHAT_MODEL = TEXT_MODELS[0].id;
export const DEFAULT_PROMPT_MODEL = ''; // '' = same as the chat model
export const DEFAULT_IMAGE_MODEL = IMAGE_MODELS[0].id;
