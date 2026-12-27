/**
 * Review aspect extraction.
 *
 * Each review is split into clauses and scored with a small positive/negative
 * lexicon. A clause that mentions an aspect (catering, acoustics, staff,
 * cleanliness, parking, value, ambience, access) votes for that aspect. The
 * result is a 1–5 score per aspect with the number of mentions, so guests can
 * scan "Catering 4.8 · Staff 4.5" instead of reading every comment.
 * Deterministic, no model.
 */

export type AspectId =
  | "catering"
  | "acoustics"
  | "staff"
  | "cleanliness"
  | "parking"
  | "value"
  | "ambience"
  | "accessibility";

export const ASPECTS: { id: AspectId; label: string; keywords: string[] }[] = [
  {
    id: "catering",
    label: "Catering",
    keywords: ["catering", "food", "buffet", "coffee", "barista", "snacks", "dinner", "lunch", "breakfast", "menu", "taste", "caterers"],
  },
  {
    id: "acoustics",
    label: "Acoustics",
    keywords: ["sound", "acoustics", "audio", "speakers", "music", "noise", "quiet", "echo"],
  },
  {
    id: "staff",
    label: "Staff",
    keywords: ["staff", "team", "manager", "service", "host", "crew", "helpful", "polite", "response", "responsive"],
  },
  {
    id: "cleanliness",
    label: "Cleanliness",
    keywords: ["clean", "cleanliness", "spotless", "tidy", "hygiene", "washroom", "toilet", "dirty"],
  },
  {
    id: "parking",
    label: "Parking",
    keywords: ["parking", "valet", "car"],
  },
  {
    id: "value",
    label: "Value",
    keywords: ["price", "value", "cost", "budget", "affordable", "expensive", "worth", "pricing"],
  },
  {
    id: "ambience",
    label: "Ambience",
    keywords: ["ambience", "atmosphere", "vibe", "decor", "lighting", "lights", "view", "skyline", "cosy", "cozy", "warm", "beautiful"],
  },
  {
    id: "accessibility",
    label: "Access",
    keywords: ["wheelchair", "accessible", "lift", "elevator", "stairs", "access", "ramp", "floor"],
  },
];

const POSITIVE = new Set([
  "great", "good", "lovely", "amazing", "excellent", "helpful", "clean", "spotless", "spacious",
  "easy", "smooth", "warm", "quiet", "perfect", "fresh", "polite", "responsive", "comfortable",
  "affordable", "worth", "beautiful", "well", "best", "fuss", "handled", "carried", "kept",
  "friendly", "fast", "tasty", "delicious", "nice", "superb", "wonderful", "plenty", "easy",
  "generous", "attentive", "tidy", "convenient", "calm", "peaceful",
]);

const NEGATIVE = new Set([
  "bad", "poor", "dirty", "rude", "slow", "noisy", "cramped", "expensive", "overpriced",
  "broken", "difficult", "hard", "late", "cold", "disappointing", "dingy", "limited", "worst",
  "unhelpful", "loud", "smelly", "unclean", "messy", "tight", "small", "weak", "missing",
  "delayed", "bland", "tasteless", "overcrowded", "inconvenient", "lacking", "average",
]);

const NEGATIONS = new Set(["not", "no", "never", "without", "hardly", "barely", "cannot", "cant", "don't", "didn't", "wasn't", "isn't", "aren't"]);

export type AspectScore = {
  aspect: AspectId;
  label: string;
  score: number;
  mentions: number;
};

export type ReviewLike = { rating?: number; comment: string };

type ClauseSentiment = { positive: number; negative: number };

function wordSet(text: string): string[] {
  return text.toLowerCase().match(/[a-z']+/g) ?? [];
}

function clauseSentiment(clause: string): ClauseSentiment {
  const words = wordSet(clause);
  let positive = 0;
  let negative = 0;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const negated = index > 0 && NEGATIONS.has(words[index - 1]);
    if (POSITIVE.has(word)) {
      if (negated) negative += 1;
      else positive += 1;
    } else if (NEGATIVE.has(word)) {
      if (negated) positive += 1;
      else negative += 1;
    }
  }
  return { positive, negative };
}

function containsKeyword(clause: string, keyword: string): boolean {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z])${escaped}(?:$|[^a-z])`).test(clause);
}

/** Extracts aspect scores from a list of reviews, strongest evidence first. */
export function reviewAspects(reviews: ReviewLike[]): AspectScore[] {
  const totals = new Map<AspectId, { positive: number; negative: number; mentions: number }>();

  for (const review of reviews) {
    const comment = (review.comment ?? "").trim();
    if (!comment) continue;
    const clauses = comment
      .split(/[.,;!?]+|\bbut\b/i)
      .map((clause) => clause.trim().toLowerCase())
      .filter(Boolean);

    for (const aspect of ASPECTS) {
      const bucket = totals.get(aspect.id) ?? { positive: 0, negative: 0, mentions: 0 };
      let touched = false;
      for (const clause of clauses) {
        if (!aspect.keywords.some((keyword) => containsKeyword(clause, keyword))) continue;
        touched = true;
        const sentiment = clauseSentiment(clause);
        bucket.positive += sentiment.positive;
        bucket.negative += sentiment.negative;
      }
      if (touched) {
        bucket.mentions += 1;
        totals.set(aspect.id, bucket);
      }
    }
  }

  return ASPECTS.filter((aspect) => totals.has(aspect.id))
    .map((aspect) => {
      const bucket = totals.get(aspect.id)!;
      const votes = bucket.positive + bucket.negative;
      const raw = votes === 0 ? 3 : 3 + (2 * (bucket.positive - bucket.negative)) / votes;
      const score = Math.round(Math.max(1, Math.min(5, raw)) * 10) / 10;
      return { aspect: aspect.id, label: aspect.label, score, mentions: bucket.mentions };
    })
    .sort((a, b) => b.mentions - a.mentions || a.label.localeCompare(b.label));
}
