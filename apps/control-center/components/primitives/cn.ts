export function cn(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

/** Shared focus ring for elements that do not get it from :focus-visible
 *  (e.g. when a parent wants a visible ring on keyboard focus within). */
export const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-signal";
