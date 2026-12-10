// School module (docs/SCHOOL.md): Google Classroom coursework (Classroom API, or
// the owner's To-do pages in JARVIS's browser) + PowerSchool grades, synced by a
// plain-code poller (no model in the loop), with Telegram reminders. mk2/boot.ts calls startSchool/stopSchool; routes/school.ts, the
// `school` host connector and the Google OAuth callback use getSchoolService().
import { SCHOOL_GLOBAL_KIND } from "@jarvis/shared";
import { DATA_DIR } from "../config";
import { hostLog, trackedSetInterval } from "../core/host";
import { getSetting, setSetting } from "../db/repo";
import {
  disconnectSchoolGoogle,
  exchangeSchoolGoogleCode,
  GoogleAuthError,
  invalidateSchoolGoogleAccessToken,
  schoolGoogleAccessToken,
  schoolGoogleStatus,
} from "../integrations/google";
import { hub } from "../server/ws";
import { ClassroomProvider, translateAuthError, translateConsentError } from "./classroom";
import { ClassroomWebProvider } from "./classroom-web";
import { chromePortalBrowser, PowerSchoolProvider } from "./powerschool";
import { SchoolService, type SchoolServiceDeps } from "./service";
import { SCHOOL_KEYS, schoolSettings } from "./settings";

export { SchoolService, SCHOOL_OAUTH_START, DELIVERY_RETRY_MS } from "./service";
export type { SchoolServiceDeps, PowerSchoolLike } from "./service";
export { schoolSettings, SCHOOL_KEYS } from "./settings";

const SCOPE = "school";
/** How often the poller looks at the clock (syncs themselves are throttled in schedule.ts). */
export const POLL_INTERVAL_MS = 60_000;
/** First pass after boot: late enough for the channels module to be up. */
const FIRST_TICK_DELAY_MS = 20_000;
const IS_TEST = process.env.NODE_ENV === "test";

const log: SchoolServiceDeps["log"] = (level, msg, extra) => hostLog(SCOPE, level, msg, extra);

/** Under NODE_ENV=test nothing is ever sent to a real channel; messages land here instead. */
export const testOutbox: { channel: string; text: string }[] = [];

/** Deliver to the owner's own chat on `channel` (the channel resolves its owner / first paired target). */
async function sendToOwner(channel: string, text: string): Promise<void> {
  if (IS_TEST) {
    testOutbox.push({ channel, text });
    return;
  }
  const { sendToChannel } = await import("../channels");
  await sendToChannel(channel, undefined, { text, urgency: "normal" });
}

