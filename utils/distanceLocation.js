/**
 * Distance from the business's own location (the "store") to a customer's location.
 * Separate from freight: it only answers "how many km away is this customer".
 *
 * - The customer location can be a Google Maps link (long, maps.app.goo.gl short link,
 *   or a share.google business link) or plain "LAT, LNG".
 * - Road distance comes from the public OSRM router (OpenStreetMap roads, no API key).
 *   If that service does not answer, the straight-line distance x 1.3 is returned and
 *   marked as an estimate.
 */
import { haversineKm, isMapsLink, parseLocation, resolveShortLink } from './freightLocation.js';

export const BASE_LOCATION_KEY = 'crm.baseLocation';
const ROAD_FACTOR = 1.3;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

const isShareGoogle = (raw) => {
  try { return new URL(String(raw).trim()).hostname === 'share.google'; } catch { return false; }
};

// share.google/<id> -> google.com/search?...kgmid=/g/xxx -> google.com/maps?kgmid=... (pin in the page).
async function resolveShareGoogle(raw, { fetchImpl = globalThis.fetch, timeoutMs = 6000 } = {}) {
  let current = String(raw).trim();
  let kgmid = '';
  let query = '';
  for (let hop = 0; hop < 5 && !kgmid; hop += 1) {
    let res;
    try {
      res = await fetchImpl(current, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': UA } });
    } catch { return null; }
    const location = res.headers?.get?.('location');
    if (!location) break;
    const next = new URL(location, current);
    const direct = parseLocation(next.toString());
    if (direct) return direct;
    kgmid = next.searchParams.get('kgmid') || '';
    query = next.searchParams.get('q') || query;
    if (!/^(?:[a-z0-9-]+\.)*(google\.[a-z.]{2,6}|share\.google)$/i.test(next.hostname)) return null;
    current = next.toString();
  }
  if (!/^\/g\/[A-Za-z0-9_]+$|^\/m\/[A-Za-z0-9_]+$/.test(kgmid)) return null;
  // Google map search for the place's knowledge-graph id: each result carries
  // [null,null,lat,lng] before its own kgmid, so take the point that belongs to it.
  try {
    const url = `https://www.google.com/search?tbm=map&hl=en&gl=in&q=${encodeURIComponent(query || kgmid)}&kgmid=${encodeURIComponent(kgmid)}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': UA, 'Accept-Language': 'en' } });
    const body = (await res.text()).slice(0, 400000);
    const at = body.indexOf(`"${kgmid}"`);
    if (at > 0) {
      const re = /\[null,null,(-?\d{1,2}\.\d{4,}),(-?\d{1,3}\.\d{4,})\]/g;
      let point = null;
      for (let m = re.exec(body); m && m.index < at; m = re.exec(body)) point = m;
      const found = point && parseLocation(`${point[1]}, ${point[2]}`);
      if (found) return found;
    }
  } catch { /* try the maps page below */ }
  try {
    const res = await fetchImpl(`https://www.google.com/maps?kgmid=${encodeURIComponent(kgmid)}`, {
      signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': UA, 'Accept-Language': 'en' },
    });
    // Only an exact place pin (!3d..!4d..) counts. The page's map centre / static-map
    // "center=" is a generic viewport (often the server's own area), not the place.
    const pinInUrl = res.url.match(/!3d(-?\d{1,2}\.\d{4,})!4d(-?\d{1,3}\.\d{4,})/);
    if (pinInUrl) return parseLocation(`${pinInUrl[1]}, ${pinInUrl[2]}`);
    const body = (await res.text()).slice(0, 400000);
    const pin = body.match(/!3d(-?\d{1,2}\.\d{4,})!4d(-?\d{1,3}\.\d{4,})/);
    return pin ? parseLocation(`${pin[1]}, ${pin[2]}`) : null;
  } catch { return null; }
}

/** Latitude / longitude from anything a user may paste. Null when it cannot be read. */
export async function resolveAnyLocation(raw, options = {}) {
  const text = String(raw ?? '').trim().slice(0, 1000);
  if (!text) return null;
  const direct = parseLocation(text);
  if (direct) return direct;
  if (isShareGoogle(text)) return resolveShareGoogle(text, options);
  if (isMapsLink(text)) return resolveShortLink(text, options);
  return null;
}

/** Road distance in km between two points, with the method used. */
export async function roadDistance(origin, destination, { fetchImpl = globalThis.fetch, timeoutMs = 6000 } = {}) {
  const straight = haversineKm(origin, destination);
  try {
    const coords = `${origin.lng},${origin.lat};${destination.lng},${destination.lat}`;
    const res = await fetchImpl(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=false&alternatives=false`, {
      signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'BDMTILES-ERP/1.0' },
    });
    if (res.ok) {
      const body = await res.json();
      const route = body?.code === 'Ok' ? body.routes?.[0] : null;
      if (route && Number.isFinite(route.distance)) {
        return {
          km: Math.round((route.distance / 1000) * 10) / 10,
          minutes: Math.round(Number(route.duration || 0) / 60),
          straightKm: Math.round(straight * 10) / 10,
          method: 'road',
        };
      }
    }
  } catch { /* fall back to the estimate below */ }
  return { km: Math.round(straight * ROAD_FACTOR * 10) / 10, minutes: null, straightKm: Math.round(straight * 10) / 10, method: 'straight_line_estimate' };
}
