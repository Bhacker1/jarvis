// weather connector — Open-Meteo (no key): geocoding + current conditions + 3-day forecast.
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorFrom, errorResult, fetchJson, textResult } from "../_util/web-fetch";

const GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
export const USER_LOCATION_KEY = "user.location";
export const WEATHER_UNITS_KEY = "weather.units";

export interface GeoPlace {
  name: string;
  latitude: number;
  longitude: number;
  country?: string;
  admin1?: string;
  timezone?: string;
}

/** WMO weather interpretation codes → text. */
export const WMO: Record<number, string> = {
  0: "clear sky",
  1: "mainly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "fog",
  48: "depositing rime fog",
  51: "light drizzle",
  53: "moderate drizzle",
  55: "dense drizzle",
  56: "light freezing drizzle",
  57: "dense freezing drizzle",
  61: "slight rain",
  63: "moderate rain",
  65: "heavy rain",
  66: "light freezing rain",
  67: "heavy freezing rain",
  71: "slight snow",
  73: "moderate snow",
  75: "heavy snow",
  77: "snow grains",
  80: "slight rain showers",
  81: "moderate rain showers",
  82: "violent rain showers",
  85: "slight snow showers",
  86: "heavy snow showers",
  95: "thunderstorm",
  96: "thunderstorm with slight hail",
  99: "thunderstorm with heavy hail",
};

export const wmoText = (code: unknown): string => (typeof code === "number" && WMO[code]) || `weather code ${String(code)}`;

interface GeoResponse {
  results?: { name: string; latitude: number; longitude: number; country?: string; admin1?: string; timezone?: string }[];
}

export async function geocode(query: string, signal?: AbortSignal): Promise<GeoPlace | null> {
  const q = query.trim();
  if (!q) return null;
  // "lat,lon" shortcut
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(q);
  if (m) return { name: `${m[1]},${m[2]}`, latitude: Number(m[1]), longitude: Number(m[2]) };
  const params = new URLSearchParams({ name: q.split(",")[0]!.trim(), count: "5", language: "en", format: "json" });
  const data = await fetchJson<GeoResponse>(`${GEOCODE_URL}?${params}`, { signal });
  const results = data.results ?? [];
  if (!results.length) return null;
  // If the user typed "City, Region/Country", prefer a hit matching the qualifier.
  const qualifier = q.split(",").slice(1).join(",").trim().toLowerCase();
  const pick =
    (qualifier && results.find((r) => [r.admin1, r.country].some((x) => x && qualifier.includes(x.toLowerCase())))) ||
    results[0]!;
  return { name: pick.name, latitude: pick.latitude, longitude: pick.longitude, country: pick.country, admin1: pick.admin1, timezone: pick.timezone };
}

export type Units = "metric" | "imperial";

interface ForecastResponse {
  timezone?: string;
  current?: Record<string, number | string>;
  current_units?: Record<string, string>;
  daily?: Record<string, (number | string | null)[]>;
  daily_units?: Record<string, string>;
}

export async function forecast(place: GeoPlace, units: Units, days: number, signal?: AbortSignal): Promise<ForecastResponse> {
  const params = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: "temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,is_day",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunrise,sunset,wind_speed_10m_max",
    forecast_days: String(days),
    timezone: "auto",
  });
  if (units === "imperial") {
    params.set("temperature_unit", "fahrenheit");
    params.set("wind_speed_unit", "mph");
    params.set("precipitation_unit", "inch");
  }
  return fetchJson<ForecastResponse>(`${FORECAST_URL}?${params}`, { signal });
}

