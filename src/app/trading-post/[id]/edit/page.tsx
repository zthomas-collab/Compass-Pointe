import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDriver } from "@/server/db";
import { AppError } from "@/server/errors";
import { getListing, MAX_LISTING_PHOTOS } from "@/server/modules/trading-post";
import { requireUser } from "@/server/session";
import { ListingForm, ListingPhotoUploadForm, RemovePhotoForm } from "@/components/trade-forms";
import { removeListingPhotoAction, updateListingAction, uploadListingPhotoAction } from "../../actions";

export const metadata: Metadata = { title: "Edit listing", robots: { index: false } };
export const dynamic = "force-dynamic";

/** Edit a listing and its photos. Editors of the owning nonprofit, while it is available or paused. */
export default async function EditListingPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  let l;
  try {
    l = await getListing(await getDriver(), user.id, id);
  } catch (err) {
    if (err instanceof AppError && (err.code === "NOT_FOUND" || err.code === "FORBIDDEN")) notFound();
    throw err;
  }
  if (!l.canEdit) notFound();
  const editable = l.status === "AVAILABLE" || l.status === "PAUSED";
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href={`/trading-post/${l.id}`} className="text-sm text-brand underline">← Back to listing</Link>
      <h1 className="mt-2 text-2xl font-bold">Edit listing</h1>
      {!editable ? (
        <p className="card mt-4 p-4 text-sm">This listing can&apos;t be changed while a trade is pending or after it is finished.</p>
      ) : (
        <>
          <section className="card mt-4 p-4" aria-labelledby="details">
            <h2 id="details" className="text-xl">Details</h2>
            <div className="mt-3">
              <ListingForm action={updateListingAction.bind(null, l.id)} submit="Save changes" defaults={{ ...l, orgId: l.orgId }} />
            </div>
          </section>
          <section id="photos" className="card mt-4 p-4" aria-labelledby="photos-h">
            <h2 id="photos-h" className="text-xl">Photos</h2>
            <p className="mt-1 text-sm text-muted">Only signed-in nonprofits can see these. Location data and other details in the file are removed.</p>
            {l.photos.length > 0 && (
              <ul className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                {l.photos.map((p) => (
                  <li key={p.id} className="grid gap-2">
                    {/* eslint-disable-next-line @next/next/no-img-element -- private, access-checked image route */}
                    <img src={`/api/trading-post/photos/${p.id}`} alt={p.altText} width={p.width} height={p.height} className="h-auto w-full rounded-md border border-line" />
                    <RemovePhotoForm action={removeListingPhotoAction.bind(null, l.id)} photoId={p.id} />
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4">
              <ListingPhotoUploadForm action={uploadListingPhotoAction.bind(null, l.id)} remaining={MAX_LISTING_PHOTOS - l.photos.length} />
            </div>
          </section>
        </>
      )}
    </div>
  );
}
