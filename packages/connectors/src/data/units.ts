// Unit conversions: length, mass, temperature, time, data, volume, area, speed.
// Pure tables; linear units convert through a base unit, temperature uses offsets.
export type UnitCategory = "length" | "mass" | "temperature" | "time" | "data" | "volume" | "area" | "speed";

interface UnitDef {
  category: UnitCategory;
  /** Factor to the category base unit (m, kg, s, byte, l, m², m/s). Unused for temperature. */
  factor: number;
  names: string[];
  display: string;
}

const U = (category: UnitCategory, factor: number, display: string, ...names: string[]): UnitDef => ({ category, factor, display, names: [display, ...names] });

export const UNITS: UnitDef[] = [
  // length (base m)
  U("length", 1, "m", "meter", "meters", "metre", "metres"),
  U("length", 1e3, "km", "kilometer", "kilometers", "kilometre", "kilometres"),
  U("length", 1e-2, "cm", "centimeter", "centimeters", "centimetre", "centimetres"),
  U("length", 1e-3, "mm", "millimeter", "millimeters", "millimetre", "millimetres"),
  U("length", 1e-6, "µm", "um", "micrometer", "micron", "microns"),
  U("length", 1e-9, "nm", "nanometer", "nanometers"),
  U("length", 1609.344, "mi", "mile", "miles"),
  U("length", 0.9144, "yd", "yard", "yards"),
  U("length", 0.3048, "ft", "foot", "feet", "'"),
  U("length", 0.0254, "in", "inch", "inches", '"'),
  U("length", 1852, "nmi", "nautical mile", "nautical miles"),
  U("length", 149597870700, "au", "astronomical unit"),
  U("length", 9460730472580800, "ly", "light year", "light years", "lightyear"),
  // mass (base kg)
  U("mass", 1, "kg", "kilogram", "kilograms", "kilo", "kilos"),
  U("mass", 1e-3, "g", "gram", "grams"),
  U("mass", 1e-6, "mg", "milligram", "milligrams"),
  U("mass", 1e-9, "µg", "ug", "microgram", "micrograms", "mcg"),
  U("mass", 1e3, "t", "tonne", "tonnes", "metric ton", "metric tons"),
  U("mass", 0.45359237, "lb", "lbs", "pound", "pounds"),
  U("mass", 0.028349523125, "oz", "ounce", "ounces"),
  U("mass", 6.35029318, "st", "stone", "stones"),
  U("mass", 907.18474, "ton", "tons", "short ton", "short tons", "us ton"),
  // time (base s)
  U("time", 1, "s", "sec", "secs", "second", "seconds"),
  U("time", 1e-3, "ms", "millisecond", "milliseconds"),
  U("time", 1e-6, "µs", "us", "microsecond", "microseconds"),
  U("time", 1e-9, "ns", "nanosecond", "nanoseconds"),
  U("time", 60, "min", "mins", "minute", "minutes"),
  U("time", 3600, "h", "hr", "hrs", "hour", "hours"),
  U("time", 86400, "d", "day", "days"),
  U("time", 604800, "wk", "week", "weeks"),
  U("time", 2629746, "mo", "month", "months"), // mean Gregorian month
  U("time", 31556952, "yr", "y", "year", "years"), // mean Gregorian year
  // data (base byte)
  U("data", 1, "B", "byte", "bytes"),
  U("data", 1 / 8, "bit", "bits", "b"),
  U("data", 1e3, "kB", "KB", "kilobyte", "kilobytes"),
  U("data", 1e6, "MB", "megabyte", "megabytes"),
  U("data", 1e9, "GB", "gigabyte", "gigabytes"),
  U("data", 1e12, "TB", "terabyte", "terabytes"),
  U("data", 1e15, "PB", "petabyte", "petabytes"),
  U("data", 1024, "KiB", "kibibyte", "kibibytes"),
  U("data", 1024 ** 2, "MiB", "mebibyte", "mebibytes"),
  U("data", 1024 ** 3, "GiB", "gibibyte", "gibibytes"),
  U("data", 1024 ** 4, "TiB", "tebibyte", "tebibytes"),
  U("data", 1e3 / 8, "kbit", "kb", "kilobit", "kilobits"),
  U("data", 1e6 / 8, "Mbit", "Mb", "megabit", "megabits"),
  U("data", 1e9 / 8, "Gbit", "Gb", "gigabit", "gigabits"),
  // volume (base litre)
  U("volume", 1, "l", "L", "liter", "liters", "litre", "litres"),
  U("volume", 1e-3, "ml", "mL", "milliliter", "milliliters", "millilitre", "millilitres", "cc"),
  U("volume", 1e3, "m3", "m³", "cubic meter", "cubic meters", "cubic metre"),
  U("volume", 3.785411784, "gal", "gallon", "gallons", "us gallon", "us gallons"),
  U("volume", 4.54609, "imp gal", "imperial gallon", "imperial gallons", "uk gallon"),
  U("volume", 0.946352946, "qt", "quart", "quarts"),
  U("volume", 0.473176473, "pt", "pint", "pints"),
  U("volume", 0.2365882365, "cup", "cups"),
  U("volume", 0.0295735295625, "fl oz", "floz", "fluid ounce", "fluid ounces"),
  U("volume", 0.01478676478125, "tbsp", "tablespoon", "tablespoons"),
  U("volume", 0.00492892159375, "tsp", "teaspoon", "teaspoons"),
  U("volume", 0.028316846592 * 1000, "ft3", "cubic foot", "cubic feet"),
  // area (base m²)
  U("area", 1, "m2", "m²", "square meter", "square meters", "sqm"),
  U("area", 1e6, "km2", "km²", "square kilometer", "square kilometers"),
  U("area", 1e4, "ha", "hectare", "hectares"),
  U("area", 4046.8564224, "acre", "acres", "ac"),
  U("area", 0.09290304, "ft2", "ft²", "sq ft", "sqft", "square foot", "square feet"),
  U("area", 2589988.110336, "mi2", "mi²", "square mile", "square miles"),
  // speed (base m/s)
  U("speed", 1, "m/s", "mps", "meters per second"),
  U("speed", 1 / 3.6, "km/h", "kph", "kmh", "kilometers per hour"),
  U("speed", 0.44704, "mph", "miles per hour"),
  U("speed", 0.514444, "kn", "knot", "knots", "kt"),
  U("speed", 0.3048, "ft/s", "fps", "feet per second"),
  // temperature (handled specially; factor unused)
  U("temperature", 1, "°C", "c", "celsius", "centigrade", "degc"),
  U("temperature", 1, "°F", "f", "fahrenheit", "degf"),
  U("temperature", 1, "K", "k", "kelvin", "kelvins"),
];

