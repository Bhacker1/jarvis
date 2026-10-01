// music connector — Music.app: now playing, transport, playlists, volume.
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { AS_JOIN_HELPERS, asString, runOsa } from "../../_util/sys-osa";
import { appleAppSelfTest, appleAppStatus, automationRequirement } from "../../_util/sys-apple";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";

const ControlInput = z.object({
  action: z.enum(["play", "pause", "playpause", "next", "previous", "stop"]).describe("Transport action."),
});
const PlaylistInput = z.object({
  name: z.string().min(1).describe("Playlist name (exact, case-insensitive match preferred; falls back to substring)."),
  shuffle: z.boolean().default(false).describe("Turn shuffle on before playing."),
});
const PlayInput = z.object({
  query: z.string().min(1).describe("Song or album or artist to play from the library (first match)."),
  kind: z.enum(["track", "album", "artist"]).default("track").describe("What `query` names."),
});
const VolumeInput = z.object({ volume: z.number().int().min(0).max(100).describe("Music.app volume 0–100 (independent of system volume).") });

export const NOW_PLAYING_SCRIPT = `${AS_JOIN_HELPERS}
tell application "Music"
  set theState to (player state as text)
  if theState is "stopped" then return "stopped"
  set t to current track
  set thePos to (player position as integer)
  return theState & (my __sep()) & (my __str(name of t)) & (my __sep()) & (my __str(artist of t)) & (my __sep()) & (my __str(album of t)) & (my __sep()) & (my __str(duration of t as integer)) & (my __sep()) & thePos & (my __sep()) & (my __str(sound volume)) & (my __sep()) & (my __str(shuffle enabled)) & (my __sep()) & (my __str(song repeat))
end tell`;

export function buildPlaylistScript(input: z.output<typeof PlaylistInput>): string {
  return `tell application "Music"
  set pls to (every playlist whose name is ${asString(input.name)})
  if (count of pls) is 0 then set pls to (every playlist whose name contains ${asString(input.name)})
  if (count of pls) is 0 then error "No playlist matching ${input.name.replace(/"/g, '\\"')}" number 9005
  set shuffle enabled to ${input.shuffle ? "true" : "false"}
  play item 1 of pls
  return name of item 1 of pls
end tell`;
}

export function buildPlayQueryScript(input: z.output<typeof PlayInput>): string {
  const q = asString(input.query);
  const where = input.kind === "track" ? `name contains ${q}` : input.kind === "album" ? `album contains ${q}` : `artist contains ${q}`;
  return `tell application "Music"
  set hits to (every track of library playlist 1 whose ${where})
  if (count of hits) is 0 then error "Nothing in the library matching ${input.query.replace(/"/g, '\\"')}" number 9006
  play item 1 of hits
  set t to item 1 of hits
  return (name of t) & " — " & (artist of t)
end tell`;
}

function fmtSecs(s: number): string {
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}

export const musicConnector: Connector = {
  id: "music",
  name: "Apple Music",
  category: "apple",
  description: "Control Music.app: what is playing, play/pause/skip, play a playlist or library item, set volume.",
  icon: "music",
  requirements: [automationRequirement("Music")],
  guidance: "music_now_playing is cheap; call it before changing anything. music_control and music_set_volume are auto-approved. For Spotify use the spotify connector instead.",
  status: () => appleAppStatus("Music"),
  tools: () => [
    defineTool({
      name: "music_now_playing",
      description: "Report Music.app's player state and current track (title, artist, album, position/duration, volume, shuffle, repeat).",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const r = await runOsa(NOW_PLAYING_SCRIPT, { app: "Music", timeoutMs: 20_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Music error: ${r.error}`);
        if (r.output === "stopped") return textResult("Music is stopped (nothing queued).", "music stopped");
        const [state, name, artist, album, dur, pos, vol, shuffle, rep] = r.output.split("\u001f");
        return textResult(`${state}: ${name} — ${artist}${album ? ` (${album})` : ""} · ${fmtSecs(Number(pos))}/${fmtSecs(Number(dur))} · volume ${vol} · shuffle ${shuffle} · repeat ${rep}`, `${state}: ${name} — ${artist}`);
      },
    }),
    defineTool({
      name: "music_control",
      description: "Transport control for Music.app: play, pause, playpause (toggle), next, previous, stop.",
      inputSchema: ControlInput,
      risk: "write",
      async run(ctx, input) {
        const verb = input.action === "next" ? "next track" : input.action === "previous" ? "previous track" : input.action;
        const r = await runOsa(`tell application "Music"\n  ${verb}\n  return player state as text\nend tell`, { app: "Music", timeoutMs: 20_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Music error: ${r.error}`);
        return textResult(`Music: ${input.action} → ${r.output}.`, `music ${input.action}`);
      },
    }),
    defineTool({
      name: "music_play_playlist",
      description: "Start playing a named playlist in Music.app (optionally shuffled).",
      inputSchema: PlaylistInput,
      risk: "write",
      async run(ctx, input) {
        const r = await runOsa(buildPlaylistScript(input), { app: "Music", timeoutMs: 30_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Music error: ${r.error}`);
        return textResult(`Playing playlist "${r.output}"${input.shuffle ? " (shuffled)" : ""}.`, `playlist: ${r.output}`);
      },
    }),
    defineTool({
      name: "music_play",
      description: "Play the first library track/album/artist matching a query in Music.app.",
      inputSchema: PlayInput,
      risk: "write",
      async run(ctx, input) {
        const r = await runOsa(buildPlayQueryScript(input), { app: "Music", timeoutMs: 30_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Music error: ${r.error}`);
        return textResult(`Now playing ${r.output}.`, `playing ${r.output}`);
      },
    }),
    defineTool({
      name: "music_set_volume",
      description: "Set Music.app's own volume (0–100). This is not the system volume.",
      inputSchema: VolumeInput,
      risk: "write",
      async run(ctx, input) {
        const r = await runOsa(`tell application "Music"\n  set sound volume to ${input.volume}\n  return sound volume\nend tell`, { app: "Music", timeoutMs: 20_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Music error: ${r.error}`);
        return textResult(`Music volume set to ${r.output}.`, `volume ${r.output}`);
      },
    }),
  ],
  selfTest: () => appleAppSelfTest("Music"),
};
