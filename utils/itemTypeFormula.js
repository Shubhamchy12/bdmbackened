/**
 * Safe formula engine for itemTypeConfig conversions.
 *
 * Conversions are stored in the config as JSON expression trees, never as strings that get
 * eval()'d, so the same definition can be sent to the browser and evaluated on both sides:
 *
 *   { op: 'mul', args: ['boxes', 'sqftPerBox'] }
 *
 * An argument is either a number, a variable name (looked up in `values`) or another node.
 *
 * Missing or non-numeric inputs make a node evaluate to `null`, never NaN or a thrown error.
 * `coalesce` is the one op that tolerates null arguments: it returns the first non-null one.
 *
 * The browser keeps a copy of this file at src/utils/itemTypeFormula.js. Keep the two in sync.
 */

const isBlank = (value) => value === null || value === undefined || value === '';

const toNumber = (value) => {
  if (isBlank(value) || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/** "600x200x100", "600 X 200 x 100" or "600*200*100" -> [600, 200, 100]. */
const parseDimensions = (value) => {
  if (isBlank(value)) return null;
  const parts = String(value).toLowerCase().split(/[x*×]/).map((part) => Number(part.trim()));
  return parts.length >= 2 && parts.every((part) => Number.isFinite(part) && part > 0) ? parts : null;
};

const roundTo = (number, decimals = 0) => {
  const factor = 10 ** decimals;
  return Math.round((number + Number.EPSILON) * factor) / factor;
};

const addMonths = (dateValue, months) => {
  if (isBlank(dateValue)) return null;
  const date = new Date(dateValue);
  const count = toNumber(months);
  if (Number.isNaN(date.getTime()) || count === null) return null;
  const day = date.getUTCDate();
  const result = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + count, 1));
  // Clamp 31 Jan + 1 month to 28/29 Feb instead of rolling into March.
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result.toISOString().slice(0, 10);
};

// Numeric ops receive an array of numbers (already coerced, none null).
const NUMERIC_OPS = {
  add: (args) => args.reduce((sum, value) => sum + value, 0),
  sub: ([first, ...rest]) => rest.reduce((total, value) => total - value, first),
  mul: (args) => args.reduce((product, value) => product * value, 1),
  div: ([a, b]) => (b === 0 ? null : a / b),
  ceil: ([a]) => Math.ceil(a - 1e-9),
  floor: ([a]) => Math.floor(a + 1e-9),
  round: ([a, decimals]) => roundTo(a, decimals ?? 0),
  min: (args) => Math.min(...args),
  max: (args) => Math.max(...args),
  // pctUp(100, 10) = 110: add a percentage on top of a base value.
  pctUp: ([base, pct]) => base * (1 + pct / 100),
};

export const FORMULA_OPS = Object.freeze([
  ...Object.keys(NUMERIC_OPS), 'coalesce', 'dimsVolume', 'addMonths',
]);

export function evaluateFormula(node, values = {}) {
  if (typeof node === 'number') return Number.isFinite(node) ? node : null;
  // Own properties only, so a variable named "constructor" or "__proto__" finds nothing.
  if (typeof node === 'string') {
    return Object.hasOwn(values, node) && !isBlank(values[node]) ? values[node] : null;
  }
  if (!node || typeof node !== 'object' || !node.op) return null;
  const rawArgs = Array.isArray(node.args) ? node.args : [];

  if (node.op === 'coalesce') {
    for (const arg of rawArgs) {
      const value = evaluateFormula(arg, values);
      if (value !== null && value !== undefined) return value;
    }
    return null;
  }
  if (node.op === 'dimsVolume') {
    const dims = parseDimensions(evaluateFormula(rawArgs[0], values));
    return dims ? dims.reduce((product, value) => product * value, 1) : null;
  }
  if (node.op === 'addMonths') {
    return addMonths(evaluateFormula(rawArgs[0], values), evaluateFormula(rawArgs[1], values));
  }

  const operation = Object.hasOwn(NUMERIC_OPS, node.op) ? NUMERIC_OPS[node.op] : null;
  if (!operation) return null;
  const args = rawArgs.map((arg) => toNumber(evaluateFormula(arg, values)));
  if (!args.length || args.some((value) => value === null)) return null;
  const result = operation(args);
  return result === null || !Number.isFinite(result) ? null : result;
}

/**
 * Run one conversion `{ id, expr, output, precision? }` against `values`.
 * Returns the number (or ISO date string), or null when an input is missing.
 */
export function runConversion(conversion, values = {}) {
  const result = evaluateFormula(conversion.expr, values);
  if (typeof result === 'number' && conversion.precision !== undefined) {
    return roundTo(result, conversion.precision);
  }
  return result;
}

/**
 * Run conversions in order. Each result is added to the working values, so a later
 * conversion can use an earlier output (cbm -> weight).
 *
 * A conversion with a `when` key only runs when `options.changed` equals that key. This is how
 * two-way conversions (sq.ft -> boxes and boxes -> sq.ft) avoid overwriting each other: the
 * caller says which input the user just edited.
 *
 * Returns only the computed outputs. A null output means "inputs incomplete" and is skipped.
 */
export function applyConversions(conversions = [], values = {}, options = {}) {
  const working = { ...values };
  const computed = {};
  for (const conversion of conversions) {
    if (conversion.when && conversion.when !== options.changed) continue;
    const result = runConversion(conversion, working);
    if (result === null || result === undefined) continue;
    computed[conversion.output] = result;
    working[conversion.output] = result;
  }
  return computed;
}
