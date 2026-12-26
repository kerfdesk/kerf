// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Workspace, Market data recording: the size of the ring the desk keeps its recording in (64 MiB to 20 GiB), what that holds in
// days, the disk left on the drive, and the confirm before a smaller ring deletes its oldest history. The size is taken up at once, no
// restart; the core keeps it in kerf.toml. The words and the rules are in src/recording.ts.

import { deskDate, deskMinute } from "../../deskTime";
import { useEffect, useRef, useState } from "react";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { REC_BUSY_MARKET_DAY_BYTES, shrinkSentence, sizeHint, sizeOptions, sizeWords } from "../../recording";
import { get, post, useStore } from "../../store";
import { toast } from "../../toast";
import type { RecordShrink, RecordSizeAnswer, RecordStatus } from "../../types";
import { ConfirmDialog, ErrorLine, Segmented } from "../ui";
import { Block, Note, StateWord } from "./shared";

const POLL_MS = 5_000;

function stamp(ms: number): string {
  return `${deskDate(ms)} ${deskMinute(ms)}`;
}

export function RecordingBlock() {
  const counters = useStore((s) => s.state?.recording);
  const [status, setStatus] = useState<RecordStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState<{ bytes: number; shrink: RecordShrink } | null>(null);
  const alive = useRef(true);

  const read = async () => {
    try {
      const answer = await get<RecordStatus>("/api/record/status");
      if (alive.current) setStatus(answer);
    } catch {
      // the counters of the state frames stay
    }
  };
  useEffect(() => {
    alive.current = true;
    void read();
    const timer = setInterval(() => {
      if (!document.hidden) void read();
    }, POLL_MS);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, []);

  // the live counters of the state frames over the last full answer: the bar moves while the free disk and the sizes are those of the last read
  const rec = counters ? { ...(status ?? { markets: {} }), ...counters } : status;
  if (!rec) {
    return (
      <Block id="recording" title="Market data recording" hint="The trades and the book of the markets the desk follows, kept on this computer.">
        <Note>Waiting for the desk.</Note>
      </Block>
    );
  }
  const offline = rec.dir === "";
  const options = sizeOptions(rec);
  const dayBytes = status?.market_day_bytes ?? REC_BUSY_MARKET_DAY_BYTES;
  const margin = status?.margin_bytes;
  const refused = options.find((option) => option.refused !== null);

  const apply = async (bytes: number) => {
    setBusy(true);
    setError("");
    try {
      await post<RecordSizeAnswer>("/api/record/size", { bytes });
      toast(`Recording size is now ${sizeWords(bytes)}`, "ok");
      await read();
    } catch (e) {
      setError(explainError(e));
    } finally {
      setBusy(false);
    }
  };
  // a size that keeps what the ring holds is taken at once; a smaller one says what it drops first
  const choose = async (bytes: number) => {
    if (bytes === rec.ring_bytes || busy) return;
    setBusy(true);
    setError("");
    try {
      const checked = await post<RecordSizeAnswer>("/api/record/size", { bytes, check: true });
      const shrink = checked.plan?.shrink ?? null;
      if (shrink && shrink.drops_bytes > 0) {
        setAsked({ bytes, shrink });
        setBusy(false);
        return;
      }
    } catch (e) {
      setError(explainError(e));
      setBusy(false);
      return;
    }
    setBusy(false);
    await apply(bytes);
  };

  return (
    <Block
      id="recording"
      title="Market data recording"
      hint="The trades and the book of the markets the desk follows, kept on this computer. The heatmap, footprint, volume profile and replay reach back as far as this ring."
      data={{ "recording-ring": String(rec.ring_bytes), "recording-used": String(rec.bytes) }}
    >
      <div className="space-y-2.5" data-recording-size>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-read" data-recording-status>
          <StateWord on={rec.on && !rec.error} warn={Boolean(rec.error)}>
            {rec.error ? "Stopped" : rec.on ? "On" : "Off"}
          </StateWord>
          <span className="num text-fg" data-recording-used>
            {offline ? "This desk does not record market data." : `${sizeWords(rec.bytes)} of ${sizeWords(rec.ring_bytes)} used`}
          </span>
          {rec.first_ms != null && !offline && <span className="text-fg-dim">since {stamp(rec.first_ms)}</span>}
        </div>
        <ErrorLine message={rec.error ?? ""} />
        <div>
          <div className="label mb-1">Size of the ring</div>
          <Segmented
            label="Size of the market data recording"
            value={rec.ring_bytes}
            onChange={(bytes) => void choose(bytes)}
            options={options.map((option) => ({ value: option.bytes, label: option.label, disabled: offline || busy || option.refused !== null, title: option.refused ?? sizeHint(option.bytes, dayBytes) }))}
          />
        </div>
        <Note className="text-fg-dim" >
          <span data-recording-hint>{sizeHint(rec.ring_bytes, dayBytes)}</span> Raising it keeps what is recorded; lowering it deletes the oldest history, after you confirm.
        </Note>
        {refused?.refused && (
          <p className={cx("text-read leading-relaxed text-amber")} data-recording-refused>
            {refused.refused}
            {options.filter((option) => option.refused !== null).length > 1 && " Larger sizes need more still."}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-read text-fg-dim" data-recording-disk>
          {status?.free_bytes != null && (
            <span>
              Free on this drive: <span className="num text-fg">{sizeWords(status.free_bytes)}</span>
              {margin != null && <> · KERF keeps {sizeWords(margin)} free</>}
            </span>
          )}
          {!offline && rec.dir && (
            <span className="min-w-0 truncate" title={rec.dir}>
              Folder: <span className="num text-fg">{rec.dir}</span>
            </span>
          )}
        </div>
        <ErrorLine message={error} />
      </div>
      {asked && (
        <ConfirmDialog
          title={`Lower the recording to ${sizeWords(asked.bytes)}?`}
          confirmLabel={`Delete the oldest and keep ${sizeWords(asked.bytes)}`}
          danger
          onClose={() => setAsked(null)}
          onConfirm={async () => {
            await post<RecordSizeAnswer>("/api/record/size", { bytes: asked.bytes });
            toast(`Recording size is now ${sizeWords(asked.bytes)}`, "ok");
            await read();
          }}
        >
          <p className="text-read text-fg" data-recording-confirm>
            {shrinkSentence(asked.shrink, asked.bytes)}
          </p>
        </ConfirmDialog>
      )}
    </Block>
  );
}
