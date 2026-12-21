import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  extensionFor,
  objectKey,
  readStorageConfig,
  uploadVenuePhoto,
  type PhotoFile,
} from "../src/lib/storage";

type Recorded = {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

let server: http.Server;
let origin = "";
let requests: Recorded[] = [];
let respondWith = 200;
let listening = false;

before(async () => {
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      response.statusCode = respondWith;
      response.end("ok");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  origin = `http://127.0.0.1:${address.port}`;
  listening = true;
});

after(() => {
  if (listening) server.close();
});

beforeEach(() => {
  requests = [];
  respondWith = 200;
});

function storageEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    S3_BUCKET: "test-bucket",
    S3_REGION: "ap-south-1",
    S3_ACCESS_KEY_ID: "TESTKEY",
    S3_SECRET_ACCESS_KEY: "TESTSECRET",
    S3_ENDPOINT: origin,
    ...overrides,
  };
}

function photo(type = "image/jpeg", bytes = Buffer.from("fake-jpeg-bytes")): PhotoFile {
  return {
    type,
    size: bytes.length,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  };
}

describe("storage configuration", () => {
  it("stays disabled until a bucket and keys are present", async () => {
    assert.equal(readStorageConfig({}), null);
    assert.equal(readStorageConfig({ S3_BUCKET: "b", S3_ACCESS_KEY_ID: "k" }), null);
  });

  it("derives the public base URL for AWS and for custom endpoints", async () => {
    const aws = readStorageConfig({
      S3_BUCKET: "photos",
      S3_REGION: "eu-west-1",
      S3_ACCESS_KEY_ID: "k",
      S3_SECRET_ACCESS_KEY: "s",
    });
    assert.equal(aws?.publicBaseUrl, "https://photos.s3.eu-west-1.amazonaws.com");
    assert.equal(aws?.endpoint, null);

    const custom = readStorageConfig(
      storageEnv({ S3_ENDPOINT: "https://minio.local//", S3_PUBLIC_BASE_URL: "https://cdn.test/" }),
    );
    assert.equal(custom?.endpoint, "https://minio.local");
    assert.equal(custom?.publicBaseUrl, "https://cdn.test");
  });

  it("uses ap-south-1 as the default region", async () => {
    const config = readStorageConfig(storageEnv({ S3_REGION: undefined }));
    assert.equal(config?.region, "ap-south-1");
  });
});

describe("upload validation", () => {
  it("only accepts JPEG, PNG and WebP", async () => {
    assert.equal(extensionFor("image/jpeg"), "jpg");
    assert.equal(extensionFor("image/png"), "png");
    assert.equal(extensionFor("image/webp"), "webp");
    assert.equal(extensionFor("image/gif"), null);
    assert.equal(extensionFor("application/pdf"), null);
  });

  it("builds a dated, unique object key", async () => {
    const key = objectKey("webp", new Date("2026-12-07T10:00:00Z"));
    assert.match(key, /^venues\/2026\/12\/[0-9a-f-]{36}\.webp$/);
    assert.notEqual(key, objectKey("webp", new Date("2026-12-07T10:00:00Z")));
  });

  it("treats a missing or empty file as no photo", async () => {
    assert.equal(await uploadVenuePhoto(null, { env: storageEnv() }), null);
    const empty = { type: "image/jpeg", size: 0, arrayBuffer: async () => new ArrayBuffer(0) };
    assert.equal(await uploadVenuePhoto(empty, { env: storageEnv() }), null);
    assert.equal(requests.length, 0);
  });

  it("asks for a real image type", async () => {
    const result = await uploadVenuePhoto(photo("image/gif"), { env: storageEnv() });
    assert.equal(result?.ok, false);
    if (result && !result.ok) assert.equal(result.message, "Choose a JPEG, PNG or WebP photo.");
    assert.equal(requests.length, 0);
  });

  it("caps photos at 4 MB", async () => {
    const big = { type: "image/jpeg", size: 4 * 1024 * 1024 + 1, arrayBuffer: async () => new ArrayBuffer(0) };
    const result = await uploadVenuePhoto(big, { env: storageEnv() });
    assert.equal(result?.ok, false);
    if (result && !result.ok) assert.equal(result.message, "Photos must be 4 MB or smaller.");
    assert.equal(requests.length, 0);
  });

  it("explains that uploads need configuration instead of dropping the photo", async () => {
    const result = await uploadVenuePhoto(photo(), { env: {} });
    assert.equal(result?.ok, false);
    if (result && !result.ok) assert.match(result.message, /S3_BUCKET/);
  });
});

describe("uploading to a bucket", () => {
  it("signs and PUTs the photo, then returns its public URL", async () => {
    const bytes = Buffer.from("pretend-jpeg");
    const result = await uploadVenuePhoto(photo("image/jpeg", bytes), {
      env: storageEnv(),
      now: new Date("2026-12-07T10:00:00Z"),
    });

    assert.equal(result?.ok, true);
    if (!result || !result.ok) return;

    assert.match(
      result.url,
      new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/test-bucket/venues/2026/12/[0-9a-f-]{36}\\.jpg$`),
    );
    assert.equal(requests.length, 1);

    const request = requests[0];
    assert.equal(request.method, "PUT");
    assert.match(String(request.url), /^\/test-bucket\/venues\/2026\/12\/[0-9a-f-]{36}\.jpg$/);
    assert.match(String(request.headers.authorization), /^AWS4-HMAC-SHA256 Credential=TESTKEY\//);
    assert.match(String(request.headers.authorization), /SignedHeaders=[a-z0-9;-]*host/);
    assert.equal(request.headers["content-type"], "image/jpeg");
    assert.equal(request.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.deepEqual(request.body, bytes);
  });

  it("uses the custom public base URL when one is configured", async () => {
    const result = await uploadVenuePhoto(photo(), {
      env: storageEnv({ S3_PUBLIC_BASE_URL: "https://cdn.example.com/venues" }),
    });
    assert.equal(result?.ok, true);
    if (result && result.ok) assert.match(result.url, /^https:\/\/cdn\.example\.com\/venues\/venues\/\d{4}\//);
  });

  it("surfaces a rejected upload", async () => {
    respondWith = 403;
    const result = await uploadVenuePhoto(photo(), { env: storageEnv() });
    assert.equal(result?.ok, false);
    if (result && !result.ok) assert.match(result.message, /\(403\)/);
  });

  it("surfaces an unreachable bucket", async () => {
    const result = await uploadVenuePhoto(photo(), {
      env: storageEnv({ S3_ENDPOINT: "http://127.0.0.1:1" }),
    });
    assert.equal(result?.ok, false);
    if (result && !result.ok) assert.match(result.message, /Could not reach photo storage/);
  });
});
