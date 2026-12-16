// Discord check-in on the dashboard: the Admin setting, and Staff's list of check-ins that still need an end time.
import { useEffect, useRef, useState } from "react";
import type React from "react";
import type { CivilTimeOccurrence } from "@lancerlogin/module-sdk";
import { dashboardApi as api, useModalFocus } from "@lancerlogin/module-sdk/dashboard";
import { displayTime } from "../shared/outreach-discord-time.ts";
import { OutreachClock } from "./outreach-clock";

type Settings = { enabled: boolean; postEvents: boolean; channelId: string | null; channelName: string | null; revision: number; discordReady: boolean; problem: string | null };
type Channel = { id: string; name: string };
type Notice = { tone: "success" | "error"; text: string };
const path = "/admin/hours/check-in-settings";
// An older Outreach API, or a test's stand-in, may answer something else; the card then says check-in is unavailable.
const isSettings = (value: unknown): value is Settings => Boolean(value) && typeof value === "object" && typeof (value as Settings).enabled === "boolean" && Number.isSafeInteger((value as Settings).revision);

export function OutreachCheckInSettings() {
  const [saved, setSaved] = useState<Settings>(); const [enabled, setEnabled] = useState(false); const [postEvents, setPostEvents] = useState(false); const [channelId, setChannelId] = useState("");
  const [channels, setChannels] = useState<Channel[]>(); const [busy, setBusy] = useState(true); const [notice, setNotice] = useState<Notice>();
  function show(next: Settings) { setSaved(next); setEnabled(next.enabled); setPostEvents(next.postEvents); setChannelId(next.channelId ?? ""); }
  useEffect(() => {
    let current = true;
    void api<unknown>(path).then(next => { if (!current) return; if (isSettings(next)) show(next); else setNotice({ tone: "error", text: "Discord check-in settings are unavailable." }); })
      .catch(error => { if (current) setNotice({ tone: "error", text: (error as Error).message }); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, []);
  // The channel list is a Discord request, so it loads only when someone is choosing one.
  const choosing = Boolean(saved?.discordReady) && enabled && postEvents;
  useEffect(() => {
    if (!choosing || channels) return; let current = true;
    void api<{ channels?: Channel[] }>(`${path}/channels`).then(result => { if (current) setChannels(Array.isArray(result.channels) ? result.channels : []); }).catch(error => { if (current) { setChannels([]); setNotice({ tone: "error", text: (error as Error).message }); } });
    return () => { current = false; };
  }, [choosing, channels]);
  async function save(event: React.FormEvent) {
    event.preventDefault(); if (!saved) return; setBusy(true); setNotice(undefined);
    try { show(await api<Settings>(path, { method: "PUT", body: JSON.stringify({ enabled, postEvents: enabled && postEvents, channelId: channelId || null, revision: saved.revision }) })); setNotice({ tone: "success", text: unchanged ? "Today's post will be tried again within 5 minutes." : "Discord check-in saved." }); }
    catch (error) { setNotice({ tone: "error", text: (error as Error).message }); } finally { setBusy(false); }
  }
  const listed = channels ?? []; const unlisted = channelId && !listed.some(channel => channel.id === channelId);
  const unchanged = Boolean(saved) && enabled === saved!.enabled && (enabled && postEvents) === saved!.postEvents && (channelId || null) === saved!.channelId;
  return <section className="ui-card outreach-stack" aria-labelledby="outreach-check-in-title"><div><h2 id="outreach-check-in-title">Discord check-in</h2><p>Linked members check in and out of today's event in Discord. Hours are logged when they check out.</p></div>
    {saved && !saved.discordReady && <p className="ui-status">Discord is not set up. Set it up in Settings &gt; Integrations first.</p>}
    <form className="ui-form outreach-stack" onSubmit={event => void save(event)}>
      <label className="checkbox-field"><input type="checkbox" checked={enabled} disabled={busy || !saved || !saved.discordReady && !saved.enabled} onChange={event => setEnabled(event.target.checked)} /><span>Let members check in and out in Discord</span></label>
      {enabled && <label className="checkbox-field"><input type="checkbox" checked={postEvents} disabled={busy || !saved} onChange={event => setPostEvents(event.target.checked)} /><span>Post each event in a channel on its day</span></label>}
      {enabled && postEvents && <label>Channel<select className="ui-native-select" required value={channelId} disabled={busy || choosing && !channels} onChange={event => setChannelId(event.target.value)}><option value="">{choosing && !channels ? "Loading channels..." : "Choose a channel"}</option>{unlisted && <option value={channelId}># {saved?.channelName ?? channelId}</option>}{listed.map(channel => <option key={channel.id} value={channel.id}># {channel.name}</option>)}</select><span className="field-help">Posts go out at 8:00 AM, or an hour before an event that starts before 9:00 AM.</span></label>}
      <div className="module-actions"><button className="ui-button ui-button--primary" type="submit" disabled={busy || !saved || unchanged && !saved.problem}>{unchanged && saved?.problem ? "Try today's post again" : "Save Discord check-in"}</button></div>
    </form>
    {saved?.problem && <p className="ui-status" data-tone="error" role="alert">Today's post wasn't sent. {saved.problem}</p>}
    {notice && <p className="ui-status" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</p>}
  </section>;
}

type CheckIn = { id: string; memberName: string; externalId: string; activityTitle: string; serviceDate: string; checkedInAt: string; startLocal: string };

/** Nothing shows while nobody is checked in, so teams that leave check-in off never see it. */
export function OutreachOpenCheckIns({ timeZone, onChanged, setNotice }: { timeZone: string; onChanged: () => Promise<void>; setNotice: (notice: Notice) => void }) {
  const [page, setPage] = useState<{ today: string; items: CheckIn[] }>(); const [editing, setEditing] = useState<{ item: CheckIn; discarding: boolean }>(); const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    void api<{ today?: unknown; items?: unknown }>("/admin/hours/check-ins").then(next => { if (current && typeof next?.today === "string" && Array.isArray(next.items)) setPage({ today: next.today, items: next.items as CheckIn[] }); }).catch(() => undefined);
    return () => { current = false; };
  }, [version]);
  if (!page?.items.length) return null;
  return <section className="ui-card outreach-stack" aria-labelledby="outreach-check-ins-title"><div><h2 id="outreach-check-ins-title">Open check-ins</h2><p>No hours are logged until the member checks out or Staff enter an end time.</p></div>
    {page.items.map(item => { const waiting = item.serviceDate === page.today; return <article className="outreach-row" key={item.id}><div><strong>{item.memberName}</strong><p>{item.activityTitle}, {waiting ? "today" : item.serviceDate} at {displayTime(item.checkedInAt)}</p></div>
      <div className="module-actions"><span className="status-pill ui-status" data-tone={waiting ? "success" : "warning"}>{waiting ? "Checked in" : "Didn't check out"}</span><button className="ui-button" type="button" onClick={() => setEditing({ item, discarding: false })}>Enter end time</button><button className="ui-button" type="button" onClick={() => setEditing({ item, discarding: true })}>Discard</button></div></article>; })}
    {editing && <CheckInDialog key={editing.item.id} {...editing} timeZone={timeZone} onClose={() => setEditing(undefined)} onDone={async text => { setEditing(undefined); setVersion(current => current + 1); await onChanged(); setNotice({ tone: "success", text }); }} />}
  </section>;
}

function CheckInDialog({ item, discarding, timeZone, onClose, onDone }: { item: CheckIn; discarding: boolean; timeZone: string; onClose: () => void; onDone: (text: string) => Promise<void> }) {
  const dialog = useRef<HTMLElement>(null); const [endLocal, setEndLocal] = useState(item.startLocal); const [occurrence, setOccurrence] = useState<CivilTimeOccurrence>(); const [saving, setSaving] = useState(false); const [error, setError] = useState("");
  const close = () => { if (!saving) onClose(); };
  useModalFocus(dialog, true, saving, close);
  async function save(event: React.FormEvent) {
    event.preventDefault(); setSaving(true); setError(""); const target = `/admin/hours/check-ins/${encodeURIComponent(item.id)}`;
    try {
      if (discarding) await api(target, { method: "DELETE" }); else await api(`${target}/finish`, { method: "POST", body: JSON.stringify({ endLocal, ...(occurrence ? { endOccurrence: occurrence } : {}) }) });
    } catch (caught) { setError((caught as Error).message); setSaving(false); return; }
    await onDone(discarding ? "Check-in discarded. No hours were logged." : "Hours logged from the check-in.");
  }
  return <div className="dialog-backdrop"><section ref={dialog} className="meeting-management-dialog ui-dialog" role="dialog" aria-modal="true" aria-labelledby="outreach-check-in-dialog-title" tabIndex={-1}>
    <div className="dialog-heading"><div><h2 id="outreach-check-in-dialog-title">{discarding ? "Discard check-in" : "Enter end time"}</h2><p>{item.memberName} - {item.activityTitle}, {item.serviceDate}</p></div><button className="ui-button" type="button" aria-label="Close check-in dialog" disabled={saving} onClick={close}>×</button></div>
    <form className="ui-form outreach-stack" onSubmit={event => void save(event)}>
      {discarding ? <p>This removes the check-in without logging any hours.</p> : <><p>Checked in at {displayTime(item.checkedInAt)}. Hours count from {displayTime(item.startLocal)}.</p><OutreachClock label="End time" date={item.serviceDate} time={endLocal} zone={timeZone} {...(occurrence ? { occurrence } : {})} onTime={setEndLocal} onOccurrence={setOccurrence} disabled={saving} /></>}
      {error && <p className="ui-status" data-tone="error" role="alert">{error}</p>}
      <div className="dialog-actions"><button className="ui-button" type="button" disabled={saving} onClick={close}>Cancel</button><button className={`ui-button ${discarding ? "ui-button--danger" : "ui-button--primary"}`} type="submit" disabled={saving || !discarding && endLocal === item.startLocal && !occurrence}>{discarding ? "Discard check-in" : "Log hours"}</button></div>
    </form>
  </section></div>;
}
