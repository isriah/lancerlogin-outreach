import { selectCivilTime, type CivilTimeOccurrence } from "@lancerlogin/module-sdk";

/**
 * Whether Discord would still take this Event. Discord refuses a scheduled event whose start time has passed, so from
 * then on the dashboard offers neither Publish nor Update for Discord. An all-day Event starts at midnight of its date.
 */
export function discordAcceptsEvent(activity: { serviceDate: string; eventStartLocal: string | null; eventStartOccurrence: CivilTimeOccurrence | null }, timeZone: string, today: string, now = Date.now()) {
  if (!activity.eventStartLocal) return activity.serviceDate > today;
  try { return selectCivilTime({ date: activity.serviceDate, time: activity.eventStartLocal, timeZone }, activity.eventStartOccurrence ?? undefined).epochMilliseconds > now; }
  catch { return activity.serviceDate > today; }
}
