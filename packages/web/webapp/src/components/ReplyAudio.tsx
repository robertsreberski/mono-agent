import { type CSSProperties, type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";

import { recordTransferredBody } from "../data-usage";
import { fileKind, fileSize } from "../file-labels";
import type { MessagePart } from "../types";
import { type DownloadState, FileDownloadAction, FileNote, FileRow } from "./FileRow";
import { Icon } from "./Icon";
import { attachmentDownloadFailure, replyDownload, ReplyFileNote, type ReplyFileAccess } from "./ReplyParts";
import { audioTime } from "./VoiceNote";

type ReplyAttachmentPart = Extract<MessagePart, { readonly type: "attachment" }>;

/** At rest it is a file row; once started, its second line is the position. */
type Phase = "rest" | "loading" | "playing" | "paused";

/** How far an arrow key moves the position, in seconds. */
const STEP_SECONDS = 5;
/** The knob's width: the track keeps half of it free at each end. */
const KNOB = 10;

/** One sound at a time: whatever starts, every other audio on the page pauses, voice notes too. */
const pauseTheOthers = (event: Event) => {
  for (const other of document.querySelectorAll("audio")) if (other !== event.target) other.pause();
};

/**
 * An agent's audio file: a file row whose sheet is Play. Nothing is fetched
 * before the tap. The console's own copy is played by its address, so sound
 * starts on the tap and a long file starts before it has all arrived; without
 * one, or if that fails, the bytes are read as a download reads them.
 */
export function ReplyAudio({ part, title, file }: {
  readonly part: ReplyAttachmentPart;
  readonly title?: string;
  readonly file: ReplyFileAccess;
}) {
  const label = title?.trim() || part.name;
  const audio = useRef<HTMLAudioElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const track = useRef<HTMLSpanElement>(null);
  /** The read of the bytes, and the Blob address made from them. */
  const bytes = useRef<{ readonly controller: AbortController; url?: string } | undefined>(undefined);
  const drag = useRef<{ readonly x: number; readonly y: number; live: boolean } | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>("rest");
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number | undefined>(undefined);
  const [problem, setProblem] = useState<{ readonly state: DownloadState; readonly status: string } | undefined>(undefined);
  /** This browser cannot play it: the row is the plain file, and says so. */
  const [unplayable, setUnplayable] = useState(false);

  useEffect(() => {
    // The same listener for every player: the document holds it once.
    document.addEventListener("play", pauseTheOthers, true);
    const media = audio.current;
    // Leaving the conversation stops the sound and whatever was still arriving.
    return () => {
      bytes.current?.controller.abort();
      if (media?.getAttribute("src")) {
        media.pause();
        media.removeAttribute("src");
        media.load();
      }
      if (bytes.current?.url !== undefined) URL.revokeObjectURL(bytes.current.url);
    };
  }, []);

  /** Back to the plain row. The position leaves with its line: focus goes to Play, not nowhere. */
  const rest = () => {
    if (document.activeElement === track.current) button.current?.focus();
    setPhase("rest");
    setTime(0);
  };

  /** The whole file as a Blob: there is no copy to point at, or pointing at it failed. */
  const playBytes = (media: HTMLAudioElement) => {
    if (media.canPlayType(part.mediaType) === "") {
      setUnplayable(true);
      return;
    }
    const resumeAt = media.currentTime;
    const read = { controller: new AbortController(), url: undefined as string | undefined };
    bytes.current = read;
    setPhase("loading");
    void file.readBytes(read.controller.signal).then((blob) => {
      if (read.controller.signal.aborted) return;
      read.url = URL.createObjectURL(new Blob([blob], { type: part.mediaType }));
      media.src = read.url;
      media.currentTime = resumeAt;
      // The tap already asked this element to play. Where a platform wants a
      // fresh one all the same, everything is here and the next tap is instant.
      void media.play().catch(() => { if (media.error === null) setPhase("paused"); });
    }, (error: unknown) => {
      if (read.controller.signal.aborted) return;
      bytes.current = undefined;
      // The tap's request to play is withdrawn with it.
      media.pause();
      rest();
      // A file that is gone says so as a download would; anything else may pass.
      const failure = attachmentDownloadFailure(error);
      setProblem(failure.state === "unavailable" ? failure
        : { state: "error", status: "This audio couldn’t be loaded. Check your connection and try again." });
    });
  };

  const toggle = () => {
    const media = audio.current;
    if (media === null) return;
    if (phase === "playing" || phase === "loading") {
      // Still reading the bytes: the tap is taken back.
      if (bytes.current?.url === undefined) {
        bytes.current?.controller.abort();
        bytes.current = undefined;
      }
      media.pause();
      if (media.readyState === 0) rest();
      return;
    }
    setProblem(undefined);
    setPhase("loading");
    if (!media.getAttribute("src") && file.storedCopy !== undefined) {
      media.src = file.storedCopy;
      // The floor for a meter that cannot see a media element's own requests.
      recordTransferredBody(part.sizeBytes);
    }
    // On the tap itself, even with nothing to play yet: a phone lets an element
    // make sound only if a tap asked it to.
    void media.play().catch(() => undefined);
    if (!media.getAttribute("src")) playBytes(media);
  };

  const failed = () => {
    const media = audio.current;
    if (media === null) return;
    // Its own bytes would not play either: this browser cannot play it.
    if (bytes.current !== undefined) setUnplayable(true);
    // The copy could not be played by its address: once more from its bytes,
    // which also tells a file that is gone from one this browser cannot play.
    else if (phase === "loading" || phase === "playing") playBytes(media);
    else {
      media.removeAttribute("src");
      media.load();
      rest();
    }
  };

  const seek = (seconds: number) => {
    const media = audio.current;
    if (media === null || duration === undefined) return;
    media.currentTime = Math.max(0, Math.min(duration, seconds));
    setTime(media.currentTime);
  };
  const seekTo = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (duration !== undefined && box.width > KNOB) seek((event.clientX - box.left - KNOB / 2) / (box.width - KNOB) * duration);
  };
  const keys = (event: KeyboardEvent) => {
    const to = event.key === "ArrowRight" || event.key === "ArrowUp" ? time + STEP_SECONDS
      : event.key === "ArrowLeft" || event.key === "ArrowDown" ? time - STEP_SECONDS
        : event.key === "Home" ? 0
          : event.key === "End" ? duration
            : undefined;
    if (to === undefined) return;
    event.preventDefault();
    seek(to);
  };

  const length = duration === undefined ? undefined : audioTime(duration);
  const kind = fileKind(part.name, part.mediaType);
  const size = fileSize(part.sizeBytes);
  const sounding = phase === "playing" || phase === "loading";

  return (
    <FileRow
      label={`${unplayable ? "File attachment" : "Audio"}: ${part.name}`}
      {...(unplayable ? {} : {
        sheet: (
          <button
            ref={button}
            type="button"
            className={`file-play${phase === "loading" ? " is-loading" : phase === "playing" ? " is-playing" : ""}`}
            aria-label={`${sounding ? "Pause" : "Play"} ${label}`}
            aria-busy={phase === "loading"}
            onClick={toggle}
          >
            <Icon name={sounding ? "pause" : "play"} size={18} />
          </button>
        ),
      })}
      title={label}
      name={part.name}
      meta={[kind, size, unplayable ? undefined : length]}
      // The length comes with the sound: keep its room, so a narrow row does not grow a line then.
      room={unplayable || length !== undefined ? undefined : [kind, size, "00:00"]}
      instead={phase !== "rest" && !unplayable && (
        // Time runs left to right in every language, as on any player.
        <span className="file-transport" dir="ltr">
          <span data-room={length}>{audioTime(time)}</span>
          <span
            ref={track}
            className="file-track"
            role="slider"
            tabIndex={0}
            aria-label={`Seek ${label}`}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration ?? 0)}
            aria-valuenow={Math.round(time)}
            aria-valuetext={`${audioTime(time)} of ${length ?? "unknown length"}`}
            aria-disabled={duration === undefined}
            style={{ "--played": duration === undefined ? 0 : Math.min(1, time / duration) } as CSSProperties}
            onKeyDown={keys}
            onPointerDown={(event) => {
              drag.current = { x: event.clientX, y: event.clientY, live: false };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const held = drag.current;
              if (held === undefined) return;
              // Sideways is a drag along the track; up or down is the page being scrolled.
              if (!held.live && Math.abs(event.clientX - held.x) > Math.max(4, Math.abs(event.clientY - held.y))) {
                held.live = true;
                event.currentTarget.toggleAttribute("data-dragging", true);
              }
              if (held.live) seekTo(event);
            }}
            onPointerUp={(event) => {
              if (drag.current !== undefined) seekTo(event);
              drag.current = undefined;
              event.currentTarget.removeAttribute("data-dragging");
            }}
            onPointerCancel={(event) => {
              drag.current = undefined;
              event.currentTarget.removeAttribute("data-dragging");
            }}
          ><i /></span>
          <span {...(length === undefined ? { style: { visibility: "hidden" } } : {})}>{length ?? "0:00"}</span>
        </span>
      )}
      actions={<FileDownloadAction download={replyDownload(file)} name={part.name} />}
      note={(
        <>
          {unplayable
            ? <FileNote state="error">This browser can’t play this audio. Download it to listen.</FileNote>
            : problem !== undefined && file.downloadState === "idle"
              ? <FileNote state={problem.state}>{problem.status}</FileNote>
              : <ReplyFileNote file={file} />}
          <audio
            ref={audio}
            hidden
            preload="none"
            onPlay={() => {
              // The lock screen and a headset name what is playing.
              if ("mediaSession" in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: label });
            }}
            onPlaying={() => setPhase("playing")}
            onWaiting={(event) => { if (!event.currentTarget.paused) setPhase("loading"); }}
            onPause={(event) => {
              // Played to its end, or stopped before anything arrived: at rest. Otherwise it keeps its place.
              if (event.currentTarget.ended || event.currentTarget.readyState === 0) rest();
              else setPhase("paused");
            }}
            onEnded={rest}
            onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
            onDurationChange={(event) => {
              const value = event.currentTarget.duration;
              if (Number.isFinite(value) && value > 0) setDuration(value);
            }}
            onError={failed}
          />
        </>
      )}
    />
  );
}
