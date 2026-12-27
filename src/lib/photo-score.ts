/**
 * Cover photo quality score.
 *
 * The owner's chosen cover photo is scored in the browser (the form component
 * draws it on a small canvas and passes the grey pixels here) on resolution,
 * lighting, contrast, sharpness and composition. The score and the advice help
 * the owner pick the photo that best shows the space. Pure function, so the
 * maths is unit tested in Node without a canvas.
 */

export type PhotoScoreInput = {
  /** Original image size in pixels, used for the resolution score. */
  width: number;
  height: number;
  /** Grayscale pixels (0–255) of the downsampled image, row by row. */
  pixels: Float32Array;
  /** Size of the pixel grid; defaults to width × height. */
  sampleWidth?: number;
  sampleHeight?: number;
};

export type PhotoScore = {
  score: number;
  breakdown: {
    resolution: number;
    brightness: number;
    contrast: number;
    sharpness: number;
    composition: number;
  };
  advice: string[];
};

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function mean(values: ArrayLike<number>): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < values.length; index += 1) sum += values[index];
  return sum / values.length;
}

export function scorePhoto(input: PhotoScoreInput): PhotoScore {
  const sampleWidth = Math.max(1, input.sampleWidth ?? input.width);
  const sampleHeight = Math.max(1, input.sampleHeight ?? input.height);
  const pixels = input.pixels;
  const count = Math.min(pixels.length, sampleWidth * sampleHeight);
  const safe = (index: number) => (index >= 0 && index < count ? pixels[index] : pixels[clampIndex(index, count)]);

  function clampIndex(index: number, size: number): number {
    return Math.max(0, Math.min(Math.max(0, size - 1), index));
  }

  // Resolution: 1.5 megapixels or more fills the score.
  const megapixels = (input.width * input.height) / 1_000_000;
  const resolution = Math.round(clamp(megapixels / 1.5) * 100);

  // Lighting: aim for a mid-bright image, neither dark nor washed out.
  const avg = mean(pixels.subarray(0, count));
  const brightness01 = avg / 255;
  const brightness = Math.round(clamp(1 - Math.abs(brightness01 - 0.55) / 0.45) * 100);

  // Contrast: spread around the mean brightness.
  let variance = 0;
  for (let index = 0; index < count; index += 1) {
    const diff = pixels[index] - avg;
    variance += diff * diff;
  }
  const standardDeviation = count > 0 ? Math.sqrt(variance / count) / 255 : 0;
  const contrast = Math.round(clamp(standardDeviation / 0.22) * 100);

  // Sharpness: average absolute Laplacian (edges raise it, blur lowers it).
  let edge = 0;
  let edgeCount = 0;
  for (let y = 1; y < sampleHeight - 1; y += 1) {
    for (let x = 1; x < sampleWidth - 1; x += 1) {
      const index = y * sampleWidth + x;
      if (index >= count) continue;
      const centre = pixels[index];
      const laplacian =
        4 * centre - safe(index - 1) - safe(index + 1) - safe(index - sampleWidth) - safe(index + sampleWidth);
      edge += Math.abs(laplacian) / 255;
      edgeCount += 1;
    }
  }
  const averageEdge = edgeCount > 0 ? edge / edgeCount : 0;
  const sharpness = Math.round(clamp(averageEdge / 0.04) * 100);

  // Composition: separate the centre of the frame from the edges.
  let centreSum = 0;
  let centreCount = 0;
  let outerSum = 0;
  let outerCount = 0;
  for (let y = 1; y < sampleHeight - 1; y += 1) {
    for (let x = 1; x < sampleWidth - 1; x += 1) {
      const index = y * sampleWidth + x;
      if (index >= count) continue;
      const inCentre =
        x >= Math.floor(sampleWidth / 3) &&
        x < Math.ceil((sampleWidth * 2) / 3) &&
        y >= Math.floor(sampleHeight / 3) &&
        y < Math.ceil((sampleHeight * 2) / 3);
      if (inCentre) {
        centreSum += pixels[index];
        centreCount += 1;
      } else {
        outerSum += pixels[index];
        outerCount += 1;
      }
    }
  }
  const centreMean = centreCount > 0 ? centreSum / centreCount : avg;
  const outerMean = outerCount > 0 ? outerSum / outerCount : avg;
  const separation = Math.abs(centreMean - outerMean) / 255;
  const composition = Math.round(clamp(0.2 + separation / 0.15 * 0.8) * 100);

  const score = Math.round(
    resolution * 0.15 + brightness * 0.2 + contrast * 0.2 + sharpness * 0.35 + composition * 0.1,
  );

  const advice: string[] = [];
  if (resolution < 70) advice.push("Use a larger photo (at least 1200 × 800).");
  if (brightness < 50) {
    advice.push(brightness01 < 0.55 ? "The photo is dark. Add more light or brighten it." : "The photo is very bright. Reduce the exposure.");
  }
  if (contrast < 45) advice.push("Increase contrast so the space stands out.");
  if (sharpness < 45) advice.push("The photo looks soft. Check the focus or use a sharper shot.");
  if (composition < 40) advice.push("Move the main feature off-centre to make the cover stronger.");
  if (advice.length === 0) advice.push("Good cover photo. Sharp, well lit and clear.");

  return {
    score,
    breakdown: { resolution, brightness, contrast, sharpness, composition },
    advice,
  };
}
