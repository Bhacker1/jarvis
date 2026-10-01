import { describe, expect, test } from "bun:test";
import { entityDomain, filterEntities, isEntityId, summariseEntity, type HaEntity } from "../home-assistant";
import { filterSceneNames } from "../homekit-shortcuts";
import { buildLightState, hueError, parseHexColor, rgbToHueSat, shapeLights } from "../hue";
import { homeConnectors } from "../index";
import { parseTailscaleStatus } from "../tailscale";

const entities: HaEntity[] = [
  { entity_id: "light.kitchen", state: "on", attributes: { friendly_name: "Kitchen Light", brightness: 200 } },
  { entity_id: "light.bedroom", state: "off", attributes: { friendly_name: "Bedroom" } },
  { entity_id: "switch.fan", state: "unavailable", attributes: { friendly_name: "Fan" } },
  { entity_id: "sensor.temp", state: "21.5", attributes: { friendly_name: "Living Room Temperature", unit_of_measurement: "°C", device_class: "temperature" } },
  { entity_id: "climate.hvac", state: "heat", attributes: { current_temperature: 20, temperature: 22 } },
];

describe("home_assistant entity filtering", () => {
  test("by single domain", () => {
    expect(filterEntities(entities, { domain: "light" }).map((e) => e.entity_id)).toEqual(["light.kitchen", "light.bedroom"]);
  });
  test("by multiple domains + hide unavailable", () => {
    expect(filterEntities(entities, { domain: ["light", "switch"], hideUnavailable: true }).map((e) => e.entity_id)).toEqual(["light.kitchen", "light.bedroom"]);
    expect(filterEntities(entities, { domain: ["switch"] }).map((e) => e.entity_id)).toEqual(["switch.fan"]);
  });
  test("by search on id or friendly name (case-insensitive)", () => {
    expect(filterEntities(entities, { search: "living" }).map((e) => e.entity_id)).toEqual(["sensor.temp"]);
    expect(filterEntities(entities, { search: "BED" }).map((e) => e.entity_id)).toEqual(["light.bedroom"]);
    expect(filterEntities(entities, { search: "nothing" })).toEqual([]);
  });
  test("summary keeps only interesting attrs", () => {
    const s = summariseEntity(entities[3]!);
    expect(s).toMatchObject({ entityId: "sensor.temp", domain: "sensor", name: "Living Room Temperature", state: "21.5", unit: "°C" });
    expect(s.attrs).toEqual({ device_class: "temperature" });
    expect(summariseEntity(entities[4]!).name).toBe("climate.hvac");
    expect(summariseEntity(entities[4]!).attrs).toEqual({ temperature: 22, current_temperature: 20 });
  });
  test("ids", () => {
    expect(entityDomain("media_player.tv")).toBe("media_player");
    expect(isEntityId("light.kitchen_1")).toBe(true);
    expect(isEntityId("Light.Kitchen")).toBe(false);
    expect(isEntityId("nodot")).toBe(false);
  });
});

describe("hue helpers", () => {
  test("hex + hsv conversion", () => {
    expect(parseHexColor("#ff0000")).toEqual([255, 0, 0]);
    expect(parseHexColor("00ff00")).toEqual([0, 255, 0]);
    expect(parseHexColor("red")).toBeNull();
    expect(rgbToHueSat(255, 0, 0)).toEqual({ hue: 0, sat: 254, bri: 254 });
    expect(rgbToHueSat(0, 0, 255).hue).toBe(Math.round((240 / 360) * 65535));
  });
  test("buildLightState", () => {
    expect(buildLightState({ on: false })).toEqual({ on: false });
    expect(buildLightState({ brightnessPct: 50 })).toEqual({ on: true, bri: 127 });
    expect(buildLightState({ colorTempK: 2700, transitionSec: 2 })).toEqual({ on: true, ct: 370, transitiontime: 20 });
    expect(buildLightState({ color: "warm" })).toEqual({ on: true, ct: 400 });
    expect(buildLightState({ color: "#0000ff" })).toMatchObject({ on: true, sat: 254 });
    expect(() => buildLightState({ color: "chartreuse-ish" })).toThrow(/Unknown color/);
  });
  test("shapeLights + errors", () => {
    const l = shapeLights({ "2": { name: "Desk", state: { on: true, bri: 254, reachable: true } }, "1": { name: "Hall", state: { on: false, reachable: false } } });
    expect(l.map((x) => x.id)).toEqual(["1", "2"]);
    expect(l[1]).toMatchObject({ name: "Desk", on: true, brightnessPct: 100 });
    expect(l[0]!.reachable).toBe(false);
    expect(hueError([{ error: { type: 101, description: "link button not pressed" } }])).toContain("link button");
    expect(hueError([{ success: { username: "abc" } }])).toBeNull();
    expect(hueError({ not: "array" })).toBeNull();
  });
});

