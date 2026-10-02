// hue connector — Philips Hue bridge on the LAN (CLIP v1 API, no cloud).
// Setting `hue.bridgeIp` (auto-discovered via https://discovery.meethue.com if
// empty), secret `hue.username` (the app key created by hue_pair_bridge after the
// user presses the bridge's link button).
//
// NOTE: ToolContext has no setSecret(); hue_pair_bridge therefore stores the new
// username in setting `hue.username` as a fallback and returns it so the daemon
// can move it into the encrypted secret store. secretOrSetting() reads both.
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext } from "@jarvis/core";
import { defineTool, errorResult, fetchJson, jsonResult, secretOrSetting, settingString, textResult, timedTest, webFetch } from "../_util/dev-common";

export interface HueLightState {
  on?: boolean;
  bri?: number;
  hue?: number;
  sat?: number;
  ct?: number;
  xy?: [number, number];
  reachable?: boolean;
  colormode?: string;
}

export interface HueLight {
  name: string;
  type?: string;
  modelid?: string;
  state?: HueLightState;
}

type Rec = Record<string, unknown>;

/** Hex "#rrggbb" or "rrggbb" → [r,g,b] 0..255 (pure). */
export function parseHexColor(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** RGB → Hue API hue/sat (hue 0..65535, sat 0..254) via HSV (pure). */
export function rgbToHueSat(r: number, g: number, b: number): { hue: number; sat: number; bri: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { hue: Math.round((h / 360) * 65535), sat: Math.round(s * 254), bri: Math.max(1, Math.round(max * 254)) };
}

const NAMED_COLORS: Record<string, string> = {
  red: "#ff0000",
  green: "#00ff00",
  blue: "#0000ff",
  yellow: "#ffff00",
  orange: "#ff8c00",
  purple: "#800080",
  pink: "#ff69b4",
  cyan: "#00ffff",
  magenta: "#ff00ff",
  white: "#ffffff",
  warm: "warm",
  cool: "cool",
};

/** Build the Hue `state` body from friendly inputs (pure). */
export function buildLightState(input: { on?: boolean; brightnessPct?: number; color?: string; colorTempK?: number; transitionSec?: number }): HueLightState & { transitiontime?: number } {
  const body: HueLightState & { transitiontime?: number } = {};
  if (typeof input.on === "boolean") body.on = input.on;
  if (typeof input.brightnessPct === "number") {
    body.bri = Math.max(1, Math.min(254, Math.round((input.brightnessPct / 100) * 254)));
    if (body.on === undefined && input.brightnessPct > 0) body.on = true;
  }
  if (typeof input.colorTempK === "number") {
    // mired = 1e6 / kelvin; Hue accepts 153 (6500K) .. 500 (2000K)
    body.ct = Math.max(153, Math.min(500, Math.round(1_000_000 / input.colorTempK)));
    if (body.on === undefined) body.on = true;
  }
  if (input.color) {
    const named = NAMED_COLORS[input.color.trim().toLowerCase()];
    if (named === "warm") body.ct = 400;
    else if (named === "cool") body.ct = 200;
    else {
      const rgb = parseHexColor(named ?? input.color);
      if (!rgb) throw new Error(`Unknown color "${input.color}" — use a hex value like #ff8800 or a name (${Object.keys(NAMED_COLORS).join(", ")}).`);
      const hs = rgbToHueSat(...rgb);
      body.hue = hs.hue;
      body.sat = hs.sat;
    }
    if (body.on === undefined) body.on = true;
  }
  if (typeof input.transitionSec === "number") body.transitiontime = Math.max(0, Math.min(3000, Math.round(input.transitionSec * 10)));
  return body;
}

/** Shape the `/lights` map (pure). */
export function shapeLights(raw: unknown): { id: string; name: string; on: boolean; brightnessPct: number | null; reachable: boolean; type?: string; colormode?: string }[] {
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw as Record<string, HueLight>)
    .map(([id, l]) => ({
      id,
      name: l?.name ?? id,
      on: Boolean(l?.state?.on),
      brightnessPct: typeof l?.state?.bri === "number" ? Math.round((l.state.bri / 254) * 100) : null,
      reachable: l?.state?.reachable !== false,
      type: l?.type,
      colormode: l?.state?.colormode,
    }))
    .sort((a, b) => Number(a.id) - Number(b.id) || a.name.localeCompare(b.name));
}

