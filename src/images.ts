// Small canvas helpers: keep stored/sent images light, crop avatars out of full-body portraits, and spot blank outputs.
function loadImg(src: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const i = new Image();
    i.crossOrigin = 'anonymous';
    i.onload = () => res(i); i.onerror = () => rej(new Error('Could not read image'));
    i.src = src;
  });
}

/** A canvas context pre-filled white: JPEG has no transparency, so transparent pixels would otherwise turn black. */
function whiteCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  return [c, g];
}

/** Scale so the longest side is at most `max`, re-encoded as JPEG (keeps requests and storage small). */
export async function downscale(src: string, max = 768, quality = 0.88): Promise<string> {
  try {
    const img = await loadImg(src);
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const [c, g] = whiteCanvas(Math.round(img.naturalWidth * k), Math.round(img.naturalHeight * k));
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', quality);
  } catch { return src; }
}

/**
 * Square avatar. For tall (full-body) portraits this crops the head-and-shoulders area at the top centre;
 * for other shapes it takes the centre square.
 */
export async function makeAvatar(src: string, size = 128): Promise<string | undefined> {
  try {
    const img = await loadImg(src);
    const w = img.naturalWidth, h = img.naturalHeight;
    const tall = h >= w * 1.2;
    const side = tall ? Math.round(w * 0.55) : Math.min(w, h);
    const sx = Math.round((w - side) / 2);
    const sy = tall ? Math.round(h * 0.01) : Math.round((h - side) / 2);
    const [c, g] = whiteCanvas(size, size);
    g.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    return c.toDataURL('image/jpeg', 0.85);
  } catch { return undefined; }
}

export interface ImageStats { w: number; h: number; mean: number; std: number; blank: boolean }

/**
 * Looks at a generated image and reports whether it is (almost) a single flat colour, which is what many providers
 * return instead of an error when output is filtered: an all-black or all-white picture. Transparent areas count as white.
 * If the pixels can't be read (cross-origin image), blank is false and the numbers are -1.
 */
export async function analyzeImage(src: string): Promise<ImageStats> {
  try {
    const img = await loadImg(src);
    const [, g] = whiteCanvas(32, 32);
    g.drawImage(img, 0, 0, 32, 32);
    const d = g.getImageData(0, 0, 32, 32).data;
    const lum: number[] = [];
    for (let i = 0; i < d.length; i += 4) lum.push(0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]);
    const mean = lum.reduce((a, b) => a + b, 0) / lum.length;
    const std = Math.sqrt(lum.reduce((a, b) => a + (b - mean) ** 2, 0) / lum.length);
    return {
      w: img.naturalWidth, h: img.naturalHeight, mean: +mean.toFixed(1), std: +std.toFixed(1),
      blank: (mean < 12 && std < 8) || (mean > 245 && std < 5),
    };
  } catch { return { w: 0, h: 0, mean: -1, std: -1, blank: false }; }
}
