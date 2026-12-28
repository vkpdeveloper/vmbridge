/** A smaller PNG than this loads in about the same time either way. */
const minBytes = 20 * 1024;
/** Decoding takes 4 bytes per pixel, however small the file. This is about three 4K screens, or 96 MB. */
const maxPixels = 24_000_000;
/** How many smaller copies stay in memory. Most are under 150 KB. */
const keptCopies = 64;

/**
 * Smaller copies of the PNGs threads show, as lossless WebP: the same pixels in about a third of the bytes, which is
 * most of the wait on a slow link. A copy is made once, off the main thread, and the most recently used ones stay in
 * memory.
 */
export class SmallerImages {
  private readonly copies = new Map<string, Promise<Blob | undefined>>();

  /**
   * The smaller copy of the image with this ID, made from `image` if there is none yet. Undefined for an image that is
   * better sent as it is. An ID must always name the same bytes.
   */
  of(id: string, image: () => Blob | undefined) {
    const copy = this.copies.get(id) ?? shrink(image()).catch(() => undefined);
    // Set again as the newest, so the oldest is the one used longest ago.
    this.copies.delete(id);
    this.copies.set(id, copy);
    if (this.copies.size > keptCopies) this.copies.delete(this.copies.keys().next().value!);
    return copy;
  }
}

async function shrink(image: Blob | undefined) {
  // A Cloudflare Worker has no image encoder.
  if (typeof Bun === "undefined" || image?.type !== "image/png" || image.size < minBytes) return undefined;
  const png = Buffer.from(await image.arrayBuffer());
  // WebP has 8 bits per color, and Bun reads only the first frame of an animated PNG. Byte 24 is the bit depth.
  if (png[24]! > 8 || png.includes("acTL")) return undefined;
  const webp = await new Bun.Image(png, { maxPixels }).webp({ lossless: true }).blob();
  return webp.size < image.size ? webp : undefined;
}

/**
 * Whether a request is an app drawing an image, which can be sent any format the app reads. A download, a copy or a
 * page asks differently and gets the file as it is, so a saved `.png` is a PNG. Browsers, T3's desktop app and its iOS
 * app name image types first when they draw one. T3's Android app draws with Glide, which names no type and signs as
 * Android itself, unlike the app's downloads.
 */
export function drawsImage(headers: Headers) {
  const accept = headers.get("accept") ?? "";
  if (accept.startsWith("image/")) return /image\/(?:webp|\*)/.test(accept);
  return (accept === "" || accept === "*/*") && (headers.get("user-agent") ?? "").startsWith("Dalvik/");
}
