/**
 * Length conversion for Slab and Raw Block dimensions.
 *
 * The database stores millimetres. The user may type a length in mm, cm, inch or ft, and wants
 * to see it again in the unit they typed. The conversion factors come from the item type config
 * (`dimensionUnits` in GET /api/v1/item-type-config), so there is one table, not one per screen.
 *
 *   const { toMm, fromMm, format } = makeDimensionConverter(config.dimensionUnits);
 *   toMm(8, 'ft')            // 2438.4
 *   fromMm(2438.4, 'ft')     // 8
 *   format(2438.4, 'ft')     // "8 ft"
 *
 * The browser keeps a copy of this file at src/utils/dimensionUnits.js. Keep the two in sync.
 */

const isBlank = (value) => value === null || value === undefined || value === '';

const roundTo = (number, decimals) => {
  const factor = 10 ** decimals;
  return Math.round((number + Number.EPSILON) * factor) / factor;
};

export function makeDimensionConverter(units) {
  // Own properties only, so "constructor" or "__proto__" is never mistaken for a unit.
  const factorOf = (unit) => (units && Object.hasOwn(units, unit) ? Number(units[unit].toMm) : null);

  /** Value typed in `unit` -> millimetres (3 decimals, enough for 0.001 mm). Null if invalid. */
  const toMm = (value, unit) => {
    const factor = factorOf(unit);
    if (isBlank(value) || typeof value === 'boolean' || factor === null || !(factor > 0)) return null;
    const number = Number(value);
    return Number.isFinite(number) ? roundTo(number * factor, 3) : null;
  };

  /** Millimetres -> value in `unit` (4 decimals, so 2438.4 mm shows as 8 ft, not 8.000000001). */
  const fromMm = (mm, unit) => {
    const factor = factorOf(unit);
    if (isBlank(mm) || typeof mm === 'boolean' || factor === null || !(factor > 0)) return null;
    const number = Number(mm);
    return Number.isFinite(number) ? roundTo(number / factor, 4) : null;
  };

  /** "8 ft" / "96 inch" / "2438.4 mm". Empty string when the value is missing. */
  const format = (mm, unit) => {
    const value = fromMm(mm, unit);
    return value === null ? '' : `${value} ${units[unit].label || unit}`;
  };

  return { toMm, fromMm, format };
}
