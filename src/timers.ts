/**
 * setTimeout / clearTimeout taken from the window when there is one, so a timer belongs to the
 * window the plugin runs in (Obsidian's popout-window guideline), and the plain functions
 * otherwise (Node scripts and tests, where there is no window).
 */
export type TimerHandle = number | NodeJS.Timeout;

function host(): Pick<typeof globalThis, "setTimeout" | "clearTimeout"> {
  // Node scripts and tests have no window; the plugin always runs in one
  return typeof window === "undefined" ? { setTimeout, clearTimeout } : window;
}

export function setTimer(fn: () => void, ms: number): TimerHandle {
  return host().setTimeout(fn, ms);
}

export function clearTimer(handle: TimerHandle | undefined): void {
  host().clearTimeout(handle);
}