/** Hue error payload? `[{error:{type, description}}]` (pure). */
export function hueError(json: unknown): string | null {
  if (!Array.isArray(json)) return null;
  const e = json.find((x) => x && typeof x === "object" && "error" in (x as Rec)) as Rec | undefined;
  if (!e) return null;
  const err = e.error as Rec;
  const type = Number(err.type);
  const desc = typeof err.description === "string" ? err.description : "unknown error";
  if (type === 101) return "link button not pressed — press the round button on the bridge, then retry within 30 s";
  if (type === 1) return "unauthorized user — pair again with hue_pair_bridge";
  return `${desc} (type ${type})`;
}

async function discoverBridge(signal?: AbortSignal): Promise<string | null> {
  try {
    const list = await fetchJson<{ internalipaddress?: string }[]>("https://discovery.meethue.com/", { timeoutMs: 8000, signal });
    const ip = Array.isArray(list) ? list.find((b) => typeof b.internalipaddress === "string")?.internalipaddress : undefined;
    return ip ?? null;
  } catch {
    return null;
  }
}

async function bridgeIp(ctx: Pick<ToolContext, "getSetting" | "setSetting" | "signal">): Promise<string> {
  const configured = settingString(ctx as never, "hue.bridgeIp");
  if (configured) return configured;
  const found = await discoverBridge(ctx.signal);
  if (!found) throw new Error("No Hue bridge IP configured and discovery via discovery.meethue.com found none on this network. Set setting `hue.bridgeIp` (see the Hue app → Settings → My Hue System → bridge → IP).");
  ctx.setSetting("hue.bridgeIp", found);
  return found;
}

async function hueGet<T = unknown>(ctx: Pick<ToolContext, "getSetting" | "setSetting" | "getSecret" | "signal">, path: string): Promise<T> {
  const ip = await bridgeIp(ctx);
  const user = secretOrSetting(ctx as never, "hue.username");
  if (!user) throw new Error("Hue bridge is not paired — run hue_pair_bridge after pressing the link button on the bridge.");
  const json = await fetchJson<T>(`http://${ip}/api/${encodeURIComponent(user)}${path}`, { timeoutMs: 8000, signal: ctx.signal });
  const err = hueError(json);
  if (err) throw new Error(`Hue: ${err}`);
  return json;
}

async function huePut(ctx: Pick<ToolContext, "getSetting" | "setSetting" | "getSecret" | "signal">, path: string, body: unknown): Promise<unknown> {
  const ip = await bridgeIp(ctx);
  const user = secretOrSetting(ctx as never, "hue.username");
  if (!user) throw new Error("Hue bridge is not paired — run hue_pair_bridge after pressing the link button on the bridge.");
  const res = await webFetch(`http://${ip}/api/${encodeURIComponent(user)}${path}`, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" }, timeoutMs: 8000, signal: ctx.signal });
  let json: unknown = null;
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new Error(`Hue bridge returned HTTP ${res.status} with a non-JSON body.`);
  }
  const err = hueError(json);
  if (err) throw new Error(`Hue: ${err}`);
  return json;
}

function listLightsTool(): Tool {
  return defineTool({
    name: "hue_list_lights",
    description: "List Philips Hue lights on the local bridge with id, name, on/off, brightness % and reachability. Use the id (or exact name) with hue_set_light. Read-only.",
    inputSchema: z.object({}),
    risk: "read",
    async run(ctx) {
      const lights = shapeLights(await hueGet(ctx, "/lights"));
      let groups: { id: string; name: string; type?: string; lights: string[] }[] = [];
      try {
        const g = await hueGet<Record<string, { name?: string; type?: string; lights?: string[] }>>(ctx, "/groups");
        groups = Object.entries(g ?? {}).map(([id, v]) => ({ id, name: v.name ?? id, type: v.type, lights: v.lights ?? [] }));
      } catch {
        /* groups are optional */
      }
      return jsonResult({ lights, groups }, `${lights.length} light(s), ${lights.filter((l) => l.on).length} on`);
    },
  });
}

