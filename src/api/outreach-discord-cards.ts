// The parts Outreach's Discord messages share: receipts, colors and what a button may carry.
import type { DiscordReply } from "@lancerlogin/module-sdk/api";
import { displayDate, displayTime } from "../shared/outreach-discord-time.ts";
import { outreachReportHours, outreachReportText } from "../shared/outreach-discord-report.ts";

export const cardColors = { done: "#23a55a", waiting: "#f0b232", refused: "#f23f43", report: "#5865f2" } as const;
export const shownTitle = (activity: { title: string }) => outreachReportText(activity.title, 150) || "Untitled activity";
/** A record ID a button can carry: up to 40 characters without spaces. Every ID Outreach makes fits; a restored one may not. */
export const buttonState = (id: string | undefined) => id !== undefined && /^[\x21-\x7e]{1,40}$/.test(id) ? id : undefined;
export const reportButton = { action: "report", label: "View my report" } as const;
/** Opens the oldest check-in that never got an end time. */
export const unfinishedButton = { action: "check-in-view", state: "older", label: "Finish an earlier check-in" } as const;

export type CardEntry = { id: string; title: string; serviceDate: string; startLocal: string; endLocal: string; timing: string; durationMinutes: number };
export const entryTimes = (entry: CardEntry) => entry.timing === "duration" ? "" : `${displayTime(entry.startLocal)} to ${displayTime(entry.endLocal)}`;
export function entryCard(entry: CardEntry, title: string, { correction = false, footer, unfinished = false }: { correction?: boolean; footer?: string; unfinished?: boolean } = {}): DiscordReply {
  const state = buttonState(entry.id); const times = entryTimes(entry); const note = correction ? "Your hours change only after Staff review." : footer;
  return {
    card: {
      title, description: shownTitle(entry), color: correction ? cardColors.waiting : cardColors.done,
      fields: [{ name: "Date", value: displayDate(entry.serviceDate), inline: true }, ...(times ? [{ name: "Time", value: times, inline: true }] : []), { name: "Total", value: outreachReportHours(entry.durationMinutes), inline: true }],
      ...(note ? { footer: note } : {}),
    },
    rows: [{ buttons: [...(state && !correction ? [{ action: "correct", state, label: "Request a correction" }] : []), reportButton, ...(unfinished ? [unfinishedButton] : [])] }],
  };
}
