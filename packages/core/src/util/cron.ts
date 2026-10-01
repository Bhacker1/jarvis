// Minimal 5-field cron matcher for Protocol triggers (spec §8): no deps.
//   ┌─ minute (0-59)
//   │ ┌─ hour (0-23)
//   │ │ ┌─ day of month (1-31)
//   │ │ │ ┌─ month (1-12 or jan-dec)
//   │ │ │ │ ┌─ day of week (0-7 or sun-sat; 0 and 7 are Sunday)
//   * * * * *
// Supports `*`, lists `1,2,3`, ranges `1-5`, steps `*/15` and `1-30/5`, names,
// and the @hourly/@daily/@weekly/@monthly/@yearly aliases. Vixie semantics:
// when BOTH day-of-month and day-of-week are restricted, a date matches if
// EITHER does. Times are evaluated in local time unless `utc` is set.

export interface CronSchedule {
  /** Original expression after alias expansion. */
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>; // 1-12
  daysOfWeek: Set<number>; // 0-6, Sunday = 0
  /** True when the field was `*` (needed for vixie dom/dow OR semantics). */
  domWildcard: boolean;
  dowWildcard: boolean;
}

export interface CronOptions {
  /** Evaluate against UTC wall-clock instead of the process-local timezone. */
  utc?: boolean;
}

export class CronParseError extends Error {
  constructor(message: string, public readonly expression: string) {
    super(`Invalid cron "${expression}": ${message}`);
    this.name = "CronParseError";
  }
}

const ALIASES: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const DOW_NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

interface FieldDef {
  name: string;
  min: number;
  max: number;
  names?: Record<string, number>;
}

const FIELDS: FieldDef[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES },
  { name: "day-of-week", min: 0, max: 7, names: DOW_NAMES },
];

function parseValue(token: string, def: FieldDef, expr: string): number {
  const t = token.trim().toLowerCase();
  if (def.names && t in def.names) return def.names[t]!;
  if (!/^\d+$/.test(t)) throw new CronParseError(`unexpected "${token}" in ${def.name}`, expr);
  const n = Number(t);
  if (n < def.min || n > def.max) throw new CronParseError(`${def.name} value ${n} out of range ${def.min}-${def.max}`, expr);
  return n;
}

function parseField(field: string, def: FieldDef, expr: string): { values: Set<number>; wildcard: boolean } {
  const values = new Set<number>();
  let wildcard = false;
  if (!field) throw new CronParseError(`empty ${def.name} field`, expr);
  for (const part of field.split(",")) {
    if (!part) throw new CronParseError(`empty list item in ${def.name}`, expr);
    const [rangePart, stepPart, ...rest] = part.split("/");
    if (rest.length) throw new CronParseError(`too many "/" in ${def.name}`, expr);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) throw new CronParseError(`bad step "${stepPart}" in ${def.name}`, expr);
      step = Number(stepPart);
    }
    let lo: number;
    let hi: number;
    if (rangePart === "*" || rangePart === "?") {
      lo = def.min;
      hi = def.max;
      if (stepPart === undefined) wildcard = true;
    } else if (rangePart!.includes("-")) {
      const [a, b, ...more] = rangePart!.split("-");
      if (more.length || !a || !b) throw new CronParseError(`bad range "${rangePart}" in ${def.name}`, expr);
      lo = parseValue(a, def, expr);
      hi = parseValue(b, def, expr);
      if (lo > hi) throw new CronParseError(`range "${rangePart}" is reversed in ${def.name}`, expr);
    } else {
      lo = parseValue(rangePart!, def, expr);
      // "N/step" means "from N to max every step" (vixie extension).
      hi = stepPart !== undefined ? def.max : lo;
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  if (def.name === "day-of-week" && values.has(7)) {
    values.delete(7);
    values.add(0);
  }
  return { values, wildcard };
}

/** Parse a 5-field cron expression (or alias). Throws CronParseError. */
export function parseCron(input: string): CronSchedule {
  if (typeof input !== "string") throw new CronParseError("not a string", String(input));
  const trimmed = input.trim();
  const expression = ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = expression.split(/\s+/);
  if (fields.length !== 5) throw new CronParseError(`expected 5 fields, got ${fields.length}`, input);
  const [min, hr, dom, mon, dow] = FIELDS.map((def, i) => parseField(fields[i]!, def, input));
  return {
    expression,
    minutes: min!.values,
    hours: hr!.values,
    daysOfMonth: dom!.values,
    months: mon!.values,
    daysOfWeek: dow!.values,
    domWildcard: dom!.wildcard,
    dowWildcard: dow!.wildcard,
  };
}

/** True if the expression parses. */
export function isValidCron(input: string): boolean {
  try {
    parseCron(input);
    return true;
  } catch {
    return false;
  }
}

interface Parts {
  minute: number;
  hour: number;
  dom: number;
  month: number;
  dow: number;
}

function partsOf(d: Date, utc: boolean): Parts {
  return utc
    ? { minute: d.getUTCMinutes(), hour: d.getUTCHours(), dom: d.getUTCDate(), month: d.getUTCMonth() + 1, dow: d.getUTCDay() }
    : { minute: d.getMinutes(), hour: d.getHours(), dom: d.getDate(), month: d.getMonth() + 1, dow: d.getDay() };
}