function setLightTool(): Tool {
  return defineTool({
    name: "hue_set_light",
    description:
      "Set a Hue light (by id or exact name) or a whole room/group (`group` id or name, '0' = all lights): on/off, brightness %, color (hex like '#ff8800' or a name like 'warm', 'cool', 'red', 'blue'), or color temperature in Kelvin (2000–6500), with an optional fade time. Local and reversible.",
    inputSchema: z.object({
      light: z.string().optional().describe("Light id (e.g. '3') or exact light name."),
      group: z.string().optional().describe("Group/room id or name instead of a single light. '0' means every light."),
      on: z.boolean().optional().describe("Turn on (true) or off (false)."),
      brightnessPct: z.number().min(0).max(100).optional().describe("Brightness 0–100 %."),
      color: z.string().optional().describe("Hex color '#rrggbb' or a color name (red, green, blue, yellow, orange, purple, pink, cyan, magenta, white, warm, cool)."),
      colorTempK: z.number().min(2000).max(6500).optional().describe("Color temperature in Kelvin (2000 warm – 6500 cool)."),
      transitionSec: z.number().min(0).max(300).optional().describe("Fade duration in seconds (default 0.4)."),
    }),
    risk: "write",
    async run(ctx, input) {
      if (!input.light && !input.group) return errorResult("Give either `light` or `group`.");
      let state: ReturnType<typeof buildLightState>;
      try {
        state = buildLightState(input);
      } catch (e) {
        return errorResult((e as Error).message);
      }
      if (Object.keys(state).filter((k) => k !== "transitiontime").length === 0) return errorResult("Nothing to change — pass on, brightnessPct, color or colorTempK.");
      let path: string;
      let label: string;
      if (input.group) {
        const groups = await hueGet<Record<string, { name?: string }>>(ctx, "/groups");
        const key = input.group.trim();
        const id = key === "0" || groups[key] ? key : Object.entries(groups).find(([, g]) => g.name?.toLowerCase() === key.toLowerCase())?.[0];
        if (!id) return errorResult(`No Hue group named/with id "${input.group}". Known: ${Object.entries(groups).map(([i, g]) => `${i}=${g.name ?? ""}`).join(", ")}`);
        path = `/groups/${id}/action`;
        label = id === "0" ? "all lights" : `group ${groups[id]?.name ?? id}`;
      } else {
        const lights = await hueGet<Record<string, HueLight>>(ctx, "/lights");
        const key = input.light!.trim();
        const id = lights[key] ? key : Object.entries(lights).find(([, l]) => l.name?.toLowerCase() === key.toLowerCase())?.[0];
        if (!id) return errorResult(`No Hue light named/with id "${input.light}". Known: ${Object.entries(lights).map(([i, l]) => `${i}=${l.name}`).join(", ")}`);
        path = `/lights/${id}/state`;
        label = lights[id]?.name ?? id;
      }
      await huePut(ctx, path, state);
      ctx.log("info", "hue_set_light", { target: label, state });
      const desc = [state.on === false ? "off" : state.on === true ? "on" : null, state.bri !== undefined ? `${Math.round((state.bri / 254) * 100)}%` : null, state.ct !== undefined ? `${Math.round(1_000_000 / state.ct)}K` : null, state.hue !== undefined ? `color ${input.color}` : null].filter(Boolean).join(", ");
      return textResult(`${label}: ${desc}.`, `${label} → ${desc}`);
    },
  });
}