/** Render the Open-Meteo payload for the model. Pure. */
export function formatWeather(place: GeoPlace, data: ForecastResponse): string {
  const where = [place.name, place.admin1, place.country].filter(Boolean).join(", ");
  const cu = data.current_units ?? {};
  const c = data.current ?? {};
  const u = (k: string) => (cu[k] ?? "").replace("mp/h", "mph");
  const lines: string[] = [`Weather for ${where}${data.timezone ? ` (${data.timezone})` : ""}`];
  if (Object.keys(c).length) {
    lines.push(
      `Now: ${c.temperature_2m}${u("temperature_2m")} (feels ${c.apparent_temperature}${u("apparent_temperature")}), ${wmoText(c.weather_code)}, humidity ${c.relative_humidity_2m}${u("relative_humidity_2m")}, wind ${c.wind_speed_10m} ${u("wind_speed_10m")}${c.wind_gusts_10m != null ? ` (gusts ${c.wind_gusts_10m})` : ""}${Number(c.precipitation) > 0 ? `, precipitation ${c.precipitation} ${u("precipitation")}` : ""}.`,
    );
  }
  const d = data.daily;
  if (d?.time?.length) {
    const du: Record<string, string> = Object.fromEntries(Object.entries(data.daily_units ?? {}).map(([k, v]) => [k, v.replace("mp/h", "mph")]));
    lines.push("Forecast:");
    for (let i = 0; i < d.time.length; i++) {
      const day = String(d.time[i]);
      const label = i === 0 ? "Today" : i === 1 ? "Tomorrow" : new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { weekday: "long" });
      const pop = d.precipitation_probability_max?.[i];
      const psum = d.precipitation_sum?.[i];
      const sunrise = String(d.sunrise?.[i] ?? "").slice(11, 16);
      const sunset = String(d.sunset?.[i] ?? "").slice(11, 16);
      lines.push(
        `- ${label} (${day}): ${wmoText(d.weather_code?.[i])}, high ${d.temperature_2m_max?.[i]}${du.temperature_2m_max ?? ""} / low ${d.temperature_2m_min?.[i]}${du.temperature_2m_min ?? ""}` +
          (pop != null ? `, ${pop}% chance of precipitation` : "") +
          (psum != null && Number(psum) > 0 ? ` (${psum} ${du.precipitation_sum ?? ""})` : "") +
          (d.wind_speed_10m_max?.[i] != null ? `, wind up to ${d.wind_speed_10m_max[i]} ${du.wind_speed_10m_max ?? ""}` : "") +
          (sunrise && sunset ? `, sun ${sunrise}–${sunset}` : ""),
      );
    }
  }
  return lines.join("\n");
}

const inputSchema = z.object({
  location: z.string().max(120).optional().describe("City or place (e.g. 'Old Saybrook, CT', 'London', 'Tokyo') or 'lat,lon'. Defaults to the user's saved location (setting user.location)."),
  days: z.number().int().min(1).max(7).default(3).describe("Forecast days including today (default 3)."),
  units: z.enum(["metric", "imperial"]).optional().describe("Temperature/wind units. Defaults to setting weather.units, else imperial (°F, mph)."),
});
type Input = z.infer<typeof inputSchema>;

async function run(ctx: ToolContext, input: Input): Promise<ToolResult> {
  const location = (input.location ?? ctx.getSetting<string>(USER_LOCATION_KEY, "")).trim();
  if (!location) return errorResult("No location given and no default saved. Ask the user where they are, then store it with setting user.location (or pass `location`).");
  const units: Units = input.units ?? (ctx.getSetting<string>(WEATHER_UNITS_KEY, "imperial") === "metric" ? "metric" : "imperial");
  try {
    const place = await geocode(location, ctx.signal);
    if (!place) return errorResult(`Could not find a place called "${location}". Try adding a region or country, e.g. "Portland, Oregon".`);
    const data = await forecast(place, units, input.days, ctx.signal);
    const text = formatWeather(place, data);
    const c = data.current;
    return textResult(text, c ? `${place.name}: ${c.temperature_2m}${data.current_units?.temperature_2m ?? ""}, ${wmoText(c.weather_code)}` : `Weather for ${place.name}`);
  } catch (e) {
    return errorFrom(e, "Weather lookup failed");
  }
}

const getWeather: Tool<Input> = {
  name: "get_weather",
  description: "Current conditions plus a daily forecast (default 3 days) for any place, via Open-Meteo (no key). Returns temperature, feels-like, sky, humidity, wind, precipitation chance, sunrise/sunset. Uses the user's saved location when none is given.",
  inputSchema,
  risk: "read",
  run,
};

export const weatherConnector: Connector = {
  id: "weather",
  name: "Weather",
  category: "web",
  description: "Current weather and forecasts anywhere (Open-Meteo, no API key).",
  icon: "cloud-sun",
  requirements: [
    { key: USER_LOCATION_KEY, label: "Default location", kind: "setting", optional: true, placeholder: "Old Saybrook, CT", help: "Used when the user asks for 'the weather' without a place." },
    { key: WEATHER_UNITS_KEY, label: "Units", kind: "setting", optional: true, placeholder: "imperial", help: "imperial (°F, mph) or metric (°C, km/h)." },
  ],
  status(ctx) {
    const loc = ctx.getSetting<string>(USER_LOCATION_KEY, "");
    return { state: "ready" as const, detail: loc ? `Default location: ${loc}.` : "Ready — no default location saved (user.location); the model must pass a place." };
  },
  tools(): Tool[] {
    return [getWeather];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const place = await geocode("London");
      return { ok: !!place, detail: place ? `Geocoded London → ${place.latitude.toFixed(2)},${place.longitude.toFixed(2)}` : "Geocoder returned no results", durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
