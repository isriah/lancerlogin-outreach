// Dates and times as members read and write them in Discord. Pure, so tests and other surfaces can use it.
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 15", with the year when it differs from `today`'s. An empty `today` always shows the year. */
export function shortDate(date: string, today: string): string {
  const [year, month, day] = date.split("-");
  return `${months[Number(month) - 1]} ${Number(day)}${year === today.slice(0, 4) ? "" : `, ${year}`}`;
}
/** "Dec 15, 2026". */
export const displayDate = (date: string) => shortDate(date, "");
/** "09:00" as "9:00 AM". */
export function displayTime(time: string): string {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 || 12}:${time.slice(3, 5)} ${hour < 12 ? "AM" : "PM"}`;
}

/**
 * A typed time as HH:MM, or undefined. "9 AM", "9:00am" and "2:30 p.m." work, and so does a 24-hour time such as "14:30" or
 * "09:00". "2:00" alone is refused: most people who write it mean the afternoon, and it would log 2 in the morning.
 */
export function parseDiscordTime(value: string): string | undefined {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?m\.?)?$/i.exec(value.trim());
  if (!match) return undefined;
  const [, digits, minute = "00", half] = match; let hour = Number(digits);
  if (Number(minute) > 59) return undefined;
  if (half) {
    if (hour < 1 || hour > 12) return undefined;
    hour = hour % 12 + (half.toLowerCase() === "p" ? 12 : 0);
  } else if (match[2] === undefined || digits!.length !== 2 || hour > 23) return undefined;
  return `${String(hour).padStart(2, "0")}:${minute}`;
}
