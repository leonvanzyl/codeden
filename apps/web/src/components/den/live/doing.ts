import type { Item } from "@codeden/contracts";
import { activeTurn, type TranscriptState } from "@/lib/transcript/reducer";
import type { DenDoing, DenWork } from "../model/engine";
import { beingDone } from "../model/phase";
import { plural } from "../model/words";
import { type ActWords, nowDoing } from "./act-words";
import type { LiveData } from "./ports";

/** A session that is in a turn right now, other than the orchestrator's. */
export interface AtWork {
  sessionId: string;
  isManager: boolean;
  title: string | null;
  project: { id: string; name: string; createdAt: number };
}

/** A turn that began this long before a message isn't about it. */
const BEFORE_MS = 1500;
const LONGEST_TITLE = 60;

/**
 * What is being done while the person waits: the orchestrator's own turn, from the moment they
 * have said something until it has finished, and otherwise the agents at work on what is shown.
 */
export class Doing {
  private readonly acts = new Map<string, ActWords>();
  private latest: string | null = null;
  /** Since when each is at work; null for those that already were when the Den opened. */
  private since: Map<string, number | null> | null = null;

  /** A tool call of an agent, as it happens. */
  heard(sessionId: string, act: ActWords): void {
    this.acts.set(sessionId, act);
    this.latest = sessionId;
  }

  follow(atWork: readonly AtWork[], now: number): void {
    const { since } = this;
    this.since = new Map(
      atWork.map(({ sessionId: id }) => [
        id,
        since?.get(id) ?? ((since?.has(id) ?? !since) ? null : now),
      ]),
    );
    for (const id of this.acts.keys()) if (!this.since.has(id)) this.acts.delete(id);
  }

  /** `sentAt`: since when something the person said is on its way; null: nothing is. */
  now(data: LiveData, sentAt: number | null, works: readonly DenWork[]): DenDoing | null {
    return this.chats(data, sentAt) ?? this.agents(data, works);
  }

  private chats(data: LiveData, sentAt: number | null): DenDoing | null {
    const { transcript, requests, orchestratorId, newSince } = data;
    // It is the person's turn: what it asked is on screen.
    if (requests.some(({ inbox }) => inbox.sessionId === orchestratorId)) return null;
    const root = transcript?.rootThreadId;
    const turn = transcript && root ? activeTurn(transcript, root) : null;
    const who = "chat";
    if (!transcript || !root || !turn)
      return sentAt === null
        ? null
        : { who, act: "think", label: "Thinking", detail: null, since: sentAt };
    const begunAt = Date.parse(turn.startedAt);
    const { act, label } = nowDoing(latestFirst(transcript, root, turn.id));
    // Told, but busy: this comes after what it is doing now.
    if (sentAt !== null && begunAt < sentAt - BEFORE_MS)
      return { who, act, label: "Finishing something else first", detail: label, since: sentAt };
    // A turn from before belongs to what was left, not to the new project.
    if (sentAt === null && newSince !== null && begunAt < newSince) return null;
    return { who, act, label, detail: null, since: begunAt };
  }

  private agents(data: LiveData, works: readonly DenWork[]): DenDoing | null {
    const { atWork, scope, newSince, snapshot } = data;
    const isHere = ({ project }: AtWork) => {
      if (newSince !== null) return project.createdAt >= newSince;
      return scope === null
        ? snapshot.projects.some((p) => p.id === project.id)
        : project.id === scope;
    };
    const here = atWork.filter(isHere);
    const [one, ...others] = here;
    if (!one) return null;
    const heard = here.some((a) => a.sessionId === this.latest) ? this.latest : one.sessionId;
    const act = this.acts.get(heard ?? "");
    const detail = act?.label ?? null;
    const who = "agents";
    if (others.length > 0) {
      const label = `${plural(here.length, "agent")} at work`;
      return { who, act: "crew", label: capital(label), detail, since: null };
    }
    const work = works.find((w) => w.raw.activeSessionId === one.sessionId);
    const since = work?.trail.at(-1)?.from ?? this.since?.get(one.sessionId) ?? null;
    return { who, act: act?.act ?? "think", label: nameOf(one, work), detail, since };
  }
}

function nameOf(one: AtWork, work: DenWork | undefined): string {
  if (work) return `${beingDone(work)} “${short(work.title)}”`;
  if (one.isManager) return `The project manager of ${one.project.name} is on it`;
  return one.title ? `An agent is on “${short(one.title)}”` : "An agent is at work";
}

const short = (title: string) => {
  const text = title.replace(/\s+/g, " ").trim();
  return text.length > LONGEST_TITLE ? `${text.slice(0, LONGEST_TITLE - 1).trimEnd()}…` : text;
};
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The items of a turn, from its last one back. */
function* latestFirst(state: TranscriptState, thread: string, turn: string): Generator<Item> {
  const ids = state.threads[thread]?.itemIds ?? [];
  for (let i = ids.length - 1; i >= 0; i--) {
    const entry = state.items[ids[i] ?? ""];
    if (entry && entry.turnId !== turn) return;
    if (entry) yield entry.item;
  }
}
