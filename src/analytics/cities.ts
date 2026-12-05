// Cities' points on the analytics world map, by GA4's countryId and city (the city_points table, v19; written by
// scripts/world-cities.ts from GeoNames, CC BY 4.0, or scripts/import-city-points.ts). A city that isn't there
// (small towns, unusual spellings) is drawn at its country's point. The points map comes from Db.cityPoints().

export const cityKey = (countryId: string, city: string) =>
  `${countryId.toUpperCase()}|${city.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()}`;

export function cityPoint(points: Record<string, [number, number]>, countryId: string, city: string): [number, number] | null {
  if (!city || city === '(not set)') return null;
  return points[cityKey(countryId, city)] ?? null;
}

// A cities.json file: an object mapping "COUNTRY|city" to [x, y]. Keys are re-derived with cityKey so an entry
// that wouldn't be found the way the map looks it up (accents, case) is fixed on the way in. Throws on anything
// malformed. Used by the v19 seed in db.ts and by scripts/import-city-points.ts.
export function parseCityPoints(raw: unknown): Record<string, [number, number]> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('the file must be a JSON object');
  const out: Record<string, [number, number]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value) || value.length !== 2 || !value.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      throw new Error(`"${key}": the point must be [x, y] of finite numbers`);
    }
    const [countryId, ...cityParts] = key.split('|');
    const city = cityParts.join('|');
    if (!countryId || !city) throw new Error(`"${key}": the key must be COUNTRY|city`);
    out[cityKey(countryId, city)] = [value[0], value[1]];
  }
  return out;
}
