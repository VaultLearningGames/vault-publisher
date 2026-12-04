// Cities' points on the analytics world map, by GA4's countryId and city (the city_points table, v19; written by
// scripts/world-cities.ts from GeoNames, CC BY 4.0, or scripts/import-city-points.ts). A city that isn't there
// (small towns, unusual spellings) is drawn at its country's point. The points map comes from Db.cityPoints().

export const cityKey = (countryId: string, city: string) =>
  `${countryId.toUpperCase()}|${city.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()}`;

export function cityPoint(points: Record<string, [number, number]>, countryId: string, city: string): [number, number] | null {
  if (!city || city === '(not set)') return null;
  return points[cityKey(countryId, city)] ?? null;
}