describe("homekit scene filtering", () => {
  const list = "Home: Good Night\nHome: Movie Mode\nResize Image\nhome: lights off";
  test("prefix filter is case-insensitive", () => {
    expect(filterSceneNames(list, { prefix: "home:" })).toEqual(["Home: Good Night", "Home: Movie Mode", "home: lights off"]);
  });
  test("pinned list wins", () => {
    expect(filterSceneNames(list, { prefix: "Home:", pinned: ["resize image"] })).toEqual(["Resize Image"]);
  });
  test("no filter returns everything", () => {
    expect(filterSceneNames(list)).toHaveLength(4);
  });
});

describe("tailscale status parsing", () => {
  test("self + peers sorted online first", () => {
    const s = parseTailscaleStatus({
      BackendState: "Running",
      MagicDNSSuffix: "tail1234.ts.net",
      CurrentTailnet: { Name: "beni@", MagicDNSSuffix: "tail1234.ts.net" },
      Self: { HostName: "mac", DNSName: "mac.tail1234.ts.net.", OS: "macOS", TailscaleIPs: ["100.1.1.1", "fd7a::1"], Online: true },
      Peer: {
        a: { HostName: "iphone", DNSName: "iphone.tail1234.ts.net.", OS: "iOS", TailscaleIPs: ["100.1.1.2"], Online: false, LastSeen: "2026-09-30T00:00:00Z" },
        b: { HostName: "pi", DNSName: "pi.tail1234.ts.net.", OS: "linux", TailscaleIPs: ["100.1.1.3"], Online: true, LastSeen: "0001-01-01T00:00:00Z", ExitNodeOption: true },
      },
      Health: ["update available"],
    });
    expect(s.backendState).toBe("Running");
    expect(s.self).toMatchObject({ hostname: "mac", dnsName: "mac.tail1234.ts.net", isSelf: true, ips: ["100.1.1.1", "fd7a::1"] });
    expect(s.peers.map((p) => p.hostname)).toEqual(["pi", "iphone"]);
    expect(s.peers[0]!.lastSeen).toBeNull();
    expect(s.peers[0]!.exitNodeOption).toBe(true);
    expect(s.peers[1]!.lastSeen).toBe("2026-09-30T00:00:00Z");
    expect(s.tailnet).toBe("beni@");
    expect(s.health).toEqual(["update available"]);
  });
  test("tolerates empty input", () => {
    expect(parseTailscaleStatus(null)).toMatchObject({ backendState: "Unknown", self: null, peers: [] });
  });
});

describe("home connector catalogue", () => {
  test("ids, risks and unique tool names", () => {
    expect(homeConnectors.map((c) => c.id)).toEqual(["home_assistant", "hue", "homekit_shortcuts", "tailscale"]);
    const fakeCtx = { getSecret: () => null, getSetting: <T,>(_k: string, f: T) => f, setSetting() {}, dataDir: "/tmp", emit() {}, log() {}, setInterval: () => () => {} };
    const tools = homeConnectors.flatMap((c) => c.tools(fakeCtx));
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    const risk = new Map(tools.map((t) => [t.name, t.risk]));
    expect(risk.get("home_assistant_call_service")).toBe("write");
    expect(risk.get("home_assistant_list_entities")).toBe("read");
    expect(risk.get("hue_set_light")).toBe("write");
    expect(risk.get("homekit_run_scene")).toBe("write");
    expect(risk.get("tailscale_status")).toBe("read");
    for (const c of homeConnectors) expect(c.category).toBe("home");
  });
  test("status explains what is missing", async () => {
    const fakeCtx = { getSecret: () => null, getSetting: <T,>(_k: string, f: T) => f, setSetting() {}, dataDir: "/tmp", emit() {}, log() {}, setInterval: () => () => {} };
    const ha = await homeConnectors[0]!.status(fakeCtx);
    expect(ha.state).toBe("needs_setup");
    expect(ha.missing).toEqual(["home_assistant.url", "home_assistant.token"]);
    const hue = await homeConnectors[1]!.status(fakeCtx);
    expect(hue.state).toBe("needs_setup");
    expect(hue.detail).toContain("link button");
  });
});
