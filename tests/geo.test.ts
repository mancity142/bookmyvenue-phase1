import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cityCentre,
  formatDistanceKm,
  geocodeVenueAddress,
  haversineKm,
  isValidCoordinates,
  osmEmbedUrl,
  osmLink,
  parseCoordinateQuery,
} from "../src/lib/geo";

const BENGALURU = { latitude: 12.9716, longitude: 77.5946 };
const MUMBAI = { latitude: 19.076, longitude: 72.8777 };

describe("coordinates", () => {
  it("accepts real points and rejects everything else", async () => {
    assert.equal(isValidCoordinates(BENGALURU), true);
    assert.equal(isValidCoordinates({ latitude: 90, longitude: 180 }), true);
    assert.equal(isValidCoordinates({ latitude: 91, longitude: 0 }), false);
    assert.equal(isValidCoordinates({ latitude: 0, longitude: -181 }), false);
    assert.equal(isValidCoordinates({ latitude: Number.NaN, longitude: 0 }), false);
    assert.equal(isValidCoordinates(null), false);
  });

  it("parses the near query parameter", async () => {
    assert.deepEqual(parseCoordinateQuery("12.9716,77.5946"), BENGALURU);
    assert.equal(parseCoordinateQuery("12.9716"), null);
    assert.equal(parseCoordinateQuery("north,77"), null);
    assert.equal(parseCoordinateQuery(""), null);
  });

  it("knows city centres including the seeded cities", async () => {
    assert.deepEqual(cityCentre("Bengaluru"), BENGALURU);
    assert.deepEqual(cityCentre("  MUMBAI "), { latitude: 19.076, longitude: 72.8777 });
    assert.equal(cityCentre("Atlantis"), null);
  });
});

describe("distance", () => {
  it("measures the Bengaluru-Mumbai great-circle distance", async () => {
    const km = haversineKm(BENGALURU, MUMBAI);
    assert.ok(km > 840 && km < 860, `expected about 845 km, got ${km}`);
    assert.equal(haversineKm(BENGALURU, BENGALURU), 0);
  });

  it("formats metres and kilometres", async () => {
    assert.equal(formatDistanceKm(0.42), "400 m");
    assert.equal(formatDistanceKm(2.34), "2.3 km");
    assert.equal(formatDistanceKm(24.6), "25 km");
    assert.equal(formatDistanceKm(Number.NaN), "");
  });
});

describe("map links", () => {
  it("builds a keyless OpenStreetMap embed around the venue", async () => {
    const url = osmEmbedUrl(BENGALURU);
    assert.match(url, /^https:\/\/www\.openstreetmap\.org\/export\/embed\.html\?/);
    assert.match(url, /marker=12\.9716,77\.5946/);
    assert.match(osmLink(BENGALURU), /mlat=12\.9716&mlon=77\.5946/);
  });
});

describe("geocoding", () => {
  it("returns the first Nominatim hit", async () => {
    let requested = "";
    const point = await geocodeVenueAddress({
      address: "12th Main, Indiranagar, Bengaluru 560038",
      city: "Bengaluru",
      env: {},
      fetchImpl: (async (input: string | URL | Request) => {
        requested = String(input);
        return new Response(JSON.stringify([{ lat: "12.9719", lon: "77.6412" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    assert.deepEqual(point, { latitude: 12.9719, longitude: 77.6412 });
    assert.match(requested, /nominatim\.openstreetmap\.org\/search\?/);
    assert.match(decodeURIComponent(requested), /Indiranagar/);
  });

  it("falls back to null on an error, an empty result or an invalid point", async () => {
    const respond = (body: unknown, status = 200) =>
      (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

    assert.equal(
      await geocodeVenueAddress({ address: "a", city: "b", env: {}, fetchImpl: respond([]) }),
      null,
    );
    assert.equal(
      await geocodeVenueAddress({
        address: "a",
        city: "b",
        env: {},
        fetchImpl: respond([{ lat: "999", lon: "0" }]),
      }),
      null,
    );
    assert.equal(
      await geocodeVenueAddress({ address: "a", city: "b", env: {}, fetchImpl: respond({}, 500) }),
      null,
    );
    assert.equal(
      await geocodeVenueAddress({
        address: "a",
        city: "b",
        env: {},
        fetchImpl: (async () => {
          throw new Error("offline");
        }) as typeof fetch,
      }),
      null,
    );
  });

  it("can be switched off with GEOCODING_ENABLED=false", async () => {
    let called = false;
    const point = await geocodeVenueAddress({
      address: "a",
      city: "b",
      env: { GEOCODING_ENABLED: "false" },
      fetchImpl: (async () => {
        called = true;
        return new Response("[]");
      }) as typeof fetch,
    });
    assert.equal(point, null);
    assert.equal(called, false);
  });
});
