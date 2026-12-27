"use client";

import { useState } from "react";
import { scorePhoto, type PhotoScore } from "@/lib/photo-score";

/**
 * Cover-photo input with a live quality score.
 *
 * When the owner picks a file, the browser draws it on a small canvas, turns
 * it into grey pixels and calls the pure `scorePhoto` function (resolution,
 * lighting, contrast, sharpness, composition). The file still uploads through
 * the same form field, so nothing about storage changes.
 */
export default function PhotoQualityMeter({
  name = "photo",
  label = "Cover photo (JPG / PNG / WebP, up to 4 MB)",
  hint = "No photo? We will use a gallery image that matches your space type.",
}: {
  name?: string;
  label?: string;
  hint?: string;
}) {
  const [result, setResult] = useState<PhotoScore | null>(null);
  const [fileError, setFileError] = useState("");

  async function handleFile(file: File | null) {
    setFileError("");
    setResult(null);
    if (!file) return;
    try {
      if (typeof createImageBitmap !== "function") return;
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
      const sampleWidth = Math.max(1, Math.round(bitmap.width * scale));
      const sampleHeight = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = sampleWidth;
      canvas.height = sampleHeight;
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(bitmap, 0, 0, sampleWidth, sampleHeight);
      const image = context.getImageData(0, 0, sampleWidth, sampleHeight).data;
      const pixels = new Float32Array(sampleWidth * sampleHeight);
      for (let index = 0; index < pixels.length; index += 1) {
        const offset = index * 4;
        pixels[index] = image[offset] * 0.299 + image[offset + 1] * 0.587 + image[offset + 2] * 0.114;
      }
      setResult(
        scorePhoto({
          width: bitmap.width,
          height: bitmap.height,
          pixels,
          sampleWidth,
          sampleHeight,
        }),
      );
      if (typeof bitmap.close === "function") bitmap.close();
    } catch {
      setFileError("Could not read this photo. Try another JPG, PNG or WebP file.");
    }
  }

  return (
    <div className="field">
      <label className="field" style={{ margin: 0 }}>
        <span>{label}</span>
        <input
          name={name}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={(event) => {
            void handleFile(event.currentTarget.files?.[0] ?? null);
          }}
        />
      </label>
      <small className="muted">{hint}</small>
      {fileError && (
        <small className="small" style={{ color: "#8a2b1c" }}>
          {fileError}
        </small>
      )}
      {result && (
        <div className="panel" style={{ padding: "0.85rem 0.95rem", marginTop: "0.5rem" }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <strong>Cover photo score</strong>
            <span
              className={`badge ${
                result.score >= 70
                  ? "badge--confirmed"
                  : result.score >= 45
                    ? "badge--pending"
                    : "badge--cancelled"
              }`}
            >
              {result.score}/100
            </span>
          </div>
          <p className="small muted" style={{ margin: "0.4rem 0 0" }}>
            {result.advice.join(" ")}
          </p>
          <p className="small muted" style={{ margin: "0.35rem 0 0" }}>
            Resolution {result.breakdown.resolution} · Lighting {result.breakdown.brightness} · Contrast{" "}
            {result.breakdown.contrast} · Sharpness {result.breakdown.sharpness} · Composition{" "}
            {result.breakdown.composition}
          </p>
        </div>
      )}
    </div>
  );
}