const INDEX = new Map<string, UnitDef>();
for (const u of UNITS) for (const n of u.names) INDEX.set(n.toLowerCase().replace(/\s+/g, " "), u);

/** Resolve a unit name/symbol (case-insensitive; handles "°c", "deg f", "sq ft", plural s). */
export function findUnit(name: string): UnitDef | null {
  const raw = name.trim().replace(/\s+/g, " ");
  if (!raw) return null;
  const candidates = [raw, raw.toLowerCase(), raw.toLowerCase().replace(/^deg(?:rees?)?\s*/, "°").replace(/^°\s*/, "°"), raw.toLowerCase().replace(/^degrees?\s*/, ""), raw.toLowerCase().replace(/s$/, "")];
  for (const c of candidates) {
    // Exact (case-sensitive) first so "Mb" (megabit) ≠ "MB" (megabyte) and "B" ≠ "b".
    const exact = UNITS.find((u) => u.names.includes(c));
    if (exact) return exact;
    const lower = INDEX.get(c.toLowerCase());
    if (lower) return lower;
  }
  return null;
}

export class UnitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnitError";
  }
}

function toKelvin(v: number, u: UnitDef): number {
  switch (u.display) {
    case "°C":
      return v + 273.15;
    case "°F":
      return ((v - 32) * 5) / 9 + 273.15;
    default:
      return v;
  }
}
function fromKelvin(k: number, u: UnitDef): number {
  switch (u.display) {
    case "°C":
      return k - 273.15;
    case "°F":
      return ((k - 273.15) * 9) / 5 + 32;
    default:
      return k;
  }
}

export interface Conversion {
  value: number;
  from: string;
  to: string;
  result: number;
  category: UnitCategory;
}

/** Convert `value` from one unit to another. Throws UnitError for unknown or incompatible units. */
export function convertUnits(value: number, from: string, to: string): Conversion {
  if (!Number.isFinite(value)) throw new UnitError("Value must be a finite number");
  const a = findUnit(from);
  const b = findUnit(to);
  if (!a) throw new UnitError(`Unknown unit "${from}". Known categories: ${CATEGORY_LIST}.`);
  if (!b) throw new UnitError(`Unknown unit "${to}". Known categories: ${CATEGORY_LIST}.`);
  if (a.category !== b.category) throw new UnitError(`Cannot convert ${a.category} (${a.display}) to ${b.category} (${b.display}).`);
  let result: number;
  if (a.category === "temperature") result = fromKelvin(toKelvin(value, a), b);
  else result = (value * a.factor) / b.factor;
  return { value, from: a.display, to: b.display, result, category: a.category };
}

export const CATEGORIES: UnitCategory[] = ["length", "mass", "temperature", "time", "data", "volume", "area", "speed"];
const CATEGORY_LIST = CATEGORIES.join(", ");

/** Units available per category, for the model's description / error hints. */
export function listUnits(category?: UnitCategory): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const u of UNITS) {
    if (category && u.category !== category) continue;
    (out[u.category] ??= []).push(u.display);
  }
  return out;
}

/** Parse "12 ft" / "3.5kg" / "-40 °F" into {value, unit}. */
export function parseQuantity(s: string): { value: number; unit: string } | null {
  const m = /^\s*(-?\d[\d,]*(?:\.\d+)?(?:e[+-]?\d+)?)\s*(.+?)\s*$/i.exec(s);
  if (!m) return null;
  const value = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(value)) return null;
  return { value, unit: m[2]! };
}
