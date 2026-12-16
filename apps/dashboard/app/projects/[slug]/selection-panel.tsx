"use client";
// S5-c3-b (docs/modules/S5.md, rule 27): the project page's "Build rules" section. It says where the choice stands and lets
// KK add or leave out groups of rules, all in one request, because every new choice is paid for. Escaped output only
// (strict nonce CSP); the POST carries the session's CSRF token (DevosApi adds it).
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { DevosApi, explain, type SelectionInstruction, type SelectionView } from "../../../lib/api";

type On = Extract<SelectionView, { enabled: true }>;
type Want = "lite" | "full" | "drop";
const WANT: Record<Want, string> = { lite: "Add (basic)", full: "Add (full)", drop: "Leave out" };
const usd = (n: number): string => `$${n.toFixed(2)}`;

const STATE: Record<string, string> = {
  none: "Not chosen yet. DevOS chooses them by itself once the project is set up.",
  pending: "A new choice is being made. You get a notification when it is done.",
  done: "Chosen. The list with the reasons is in your notification and in docs/standards/selection.md in the project's repository.",
};
const LIST = "The list with the reasons is in docs/standards/selection.md in the project's repository.";
/** Where the choice stands: after a failed run, also whether an earlier choice still holds. */
function stateText(v: On): string {
  if (v.status === null || v.status === "done") return STATE[v.status ?? "none"]!;
  if (v.status === "pending") return v.paused ? "A new choice is asked for. It starts when you resume the project." : STATE.pending!;
  const why = v.code && WHY[v.code] ? ` ${WHY[v.code]}` : "";
  return v.inForce ? `The new choice could not be made, so the earlier one stays in force.${why} ${LIST}` : `DevOS could not choose the rules, so it does not build this project yet.${why}`;
}
const WHY: Record<string, string> = {
  selection_budget: "The amount allowed for it was used up. Allow more below to try again.",
  selection_refused: "The AI model gave no usable answer. Press Choose again below to try once more.",
};
const problem = (code: string): string =>
  code === "project-not-found" ? "DevOS has no record of this project on the server yet." :
  code === "selection-store-failed" ? "The build rules could not be read or saved. Try again in a minute." :
  code === "selection-pending" ? "A new choice is already being made. Wait for its notification first." :
  code === "selection-not-chosen-yet" ? "DevOS has not finished its first choice yet." :
  code === "selection-not-building" ? "This project is not being built, so its rules cannot be changed." :
  code === "selection-not-configured" ? "Choosing build rules is not switched on on the server yet." :
  code === "reason-contains-secret" ? "That reason looks like a key or password, so it was not saved. Remove it and try again." :
  code === "invalid:reason" ? "Give a reason in words, up to 500 characters." :
  code === "invalid:capUsd" ? "The amount must be within the shown limits, in whole cents." :
  explain(code);

