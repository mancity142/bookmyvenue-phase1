import { randomUUID } from "node:crypto";
import { AwsClient } from "aws4fetch";

/**
 * Venue cover photos go to any S3-compatible bucket (AWS S3, Cloudflare R2,
 * Backblaze B2, MinIO, …). Configuration is entirely environment driven so the
 * app still runs with the bundled gallery photos when no bucket is set up:
 *
 *   S3_BUCKET             required to enable uploads
 *   S3_ACCESS_KEY_ID      required to enable uploads
 *   S3_SECRET_ACCESS_KEY  required to enable uploads
 *   S3_REGION             optional, defaults to ap-south-1
 *   S3_ENDPOINT           optional, for non-AWS providers (path-style URLs)
 *   S3_PUBLIC_BASE_URL    optional, defaults to the bucket's public URL
 */
export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const MAX_PHOTO_BYTES = 4 * 1024 * 1024;

export type StorageEnv = Record<string, string | undefined>;

export type StorageConfig = {
  endpoint: string | null;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl: string;
};

export type UploadResult = { ok: true; url: string } | { ok: false; message: string };

export type PhotoFile = {
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
};

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

export function readStorageConfig(env: StorageEnv = process.env): StorageConfig | null {
  const bucket = env.S3_BUCKET?.trim();
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  if (!bucket || !accessKeyId || !secretAccessKey) return null;

  const region = env.S3_REGION?.trim() || "ap-south-1";
  const endpoint = env.S3_ENDPOINT?.trim() ? trimTrailingSlashes(env.S3_ENDPOINT.trim()) : null;
  const publicBaseUrl = env.S3_PUBLIC_BASE_URL?.trim()
    ? trimTrailingSlashes(env.S3_PUBLIC_BASE_URL.trim())
    : endpoint
      ? `${endpoint}/${bucket}`
      : `https://${bucket}.s3.${region}.amazonaws.com`;

  return { endpoint, region, bucket, accessKeyId, secretAccessKey, publicBaseUrl };
}

export function extensionFor(type: string): string | null {
  if (type === "image/jpeg") return "jpg";
  if (type === "image/png") return "png";
  if (type === "image/webp") return "webp";
  return null;
}

export function objectKey(extension: string, now: Date = new Date()): string {
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `venues/${now.getUTCFullYear()}/${month}/${randomUUID()}.${extension}`;
}

export function objectUrl(config: StorageConfig, key: string): string {
  const path = key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${config.publicBaseUrl}/${path}`;
}

function uploadUrl(config: StorageConfig, key: string): string {
  return config.endpoint
    ? `${config.endpoint}/${config.bucket}/${key}`
    : `https://${config.bucket}.s3.${config.region}.amazonaws.com/${key}`;
}

function validatePhoto(file: PhotoFile): { ok: true; extension: string } | { ok: false; message: string } {
  const extension = extensionFor(file.type);
  if (!extension) return { ok: false, message: "Choose a JPEG, PNG or WebP photo." };
  if (file.size > MAX_PHOTO_BYTES) {
    return { ok: false, message: "Photos must be 4 MB or smaller." };
  }
  return { ok: true, extension };
}

/**
 * Uploads one cover photo and returns its public URL. `null` means "no photo was
 * sent", which lets the caller fall back to the bundled gallery image.
 */
export async function uploadVenuePhoto(
  file: PhotoFile | null,
  options: { env?: StorageEnv; now?: Date } = {},
): Promise<UploadResult | null> {
  if (!file || file.size === 0) return null;

  const config = readStorageConfig(options.env ?? process.env);
  if (!config) {
    return {
      ok: false,
      message:
        "Photo storage is not configured on this server. Submit the listing without a photo, or set S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.",
    };
  }

  const checked = validatePhoto(file);
  if (!checked.ok) return checked;

  const key = objectKey(checked.extension, options.now);
  const url = uploadUrl(config, key);

  try {
    const client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region,
      service: "s3",
    });

    const response = await client.fetch(url, {
      method: "PUT",
      headers: {
        "content-type": file.type,
        "cache-control": "public, max-age=31536000, immutable",
      },
      body: Buffer.from(await file.arrayBuffer()),
    });

    if (!response.ok) {
      return {
        ok: false,
        message: `Storage rejected the upload (${response.status}). Try again, or submit without a photo.`,
      };
    }
  } catch {
    return {
      ok: false,
      message: "Could not reach photo storage. Try again, or submit without a photo.",
    };
  }

  return { ok: true, url: objectUrl(config, key) };
}