function pairTool(): Tool {
  return defineTool({
    name: "hue_pair_bridge",
    description:
      "Pair JARVIS with the Hue bridge: the user must press the physical link button on the bridge first, then call this within 30 seconds. Creates an application key (username) and stores it. Needed once; afterwards hue_list_lights / hue_set_light work.",
    inputSchema: z.object({ bridgeIp: z.string().optional().describe("Bridge IP if discovery fails; otherwise auto-discovered.") }),
    risk: "write",
    async run(ctx, input) {
      if (input.bridgeIp) {
        if (!/^\d{1,3}(\.\d{1,3}){3}$|^[A-Za-z0-9.-]+$/.test(input.bridgeIp)) return errorResult("bridgeIp must be an IPv4 address or hostname.");
        ctx.setSetting("hue.bridgeIp", input.bridgeIp.trim());
      }
      const ip = await bridgeIp(ctx);
      const res = await webFetch(`http://${ip}/api`, { method: "POST", body: JSON.stringify({ devicetype: "jarvis#mac" }), headers: { "content-type": "application/json" }, timeoutMs: 8000, signal: ctx.signal });
      let json: unknown;
      try {
        json = JSON.parse(res.text);
      } catch {
        return errorResult(`Bridge at ${ip} answered HTTP ${res.status} with a non-JSON body — is this really a Hue bridge?`);
      }
      const err = hueError(json);
      if (err) return errorResult(`Pairing failed: ${err}.`);
      const username = Array.isArray(json) ? ((json[0] as Rec)?.success as Rec | undefined)?.username : undefined;
      if (typeof username !== "string" || !username) return errorResult(`Unexpected bridge response: ${res.text.slice(0, 200)}`);
      // The app key is a credential: encrypted secret when the host offers setSecret
      // (the daemon does), plaintext setting only on bare hosts.
      if (ctx.setSecret) {
        ctx.setSecret("hue.username", username);
        ctx.setSetting("hue.username", null);
      } else {
        ctx.setSetting("hue.username", username);
      }
      ctx.log("info", "hue_pair_bridge", { ip });
      return jsonResult({ bridgeIp: ip, username, note: ctx.setSecret ? "Stored as encrypted secret hue.username." : "Store `username` as secret hue.username; it has been saved to setting hue.username as a fallback." }, `paired with bridge ${ip}`);
    },
  });
}

export const hueConnector: Connector = {
  id: "hue",
  name: "Philips Hue",
  category: "home",
  description: "Control Philips Hue lights and rooms directly over the local bridge: list lights, set on/off, brightness, color and color temperature; one-time pairing via the link button.",
  icon: "lightbulb",
  requirements: [
    { key: "hue.bridgeIp", label: "Bridge IP", kind: "setting", optional: true, placeholder: "192.168.1.20", help: "Auto-discovered via discovery.meethue.com when empty." },
    { key: "hue.username", label: "Bridge application key", kind: "secret", help: "Created by the hue_pair_bridge tool after pressing the bridge's link button." },
  ],
  guidance: "If hue tools report 'not paired', ask the user to press the round link button on the bridge and then call hue_pair_bridge within 30 seconds. Prefer groups (rooms) when the user names a room.",
  status(ctx: ConnectorContext) {
    const user = secretOrSetting(ctx, "hue.username");
    const ip = settingString(ctx, "hue.bridgeIp");
    if (!user) return { state: "needs_setup", detail: `Bridge not paired${ip ? ` (bridge ${ip})` : ""}. Press the link button on the bridge, then run hue_pair_bridge.`, missing: ["hue.username"] };
    return { state: "ready", detail: ip ? `paired with bridge ${ip}` : "paired; bridge IP will be auto-discovered" };
  },
  tools() {
    return [listLightsTool(), setLightTool(), pairTool()];
  },
  selfTest(ctx) {
    return timedTest(async () => {
      const ip = settingString(ctx, "hue.bridgeIp") ?? (await discoverBridge());
      if (!ip) throw new Error("no bridge IP configured and discovery found none");
      const cfg = await fetchJson<{ name?: string; swversion?: string; bridgeid?: string }>(`http://${ip}/api/config`, { timeoutMs: 5000 });
      const paired = secretOrSetting(ctx, "hue.username") ? "paired" : "NOT paired";
      return `bridge ${cfg.name ?? cfg.bridgeid ?? ip} at ${ip} (sw ${cfg.swversion ?? "?"}), ${paired}`;
    });
  },
};
