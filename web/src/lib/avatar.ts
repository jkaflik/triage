/** Profile photo pipeline: center-crop to a 256×256 square and compress to WebP/JPEG under 256 KiB. */

export const AVATAR_SIZE = 256;
export const MAX_AVATAR_BYTES = 256 * 1024;
export const AVATAR_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export type AvatarErrorCode = "unsupported_type" | "too_large" | "decode_failed" | "canvas_unavailable";

export class AvatarError extends Error {
  constructor(readonly code: AvatarErrorCode) {
    super(code);
    this.name = "AvatarError";
  }
}

const DATA_URL_PATTERN = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export function dataUrlByteLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return 0;
  const base64 = dataUrl.slice(comma + 1).replace(/\s+/g, "");
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/** Only raster data URLs from the expected encoders are ever placed in an `<img src>`. */
export function isSafeAvatarUrl(url: string | null | undefined): url is string {
  if (!url || url.length > Math.ceil((MAX_AVATAR_BYTES * 4) / 3) + 64) return false;
  return DATA_URL_PATTERN.test(url) && dataUrlByteLength(url) <= MAX_AVATAR_BYTES;
}

export function isAvatarMimeType(type: string): boolean {
  return (AVATAR_MIME_TYPES as readonly string[]).includes(type);
}

export interface CropRect {
  sx: number;
  sy: number;
  side: number;
}

/** Center square crop in source pixels. */
export function centerCropRect(width: number, height: number): CropRect {
  const side = Math.max(0, Math.min(width, height));
  return {
    sx: Math.max(0, (width - side) / 2),
    sy: Math.max(0, (height - side) / 2),
    side,
  };
}

export interface AvatarCanvas {
  width: number;
  height: number;
  getContext(contextId: "2d"): AvatarContext2D | null;
  toDataURL(type?: string, quality?: number): string;
}

export interface AvatarContext2D {
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: ImageSmoothingQuality;
  clearRect(x: number, y: number, w: number, h: number): void;
  drawImage(source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number): void;
}

/** Draws the center crop into a square canvas context at `targetSize`. */
export function drawCroppedAvatar(
  context: AvatarContext2D,
  source: CanvasImageSource,
  width: number,
  height: number,
  targetSize = AVATAR_SIZE,
): void {
  const { sx, sy, side } = centerCropRect(width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.clearRect(0, 0, targetSize, targetSize);
  context.drawImage(source, sx, sy, side, side, 0, 0, targetSize, targetSize);
}

const QUALITIES = [0.86, 0.74, 0.62, 0.5, 0.4];
const ENCODERS = ["image/webp", "image/jpeg"] as const;

/** Encodes the canvas at decreasing quality until the data URL fits the size budget. */
export function fitAvatarDataUrl(canvas: Pick<AvatarCanvas, "toDataURL">): string {
  let smallest = Number.POSITIVE_INFINITY;
  for (const mime of ENCODERS) {
    const prefix = `data:${mime};base64,`;
    for (const quality of QUALITIES) {
      const dataUrl = canvas.toDataURL(mime, quality);
      // Browsers without a WebP encoder silently return PNG; fall through to JPEG.
      if (!dataUrl.startsWith(prefix)) continue;
      const bytes = dataUrlByteLength(dataUrl);
      smallest = Math.min(smallest, bytes);
      if (bytes <= MAX_AVATAR_BYTES && isSafeAvatarUrl(dataUrl)) return dataUrl;
    }
  }
  throw new AvatarError(smallest === Number.POSITIVE_INFINITY ? "decode_failed" : "too_large");
}

function loadHtmlImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new AvatarError("decode_failed"));
    image.src = url;
  });
}

/** Reads an uploaded image file and returns a safe 256×256 WebP/JPEG data URL. */
export async function processAvatarFile(file: File): Promise<string> {
  if (!isAvatarMimeType(file.type)) throw new AvatarError("unsupported_type");

  let source: CanvasImageSource;
  let width: number;
  let height: number;
  let release: (() => void) | undefined;

  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      source = bitmap;
      width = bitmap.width;
      height = bitmap.height;
      release = () => bitmap.close();
    } catch {
      throw new AvatarError("decode_failed");
    }
  } else {
    const objectUrl = URL.createObjectURL(file);
    try {
      const image = await loadHtmlImage(objectUrl);
      source = image;
      width = image.naturalWidth;
      height = image.naturalHeight;
      release = () => URL.revokeObjectURL(objectUrl);
    } catch (error) {
      URL.revokeObjectURL(objectUrl);
      throw error instanceof AvatarError ? error : new AvatarError("decode_failed");
    }
  }

  try {
    if (width <= 0 || height <= 0) throw new AvatarError("decode_failed");
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_SIZE;
    canvas.height = AVATAR_SIZE;
    const context = canvas.getContext("2d");
    if (!context) throw new AvatarError("canvas_unavailable");
    drawCroppedAvatar(context, source, width, height);
    return fitAvatarDataUrl(canvas);
  } finally {
    release?.();
  }
}

export interface ProfileUpdateInput {
  display_name?: string;
  avatar_data_url?: string;
  clear_avatar?: boolean;
}

/** Builds the `PUT /api/profile` body from the settings form. */
export function buildProfileUpdate(input: {
  displayName: string;
  pickedAvatar: string | null;
  clearAvatar: boolean;
}): ProfileUpdateInput {
  const payload: ProfileUpdateInput = { display_name: input.displayName.trim() };
  if (input.pickedAvatar) payload.avatar_data_url = input.pickedAvatar;
  else if (input.clearAvatar) payload.clear_avatar = true;
  return payload;
}
