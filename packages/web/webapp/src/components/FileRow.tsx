import type { ReactNode, Ref } from "react";

import { Icon } from "./Icon";
import "./file-row.css";

/** Where a reply file's download stands. */
export type DownloadState = "idle" | "refreshing" | "started" | "expired" | "error" | "unavailable";

/** How a file is downloaded: a plain link to the console's own copy, or a reply file's download. */
export type FileDownload =
  | { readonly kind: "link"; readonly href: string }
  | { readonly kind: "action"; readonly start: () => void; readonly state: DownloadState };

/** The Download button's words, which say what pressing it again will do. */
export const downloadLabel = (state: DownloadState): string =>
  state === "expired" ? "Refresh access" : state === "error" ? "Try again" : "Download";

/** A small blank sheet with its corner folded, for a file with no page to show. */
const BLANK_SHEET = (
  <svg className="file-sheet is-blank" viewBox="0 0 28 40" aria-hidden="true">
    <path d="M3.5.5H19L27.5 9v27.5a3 3 0 0 1-3 3h-21a3 3 0 0 1-3-3v-33a3 3 0 0 1 3-3z" />
    <path d="M19 .5V7a2 2 0 0 0 2 2h6.5z" />
  </svg>
);

/** `PDF · 12 pages · 7 KB`, which breaks only after a dot when the row is narrow. */
const metaLine = (pieces: readonly (string | undefined)[]): string =>
  pieces.filter((piece) => piece !== undefined).map((piece) => piece.replaceAll(" ", "\u00a0")).join("\u00a0· ");

/**
 * One file, wherever it is: in an answer, below it, or sent by a person. A
 * sheet of paper (page 1 of a PDF, Play for audio, blank otherwise), the title
 * over `Kind · size`, and what can be done with it.
 */
export function FileRow({ ref, label, sheet, title, name, meta, room, instead, actions, note }: {
  readonly ref?: Ref<HTMLElement>;
  readonly label: string;
  readonly sheet?: ReactNode;
  readonly title: string;
  /** The file name, told on hover when the title is not it. */
  readonly name: string;
  readonly meta: readonly (string | undefined)[];
  /** The longest `meta` is going to be, when part of it is still to come: its lines are kept free. */
  readonly room?: readonly (string | undefined)[] | undefined;
  /** Shown in place of `meta`, whose lines it keeps: a playing file's position. */
  readonly instead?: ReactNode;
  readonly actions?: ReactNode;
  readonly note?: ReactNode;
}) {
  return (
    <section ref={ref} className="file-row" aria-label={label}>
      {sheet ?? BLANK_SHEET}
      <span className="file-copy">
        <strong className="file-title" {...(title === name ? {} : { title: name })}>{title}</strong>
        <span className="file-meta" {...(room === undefined ? {} : { "data-room": metaLine(room) })}><span>{metaLine(meta)}</span>{instead}</span>
      </span>
      {actions !== undefined && <span className="file-actions">{actions}</span>}
      {note}
    </section>
  );
}

/**
 * Download, as one quiet mark at the end of every row. It shows a tick for a
 * moment once the download starts, and turns into words only when pressing it
 * again means something else: `Refresh access`, `Try again`.
 */
export function FileDownloadAction({ download, name }: { readonly download: FileDownload; readonly name: string }) {
  if (download.kind === "link") {
    return (
      <a className="file-action" href={download.href} download={name} aria-label={`Download ${name}`}>
        <Icon name="download" size={18} />
      </a>
    );
  }
  const { state } = download;
  const words = state === "expired" || state === "error" ? downloadLabel(state) : undefined;
  return (
    <button
      type="button"
      className={`file-action${state === "started" ? " is-done" : ""}`}
      disabled={state === "refreshing"}
      onClick={download.start}
      aria-label={`${downloadLabel(state)} ${name}`}
    >
      {words ?? <Icon name={state === "started" ? "check" : "download"} size={18} />}
    </button>
  );
}

/**
 * What a download is doing. Always there for a screen reader; on screen only
 * when it went wrong, so a row at rest or just downloaded has nothing under it.
 */
export function FileNote({ state, children }: { readonly state: DownloadState; readonly children: ReactNode }) {
  const shown = state === "expired" || state === "error" || state === "unavailable";
  return (
    <span
      className={shown ? `file-note${state === "unavailable" ? " is-unavailable" : ""}` : "sr-only"}
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >{children}</span>
  );
}