function dayMatches(s: CronSchedule, p: Parts): boolean {
  if (!s.months.has(p.month)) return false;
  const domOk = s.daysOfMonth.has(p.dom);
  const dowOk = s.daysOfWeek.has(p.dow);
  if (s.domWildcard && s.dowWildcard) return true;
  if (s.domWildcard) return dowOk;
  if (s.dowWildcard) return domOk;
  return domOk || dowOk;
}

/** Does the schedule fire at this date (seconds ignored)? */
export function matches(schedule: CronSchedule | string, date: Date, opts: CronOptions = {}): boolean {
  const s = typeof schedule === "string" ? parseCron(schedule) : schedule;
  const p = partsOf(date, !!opts.utc);
  return s.minutes.has(p.minute) && s.hours.has(p.hour) && dayMatches(s, p);
}

const MAX_LOOKAHEAD_DAYS = 366;

/**
 * Next fire time strictly after `after`, searched up to 366 days ahead.
 * Returns null if nothing matches in that window (e.g. "0 0 30 2 *").
 * Iterates day → hour → minute, so it is cheap even for sparse schedules.
 */
export function next(schedule: CronSchedule | string, after: Date = new Date(), opts: CronOptions = {}): Date | null {
  const s = typeof schedule === "string" ? parseCron(schedule) : schedule;
  const utc = !!opts.utc;
  const sortedMinutes = [...s.minutes].sort((a, b) => a - b);
  const sortedHours = [...s.hours].sort((a, b) => a - b);

  // Start from the next whole minute.
  const start = new Date(after.getTime());
  start.setSeconds(0, 0);
  start.setTime(start.getTime() + 60_000);

  const limit = after.getTime() + MAX_LOOKAHEAD_DAYS * 86_400_000;

  // Walk day by day. Build candidate dates with the Date constructor so DST
  // transitions are handled by the runtime, not by millisecond arithmetic.
  let dayCursor = utc
    ? new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()))
    : new Date(start.getFullYear(), start.getMonth(), start.getDate());
  let first = true;

  while (dayCursor.getTime() <= limit) {
    const dayParts = partsOf(dayCursor, utc);
    if (dayMatches(s, dayParts)) {
      const startHour = first ? partsOf(start, utc).hour : 0;
      const startMinute = first ? partsOf(start, utc).minute : 0;
      for (const h of sortedHours) {
        if (h < startHour) continue;
        for (const m of sortedMinutes) {
          if (h === startHour && m < startMinute) continue;
          const candidate = utc
            ? new Date(Date.UTC(dayCursor.getUTCFullYear(), dayCursor.getUTCMonth(), dayCursor.getUTCDate(), h, m))
            : new Date(dayCursor.getFullYear(), dayCursor.getMonth(), dayCursor.getDate(), h, m);
          // A DST gap can shift the wall-clock; verify the candidate really matches.
          if (candidate.getTime() > after.getTime() && matches(s, candidate, opts)) return candidate;
        }
      }
    }
    first = false;
    dayCursor = utc
      ? new Date(Date.UTC(dayCursor.getUTCFullYear(), dayCursor.getUTCMonth(), dayCursor.getUTCDate() + 1))
      : new Date(dayCursor.getFullYear(), dayCursor.getMonth(), dayCursor.getDate() + 1);
  }
  return null;
}

/** Human description, e.g. "every day at 09:00" for the common shapes; falls back to the expression. */
export function describeCron(schedule: CronSchedule | string): string {
  const s = typeof schedule === "string" ? parseCron(schedule) : schedule;
  const pad = (n: number) => String(n).padStart(2, "0");
  const allMonths = s.months.size === 12;
  if (s.minutes.size === 1 && s.hours.size === 1 && allMonths) {
    const time = `${pad([...s.hours][0]!)}:${pad([...s.minutes][0]!)}`;
    if (s.domWildcard && s.dowWildcard) return `every day at ${time}`;
    if (s.domWildcard) {
      const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const days = [...s.daysOfWeek].sort((a, b) => a - b).map((d) => names[d]);
      if (days.length === 5 && !s.daysOfWeek.has(0) && !s.daysOfWeek.has(6)) return `weekdays at ${time}`;
      return `${days.join(", ")} at ${time}`;
    }
    if (s.dowWildcard && s.daysOfMonth.size === 1) return `day ${[...s.daysOfMonth][0]} of every month at ${time}`;
  }
  if (s.hours.size === 24 && s.domWildcard && s.dowWildcard && allMonths) {
    if (s.minutes.size === 60) return "every minute";
    if (s.minutes.size === 1) return `hourly at :${pad([...s.minutes][0]!)}`;
    const mins = [...s.minutes].sort((a, b) => a - b);
    const step = mins.length > 1 ? mins[1]! - mins[0]! : 0;
    if (step > 0 && mins.every((m, i) => m === mins[0]! + i * step) && mins[0] === 0) return `every ${step} minutes`;
  }
  return `cron ${s.expression}`;
}