async function channelStatus(channel: string): Promise<{ ready: boolean; detail: string | null }> {
  if (IS_TEST) return { ready: true, detail: null };
  try {
    const { getChannelInfo } = await import("../channels");
    const info = await getChannelInfo(channel);
    if (info.state !== "ready") {
      return { ready: false, detail: `${info.name} is not set up yet (${info.detail ?? info.state}), so reminders are not going out. Set it up under Connections → Channels.` };
    }
    const owner = getSetting<unknown>(`channels.${channel}.owner`, null);
    if (info.capabilities.inbound && !(info.allowlist ?? []).length && !owner) {
      return { ready: false, detail: `No ${info.name} chat is paired yet, so reminders have nowhere to go. Message the bot and confirm the pairing code under Connections → Channels.` };
    }
    return { ready: true, detail: null };
  } catch (e) {
    return { ready: false, detail: `Reminder channel "${channel}" is not available: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Text for a failed code exchange at the end of the consent round-trip.
 * Google's own error codes get the actionable wording; our own messages (no
 * refresh token returned) pass through.
 */
export function describeExchangeError(e: unknown): string {
  if (e instanceof GoogleAuthError && e.googleError === "invalid_grant") {
    // Here invalid_grant is about the one-time code, not a saved sign-in.
    return "Google rejected the one-time sign-in code (it works once and expires within minutes). Open the School page and press Connect Google Classroom again.";
  }
  if (e instanceof GoogleAuthError && !e.googleError) return e.message;
  return translateAuthError(e).message;
}

function createService(): SchoolService {
  const classroom = new ClassroomProvider({
    fetch: (url, init) => fetch(url, init),
    accessToken: schoolGoogleAccessToken,
    invalidateToken: invalidateSchoolGoogleAccessToken,
    account: () => {
      const g = schoolGoogleStatus();
      return {
        configured: g.configured,
        connected: g.connected,
        email: g.email,
        missingScopes: g.missingScopes,
        authError: g.authError,
        sameAsPersonal: g.sameAsPersonal,
        connectError: getSetting<string | null>(SCHOOL_KEYS.classroomConnectError, null),
      };
    },
  });
  const browserCtx = { dataDir: DATA_DIR, log, getSetting: <T>(key: string, fallback: T): T => getSetting<T>(key, fallback) };
  // Classroom in browser mode: the owner's To-do pages in the same dedicated Chrome profile (classroom-web.ts).
  const classroomWeb = new ClassroomWebProvider({
    browser: chromePortalBrowser(browserCtx, "Google Classroom"),
    config: () => {
      const s = schoolSettings();
      return { connected: s.classroomBrowserConnected, debugCapture: s.debugCapture, timezone: s.timezone, account: s.classroomBrowserAccount };
    },
    onAccount: (email) => setSetting(SCHOOL_KEYS.classroomBrowserAccount, email),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dataDir: DATA_DIR,
    log,
  });
  const powerschool = new PowerSchoolProvider({
    browser: chromePortalBrowser(browserCtx),
    config: () => {
      const s = schoolSettings();
      return { origin: s.powerschoolUrl, connected: s.powerschoolConnected, autoRenewSession: s.autoRenewSession, debugCapture: s.debugCapture, timezone: s.timezone, quarter: s.term.quarter };
    },
    onTermDates: (dates) => setSetting(SCHOOL_KEYS.termDates, dates),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dataDir: DATA_DIR,
    log,
  });
  return new SchoolService({
    now: () => Date.now(),
    classroom,
    classroomWeb,
    powerschool,
    settings: () => schoolSettings(),
    setSetting,
    send: sendToOwner,
    channelStatus,
    broadcast: (reason) => hub.global(SCHOOL_GLOBAL_KIND, { reason }),
    log,
    classroomAuth: {
      configured: () => schoolGoogleStatus().configured,
      exchangeCode: exchangeSchoolGoogleCode,
      disconnect: disconnectSchoolGoogle,
      describeError: describeExchangeError,
      describeConsentError: translateConsentError,
    },
  });
}

let service: SchoolService | null = null;
let stopPoller: (() => void) | null = null;
let firstTick: ReturnType<typeof setTimeout> | null = null;

/** The process-wide service (created on first use; creating it starts nothing). */
export function getSchoolService(): SchoolService {
  return (service ??= createService());
}

/** Tests: swap in a service built on fakes (null restores the lazily created real one). */
export function setSchoolServiceForTests(s: SchoolService | null): void {
  service = s;
}

/** Start the poller. Both sources skip cleanly while not connected, so this is safe on a fresh install. */
export async function startSchool(): Promise<void> {
  if (stopPoller || IS_TEST) return;
  const svc = getSchoolService();
  stopPoller = trackedSetInterval(SCOPE, () => svc.tick(), POLL_INTERVAL_MS);
  firstTick = setTimeout(() => void svc.tick(), FIRST_TICK_DELAY_MS);
  (firstTick as unknown as { unref?: () => void }).unref?.();
}

export async function stopSchool(): Promise<void> {
  if (firstTick) clearTimeout(firstTick);
  firstTick = null;
  stopPoller?.();
  stopPoller = null;
}

// ---- Google OAuth callback (server/routes/google.ts) -------------------------

/** The school flow's code exchange succeeded or throws the actionable text. */
export function completeSchoolGoogleConnect(code: string): Promise<void> {
  return getSchoolService().completeClassroomConnect(code);
}

/** Google redirected back with `error=`: remember and return the actionable text. */
export function failSchoolGoogleConnect(error: string, description?: string | null): string {
  return getSchoolService().failClassroomConnect(error, description);
}
