/**
 * What the library page (`page/`, a frame with no network) and the plugin's worker (`library.ts`) say to each other
 * through Orca: `orca.plugin.request(name, input)` and the answer of `orca.panels.handle(name)`.
 *
 * Orca takes at most 64 KiB in a request and 1 MiB in an answer, 120 requests in 10 seconds from all of the plugin's
 * panels together, and waits 120 seconds for an answer at most. So a body goes up in parts, a long answer comes back in
 * parts, several pictures come in one answer, and a call that takes long is asked for again.
 */

/** The requests, by name. */
export const ASK = Object.freeze({
  /** Whether Open Artifacts runs: → {@link DaemonStatus}. */
  status: 'oa.status',
  /** Starts it: → {@link DaemonStatus}. */
  start: 'oa.start',
  /** Opens an artifact: {@link ShowRequest} → {@link ShowAnswer}. */
  show: 'oa.show',
  /** One Library API call: {@link CallRequest} → {@link CallAnswer}. */
  call: 'oa.call',
  /** A call that was still running: `{ id }` → {@link CallAnswer}. */
  wait: 'oa.call.wait',
  /** A part of a long answer: `{ id, part }` → {@link PartAnswer}. */
  part: 'oa.call.part',
  /** A part of a body, before the call that sends it: {@link UploadPart} → `{ ok }`. */
  upload: 'oa.call.upload',
  /** Pictures, several at once: `{ items: PictureRequest[] }` → {@link PicturesAnswer}. */
  pictures: 'oa.pictures',
  /** What happened in the library since: `{ cursor }` → {@link EventsAnswer}, held until something does. */
  events: 'oa.events',
});

/** The most bytes of a body one request carries (its base64 stays below Orca's 64 KiB with the rest of the request). */
export const UPLOAD_PART_BYTES = 45_000;
/** A text body up to this many bytes goes with the call itself. */
export const INLINE_BODY_BYTES = 45_000;
/** The most bytes of an answer one message carries, before base64. */
export const ANSWER_PART_BYTES = 510_000;
/** The most characters of text or base64 one answer holds. */
export const ANSWER_MAX = 720_000;
/** The most pictures asked for at once. */
export const PICTURES_MAX = 24;
/** How long the worker holds a call, and a wait for events, before it answers that there is nothing yet, ms. */
export const HOLD_MS = 20_000;
/** How long the page waits for any answer, ms: more than {@link HOLD_MS}, less than Orca's most. */
export const ASK_TIMEOUT_MS = 60_000;

/** The part of the worker's status the page reads. */
export interface DaemonStatus {
  daemon: { url: string; version: string | null } | null;
  /** Why it could not be started. */
  error: string | null;
}

export interface ShowRequest {
  id: string;
  /** With its Share panel open. */
  share?: boolean;
}

export interface ShowAnswer {
  /** It is shown in Orca's browser; else the page opens `viewUrl` in the system browser. */
  opened: boolean;
  /** It is there, but Orca did not bring its workspace to the front. */
  behind?: boolean;
  viewUrl?: string;
  reason?: string;
}

export interface CallRequest {
  /** The route's name (`/api/open-artifacts.<route>`): only one of the page's own (`PAGE_ROUTES` in library.ts). */
  route: string;
  method: 'GET' | 'POST';
  query?: Record<string, string>;
  /** The body: as text, or the upload its parts were sent under. */
  body?: string;
  upload?: string;
  /** The body's content type. */
  type?: string;
}

/** Why a call has no answer of the daemon's: it is not running, or the page asked for what is not its to ask. */
export type CallFailure = 'no-daemon' | 'refused' | 'expired' | 'failed';

export type CallAnswer =
  /** The daemon's answer, as text. */
  | { status: number; type: string; text: string }
  /** The daemon's answer in `parts` parts, asked for with {@link ASK.part}. */
  | { status: number; type: string; id: string; parts: number }
  /** Not answered yet: asked for again with {@link ASK.wait}. */
  | { pending: string }
  | { failed: CallFailure; message: string };

/** `data`: base64. */
export type PartAnswer = { data: string } | { failed: CallFailure; message: string };

export interface UploadPart {
  id: string;
  part: number;
  parts: number;
  /** Base64. */
  data: string;
}

export interface PictureRequest {
  route: string;
  query: Record<string, string>;
}

/**
 * One picture: its bytes in base64; none (`null`); `later`: it did not fit, or is not there yet, so it is asked for
 * again; `alone`: too big to come with others, so it is asked for with a call.
 */
export type Picture = { type: string; data: string } | null | 'later' | 'alone';
export type PicturesAnswer = { pictures: Picture[] } | { failed: CallFailure; message: string };

/** Where the page has read the events to. */
export interface EventCursor {
  stream: number;
  after: number;
}

export interface EventsAnswer {
  /** The worker hears the daemon. */
  open: boolean;
  cursor: EventCursor;
  /** Something may have been missed (the stream opened, or opened again): the page reads its list again. */
  again: boolean;
  /** Each event's data, as the daemon sent it. */
  events: string[];
}
