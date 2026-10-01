// Apple-app connectors (spec §10 "Apple apps"), all driven through osascript.
import type { Connector } from "@jarvis/core";
import { calendarAppConnector } from "./calendar_app";
import { contactsConnector } from "./contacts";
import { finderConnector } from "./finder";
import { mailConnector } from "./mail";
import { messagesConnector } from "./messages";
import { musicConnector } from "./music";
import { notesConnector } from "./notes";
import { remindersConnector } from "./reminders";
import { safariConnector } from "./safari";

export const appleConnectors: Connector[] = [
  messagesConnector,
  mailConnector,
  notesConnector,
  remindersConnector,
  calendarAppConnector,
  contactsConnector,
  musicConnector,
  safariConnector,
  finderConnector,
];

export { calendarAppConnector, contactsConnector, finderConnector, mailConnector, messagesConnector, musicConnector, notesConnector, remindersConnector, safariConnector };
