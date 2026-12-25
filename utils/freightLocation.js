/**
 * Freight from a pasted Google Maps location. Pure helpers; the route wires them to the branch.
 *
 * No road-distance service or API key exists in this codebase, so the distance is the straight
 * line (haversine) from the branch to the point times a road factor, and the method is reported
 * as 'straight_line_estimate'.
 */

const EARTH_RADIUS_KM = 6371.0088;

const validPoint = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng)
  && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);

const point = (lat, lng) => {
  const la = Number(lat);
  const ln = Number(lng);
  return validPoint(la, ln) ? { lat: la, lng: ln } : null;
};

const NUM = '(-?\\d{1,3}(?:\\.\\d+)?)';
const SEP = '\\s*(?:,|%2C)\\s*';
const PATTERNS = [
  new RegExp(`!3d${NUM}!4d${NUM}`),                       // place data in long Google URLs (exact pin)
  new RegExp(`@${NUM}${SEP}${NUM}`),                       // map centre: /@12.97,77.59,15z
  new RegExp(`[?&](?:q|query|ll|sll|center|destination|daddr|saddr)=(?:loc:)?\\+?${NUM}${SEP}${NUM}`, 'i'),
];
const PLAIN = new RegExp(`^\\s*${NUM}\\s*[,;\\s]\\s*${NUM}\\s*$`);

/** Latitude/longitude from a Google Maps URL or a plain "LAT, LNG" string. Null when none is found. */
export function parseLocation(input) {
  const text = String(input ?? '').trim();
  if (!text) return null;
  const plain = text.match(PLAIN);
  if (plain) return point(plain[1], plain[2]);
  let decoded = text;
  try { decoded = decodeURIComponent(text); } catch { /* keep the raw text */ }
  for (const source of [text, decoded]) {
    for (const pattern of PATTERNS) {
      const match = source.match(pattern);
      if (match) {
        const found = point(match[1], match[2]);
        if (found) return found;
      }
    }
  }
  return null;
}

const SHORT_HOSTS = new Set(['maps.app.goo.gl', 'goo.gl', 'g.co']);
const GOOGLE_HOST = /^(?:[a-z0-9-]+\.)*google\.[a-z.]{2,6}$/i;

export function isMapsLink(input) {
  try {
    const url = new URL(String(input).trim());
    return url.protocol === 'https:' && (SHORT_HOSTS.has(url.hostname) || GOOGLE_HOST.test(url.hostname));
  } catch { return false; }
}

/**
 * Follow redirects of a maps.app.goo.gl style link (only to Google hosts, https, at most 5 hops) and
 * read the coordinates from whichever URL contains them. Returns null when it cannot be resolved.
 */
export async function resolveShortLink(input, { fetchImpl = globalThis.fetch, timeoutMs = 5000, maxHops = 5 } = {}) {
  if (!fetchImpl || !isMapsLink(input)) return null;
  let current = String(input).trim();
  for (let hop = 0; hop < maxHops; hop += 1) {
    let response;
    try {
      response = await fetchImpl(current, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BDMTilesQuotation/1.0)' },
      });
    } catch { return null; }
    const location = response.headers?.get?.('location');
    if (!location) return parseLocation(current);
    let next;
    try { next = new URL(location, current).toString(); } catch { return null; }
    const found = parseLocation(next);   // also reads maps URLs wrapped in a consent redirect
    if (found) return found;
    if (!isMapsLink(next)) return null;
    current = next;
  }
  return null;
}

export function haversineKm(a, b) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

const positive = (value, fallback) => {
  const number = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(number) && number >= 0 ? number : fallback;
};

export const FREIGHT_SETTING_KEY = 'quotation.freightSlabs';

export const DEFAULT_FREIGHT_SLABS = [
  { key: 'ace', label: 'Tata Ace', capacityKg: 1100, ratePerKm: 28, minCharge: 600 },
  { key: 'tata407', label: 'Tata 407', capacityKg: 2500, ratePerKm: 40, minCharge: 1500 },
  { key: 'eicher14', label: '14 ft Eicher', capacityKg: 3500, ratePerKm: 50, minCharge: 2500 },
  { key: 'truck', label: 'Large truck', capacityKg: 9000, ratePerKm: 65, minCharge: 4000 },
];