export function SelectionPanel({ apiOrigin, slug }: { apiOrigin: string; slug: string }) {
  const api = useRef(new DevosApi(apiOrigin)).current;
  const [view, setView] = useState<SelectionView | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [list, setList] = useState<SelectionInstruction[]>([]);
  const [module, setModule] = useState("");
  const [want, setWant] = useState<Want>("lite");
  const [reason, setReason] = useState("");
  const [cap, setCap] = useState("");

  const load = useCallback(async (live: () => boolean) => {
    const si = await api.connect();
    if (!live()) return;
    if (!si.ok) return setMsg(`${problem(si.code)} (${si.code})`);
    const r = await api.selection(slug);
    if (!live()) return;
    if (r.ok) { setView(r.data); setMsg(null); } else { setView(null); setMsg(`${problem(r.code)} (${r.code})`); }
  }, [api, slug]);
  useEffect(() => {
    let live = true;
    void load(() => live);
    return () => { live = false; };
  }, [load]);

  const on: On | null = view?.enabled ? view : null;
  const name = (id: string): string => on?.modules.find((m) => m.id === id)?.name ?? id;
  const left = on?.modules.filter((m) => !list.some((i) => i.module === m.id)) ?? [];

  const typed = module !== "" || reason.trim() !== "";
  const tooLittle = on !== null && (cap.trim() ? Number(cap) : on.capUsd) <= on.spentUsd;
  // A run that gave no answer can simply be asked for again, with the amount that is allowed already.
  const plainRetry = on?.status === "failed" && on.code !== "selection_budget";
  const nothing = list.length === 0 && !cap.trim() && !plainRetry;

  const kept = on?.kept.filter((id) => !list.some((i) => i.module === id)) ?? [];

  const add = (e: FormEvent) => {
    e.preventDefault();
    if (!module || !reason.trim()) return;
    setList([...list, want === "drop" ? { module, do: "drop", reason } : { module, do: "add", level: want, reason }]);
    setModule(""); setReason(""); setNote(null);
  };
  const send = async () => {
    if (!on) return;
    setBusy(true);
    const r = await api.overrideSelection(on.projectId, { instructions: list, ...(cap.trim() ? { capUsd: Number(cap) } : list.length === 0 ? { capUsd: on.capUsd } : {}) });
    setBusy(false);
    if (!r.ok) return setNote(`${problem(r.code)} (${r.code})`);
    setList([]); setCap("");
    setNote(on.paused ? "Asked for. DevOS starts when you resume the project." : "Asked for. DevOS starts within a minute and tells you when it is done.");
    await load(() => true);
  };

  return (
    <section className="panel" aria-labelledby="selection-h" data-testid="selection-panel">
      <h2 id="selection-h">Build rules</h2>
      {msg ? <p className="muted" data-testid="selection-error">{msg}</p> : null}
      {!msg && !view ? <p className="muted">Loading…</p> : null}
      {view && !view.enabled ? <p className="muted" data-testid="selection-off">Choosing build rules is not switched on on the server yet.</p> : null}
      {on ? (
        <>
          <p data-testid="selection-state">{stateText(on)}</p>
          <p className="muted small" data-testid="selection-money">Used for choosing so far: {usd(on.spentUsd)} of {usd(on.capUsd)}.</p>
        </>
      ) : null}
      {on && (on.status === "done" || on.status === "failed") ? (
        <details>
          <summary data-testid="selection-change">Change the rules</summary>
          <form className="form" onSubmit={add}>
            <label>Group of rules
              <select value={module} required onChange={(e) => setModule(e.target.value)} data-testid="selection-module">
                <option value="">Choose one</option>
                {left.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </label>
            <label>What you want
              <select value={want} onChange={(e) => setWant(e.target.value as Want)} data-testid="selection-want">
                {(Object.keys(WANT) as Want[]).map((w) => <option key={w} value={w}>{WANT[w]}</option>)}
              </select>
            </label>
            <label>Why <input value={reason} required maxLength={500} onChange={(e) => setReason(e.target.value)} data-testid="selection-reason" autoComplete="off" /></label>
            <button type="submit" data-testid="selection-add">Put on the list</button>
          </form>
          {list.length > 0 ? (
            <ul className="list" data-testid="selection-list">
              {list.map((i) => (
                <li key={i.module} data-testid="selection-item">
                  {WANT[i.do === "drop" ? "drop" : i.level]}: {name(i.module)} — {i.reason}{" "}
                  <button type="button" onClick={() => setList(list.filter((x) => x !== i))} aria-label={`Take ${name(i.module)} off the list`}>Take off</button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="form">
            <label>Allow in total, in US dollars ({usd(on.capMinUsd)} to {usd(on.capMaxUsd)}; leave empty to keep {usd(on.capUsd)})
              <input type="number" inputMode="decimal" min={on.capMinUsd} max={on.capMaxUsd} step={0.01} value={cap} onChange={(e) => setCap(e.target.value)} data-testid="selection-cap" />
            </label>
            <p className="muted small">By estimate, a new choice costs $0.10 to $0.30. Every change on the list is made in one go.</p>
            {kept.length > 0 ? <p className="small" data-testid="selection-kept">Also asked for, from last time: your change to {kept.map(name).join(", ")}. To change one of these, put it on the list again.</p> : null}
            {typed ? <p className="small" data-testid="selection-typed">You have typed a change that is not on the list yet. Put it on the list, or clear it.</p> : null}
            {tooLittle ? <p className="small" data-testid="selection-too-little">What you allow in total must be more than what is used already ({usd(on.spentUsd)}).</p> : null}
            <button type="button" onClick={() => void send()} disabled={busy || nothing || typed || tooLittle} data-testid="selection-send">Choose again</button>
          </div>
        </details>
      ) : null}
      {note ? <p className="muted" data-testid="selection-note">{note}</p> : null}
    </section>
  );
}
