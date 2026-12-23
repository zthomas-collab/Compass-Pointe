import { LEARNING_STATUS_LABELS, type LearningStatus } from "@/lib/learning";
import { youTubeEmbedUrl, youTubeWatchUrl } from "@/lib/youtube";

const TONE: Record<LearningStatus, string> = { PENDING_REVIEW: "tone-warn", PUBLISHED: "tone-ok", REJECTED: "tone-bad", ARCHIVED: "tone-muted" };
export function LearningStatusBadge({ status }: { status: LearningStatus }) {
  return <span className={`badge ${TONE[status]}`}>{LEARNING_STATUS_LABELS[status]}</span>;
}

/** The video in a sandboxed YouTube frame, or the article as escaped plain text: no markup or link in it is interpreted. */
export function LearningContent({ item }: { item: { title: string; youtubeId: string | null; body: string | null } }) {
  if (!item.youtubeId) {
    return (
      <div className="grid gap-4">
        {(item.body ?? "").split(/\n\s*\n/).map((p, i) => <p key={i} className="whitespace-pre-wrap break-words leading-relaxed">{p.trim()}</p>)}
      </div>
    );
  }
  return (
    <div>
      <div className="aspect-video w-full overflow-hidden rounded-lg border border-line bg-neutral-bg">
        <iframe
          src={youTubeEmbedUrl(item.youtubeId)}
          title={item.title}
          className="h-full w-full"
          loading="lazy"
          referrerPolicy="strict-origin-when-cross-origin"
          sandbox="allow-scripts allow-same-origin allow-presentation"
          allow="encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
        />
      </div>
      <p className="mt-2 text-xs text-muted">
        This video plays from YouTube.{" "}
        <a className="underline" href={youTubeWatchUrl(item.youtubeId)} target="_blank" rel="noopener noreferrer">Watch on YouTube<span className="sr-only"> (opens in a new tab)</span></a>
      </p>
    </div>
  );
}

export function GuidanceNotice() {
  return (
    <p className="mt-6 rounded-md bg-bad-bg p-3 text-sm text-bad">
      <strong>Life-threatening emergency? Call 911.</strong> This is general guidance, not emergency instructions or professional advice.
    </p>
  );
}