export const defaultRoadFactor = (env = process.env) => Math.max(1, positive(env.FREIGHT_ROAD_FACTOR, 1.25));

/** Default slabs and road factor (the road factor comes from FREIGHT_ROAD_FACTOR). */
export function freightConfig(env = process.env) {
  return { slabs: DEFAULT_FREIGHT_SLABS.map((slab) => ({ ...slab })), roadFactor: defaultRoadFactor(env) };
}

/**
 * Validates an edited config. Returns { ok: true, value } or { ok: false, message }.
 * Needs at least one slab, positive numbers, and strictly increasing capacities.
 */
export function validateFreightConfig(input) {
  const slabsIn = input?.slabs;
  if (!Array.isArray(slabsIn) || slabsIn.length < 1) return { ok: false, message: 'Add at least one vehicle slab.' };
  if (slabsIn.length > 20) return { ok: false, message: 'At most 20 vehicle slabs are allowed.' };
  const slabs = [];
  const usedKeys = new Set();
  for (let i = 0; i < slabsIn.length; i += 1) {
    const raw = slabsIn[i] || {};
    const label = String(raw.label ?? '').trim().slice(0, 60);
    const capacityKg = Number(raw.capacityKg);
    const ratePerKm = Number(raw.ratePerKm);
    const minCharge = Number(raw.minCharge);
    if (!label) return { ok: false, message: `Slab ${i + 1}: enter a vehicle name.` };
    if (![capacityKg, ratePerKm, minCharge].every((n) => Number.isFinite(n) && n > 0)) {
      return { ok: false, message: `Slab ${i + 1}: capacity, rate per km and minimum must be positive numbers.` };
    }
    if (i > 0 && capacityKg <= slabs[i - 1].capacityKg) {
      return { ok: false, message: `Slab ${i + 1}: capacity must be higher than the previous slab.` };
    }
    let key = String(raw.key ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30)
      || label.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 30) || `slab${i + 1}`;
    while (usedKeys.has(key)) key = `${key}_${i + 1}`;
    usedKeys.add(key);
    slabs.push({ key, label, capacityKg, ratePerKm, minCharge });
  }
  const roadFactor = Number(input.roadFactor);
  if (!Number.isFinite(roadFactor) || roadFactor < 1 || roadFactor > 5) {
    return { ok: false, message: 'Road factor must be between 1 and 5.' };
  }
  return { ok: true, value: { slabs, roadFactor } };
}

/** Smallest vehicle whose capacity covers the weight; trips of the largest when none does. */
export function pickVehicle(weightKg, slabs) {
  const sorted = [...slabs].sort((a, b) => a.capacityKg - b.capacityKg);
  const weight = Number.isFinite(Number(weightKg)) && Number(weightKg) > 0 ? Number(weightKg) : 0;
  const fit = sorted.find((slab) => slab.capacityKg >= weight);
  if (fit) return { vehicle: fit, trips: 1 };
  const largest = sorted[sorted.length - 1];
  return { vehicle: largest, trips: Math.ceil(weight / largest.capacityKg) };
}

/** Freight = trips x max(minimum charge, km x rate per km) for the chosen vehicle, rounded to the rupee. */
export function freightForLoad(distanceKm, weightKg, slabs) {
  const { vehicle, trips } = pickVehicle(weightKg, slabs);
  const perTrip = Math.max(vehicle.minCharge, Number(distanceKm) * vehicle.ratePerKm);
  return { vehicle, trips, freight: Math.round(trips * perTrip) };
}

/** Distance and freight from the branch to the delivery point for a load weight. */
export function estimateFreightFromLocation(origin, destination, weightKg = 0, config = freightConfig()) {
  const straightKm = haversineKm(origin, destination);
  const distanceKm = straightKm * config.roadFactor;
  const { vehicle, trips, freight } = freightForLoad(distanceKm, weightKg, config.slabs);
  return {
    distanceKm: Math.round(distanceKm * 10) / 10,
    weightKg: Math.round((Number(weightKg) || 0) * 10) / 10,
    vehicle: { key: vehicle.key, label: vehicle.label, capacityKg: vehicle.capacityKg, ratePerKm: vehicle.ratePerKm, minCharge: vehicle.minCharge },
    trips,
    freight,
    method: 'straight_line_estimate',
  };
}
