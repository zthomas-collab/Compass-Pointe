"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Field } from "./forms";

type Detector = { detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]> };
type DetectorClass = new () => Detector;
const detectorClass = () => (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
const never = () => () => {};

/**
 * Reads one barcode with the camera. Shown only where the browser can read barcodes itself (Chrome and Edge on Android,
 * macOS and ChromeOS); everywhere else people type the number or use a handheld scanner, which types it for them.
 */
export function BarcodeScan({ onCode, disabled }: { onCode: (code: string) => void; disabled?: boolean }) {
  const supported = useSyncExternalStore(never, () => Boolean(detectorClass() && navigator.mediaDevices), () => false);
  const [open, setOpen] = useState(false);
  if (!supported) return null;
  return (
    <>
      <button type="button" className="btn btn-secondary" disabled={disabled} onClick={() => setOpen(true)}>Scan with camera</button>
      {open && <Scanner onClose={() => setOpen(false)} onCode={(c) => { setOpen(false); onCode(c); }} />}
    </>
  );
}

function Scanner({ onCode, onClose }: { onCode: (code: string) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const found = useRef(onCode);
  const [problem, setProblem] = useState("");
  useEffect(() => { found.current = onCode; });

  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const box = dialog.current;
    box?.showModal();
    (async () => {
      try {
        const detector = new (detectorClass()!)();
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (stopped || !video.current) return stream.getTracks().forEach((t) => t.stop());
        video.current.srcObject = stream;
        await video.current.play();
        const look = async () => {
          const code = (await detector.detect(video.current!).catch(() => []))[0]?.rawValue.trim();
          if (stopped) return;
          // Some devices report a 12-digit UPC as a 13-digit EAN; keep the number as printed.
          if (code) found.current(code.replace(/^0(\d{12})$/, "$1"));
          else timer = setTimeout(look, 200);
        };
        await look();
      } catch (err) {
        if (!stopped) {
          setProblem((err as Error)?.name === "NotAllowedError"
            ? "The camera is blocked for this site. Allow it in the browser's settings, or type the number."
            : "The camera didn't open. Type the number instead.");
        }
      }
    })();
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
      box?.close();
    };
  }, []);

  return (
    <dialog ref={dialog} onCancel={onClose} aria-labelledby="scan-title" className="card m-auto w-[min(92vw,28rem)] p-4 backdrop:bg-black/60">
      <h2 id="scan-title" className="text-xl">Scan a barcode</h2>
      {problem ? <p role="alert" className="mt-3 rounded-md bg-bad-bg p-3 text-sm text-bad">{problem}</p> : (
        <>
          <p className="mt-1 text-sm text-muted">Hold the barcode in front of the camera.</p>
          <video ref={video} muted playsInline className="mt-3 aspect-[4/3] w-full rounded-md bg-black object-cover" />
        </>
      )}
      <button type="button" className="btn btn-secondary mt-4" onClick={onClose}>Cancel</button>
    </dialog>
  );
}

/** A form field for a barcode: typed, from a handheld scanner, or with the camera. */
export function BarcodeField(props: React.ComponentProps<typeof Field>) {
  const box = useRef<HTMLDivElement>(null);
  return (
    <div ref={box} className="grid content-start justify-items-start gap-2 [&>label]:w-full">
      <Field {...props} />
      <BarcodeScan onCode={(c) => {
        const input = box.current?.querySelector("input");
        if (input) { input.value = c; input.focus(); }
      }} />
    </div>
  );
}
