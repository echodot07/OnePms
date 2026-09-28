/**
 * Photos and screenshots sent from the browser as base64. The file's first
 * bytes must match the type it claims (JPEG, PNG or WebP), so nothing else
 * can be stored and later served as an image.
 */
import { z } from "zod";
import { HttpError } from "../auth.js";

export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** Optional screenshot in a request body. */
export const ScreenshotBody = z.object({ contentType: z.enum(IMAGE_TYPES), dataBase64: z.string().min(10).max(8_000_000) });

export function sniffImage(data: Buffer): ImageType | null {
  const sig = data.subarray(0, 12);
  if (sig[0] === 0xff && sig[1] === 0xd8) return "image/jpeg";
  if (sig.subarray(1, 4).toString() === "PNG") return "image/png";
  if (sig.subarray(0, 4).toString() === "RIFF" && sig.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

/** Decodes and checks a screenshot; throws a plain-English 400 when it isn't a real photo or is too big. */
export function readImage(b: { contentType: ImageType; dataBase64: string }, maxBytes = 5 * 1024 * 1024) {
  const data = Buffer.from(b.dataBase64, "base64");
  if (data.length > maxBytes) throw new HttpError(400, `Screenshots can be up to ${Math.round(maxBytes / 1024 / 1024)} MB. Make it smaller and try again.`);
  if (sniffImage(data) !== b.contentType) throw new HttpError(400, "That file isn't a JPEG, PNG or WebP picture.");
  return { data, contentType: b.contentType };
}

/** Headers for sending a stored image back: never guessed, never run, private. */
export const imageHeaders = (contentType: string) => ({
  "content-type": contentType,
  "x-content-type-options": "nosniff",
  "cache-control": "private, max-age=300",
  "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
});
