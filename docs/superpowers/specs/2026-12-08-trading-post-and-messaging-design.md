# Trading Post and real-time messaging: design

Status: backend built (migrations 0020–0022, services, messaging HTTP API, SSE stream, tests). Frontend not started.

## Decisions that shape everything

| Decision | Choice | Why |
|---|---|---|
| What a "Vendor" is | New `org_type` value `VENDOR` (0020). It registers and is approved like any organization. `ics.org_account_class()` maps org types to product classes (`NONPROFIT`, `VENDOR`) in one place. | The app had no vendor role. Reusing CONTRACTOR/SERVICE_PROVIDER would silently give messaging to accounts that never asked for it. One function to widen later (for example, count COMMUNITY_ORGANIZATION as a nonprofit). |
| Who a conversation belongs to | **Organizations**, not people. Every active member of a participating, approved, publishing organization reads; ORG_ADMIN and EDITOR post; VIEWER reads only. | Fits the existing membership model, survives staff turnover, and a departed employee's inbox never holds the only copy of a deal. |
| Who can message whom | DIRECT: two active vendors, one conversation per pair. TRADE: opened automatically when a Trading Post proposal is accepted. | What the brief asked for. Vendor ↔ nonprofit is one rule change (`ics.can_open_direct`) if wanted. |
| Admin access to messages | None through the request roles. | Private coordination should stay private. Moderation, when needed, is a new audited system path (report → review). |
| Real-time transport | **Server-Sent Events** (server → browser) plus ordinary POSTs (browser → server). **PostgreSQL LISTEN/NOTIFY** as the bus between instances. | Next.js route handlers stream SSE natively; WebSockets need a separate server. LISTEN/NOTIFY adds no infrastructure and works across N instances behind a load balancer. Swap for Redis pub/sub behind the same hub if volume demands it. |
| Trading Post API style | Server actions (the house pattern) calling `src/server/modules/trading-post.ts`. Messaging uses JSON route handlers because the chat dock is client-driven. | Server actions get Next's built-in origin check and match every other form in the app. |
| Location on listings | City, state, ZIP (county derived). No street address. | Same privacy rule as projects: the exact pickup place goes in the trade conversation after acceptance. |

## 1. Data model

### Messaging (0021)

```
conversations (id, kind DIRECT|TRADE, subject, direct_org_a < direct_org_b, last_seq, last_message_at, created_by, …)
  UNIQUE (direct_org_a, direct_org_b) WHERE kind = 'DIRECT'
conversation_participants (conversation_id, org_id)  PK both; index (org_id, conversation_id)
messages (id, conversation_id, seq, sender_user_id, sender_org_id, kind TEXT|SYSTEM, body ≤ 4000, client_msg_id, created_at, deleted_at)
  UNIQUE (conversation_id, seq); UNIQUE (sender_user_id, client_msg_id); GIN full-text index on body
message_attachments (id, message_id, storage_key, content_type webp|pdf, byte_size ≤ 10 MB, file_name)   -- upload route comes with the UI
conversation_reads (conversation_id, user_id, org_id, last_read_seq)   -- unread counts + read receipts
user_presence (user_id, last_seen_at)                                   -- heartbeat of live streams; service-only
```

- **Ordering** is a per-conversation sequence number, assigned by `UPDATE conversations SET last_seq = last_seq + 1 … RETURNING` under the row lock. A trigger rejects any message whose seq does not equal the conversation's `last_seq`. No clock-skew bugs, and `afterSeq` resync is trivial.
- **Unread** = messages after my `last_read_seq` not sent by me. **Read receipt** = highest `last_read_seq` per other organization.
- **Append-only**: no DELETE grant. The sender may tombstone (body cleared, slot kept). A trigger refuses edits.
- **RLS**: `SELECT` only, filtered by `conversation_id = ANY ((SELECT ics.viewer_conversation_ids())::uuid[])` (computed once per query). Writes go through the service in the system context after explicit checks, as `org-offers.ts` does.
- **Notifications**: AFTER triggers on `messages` and `conversation_reads` call `pg_notify('ics_realtime', …)` with ids and participant org ids only. They are delivered on commit, so a rolled-back write is never broadcast.

### Trading Post (0022)

```
trade_listings (id, org_id, title, description, category, item_condition, quantity, quantity_unit, exchange_type TRADE|FREE|OPEN_TO_OFFERS,
                looking_for, city, state, postal_code, county_id, pickup_notes, status, status_changed_at, created_by, updated_by, …)
trade_listing_photos (listing_id, storage_key, width, height, sort_order 0–5)   -- upload route comes with the UI
trade_proposals (id, listing_id, proposer_org_id, kind CLAIM|TRADE, message, offered_in_return, quantity_requested, status, conversation_id, …)
  UNIQUE (listing_id, proposer_org_id) WHERE status IN ('PENDING','ACCEPTED')   -- one open request per org
  UNIQUE (listing_id) WHERE status = 'ACCEPTED'                                 -- one accepted trade per listing
trade_events (listing_id, proposal_id, actor_user_id, actor_org_id, event_type, from_status, to_status, note)   -- append-only, written by trigger
```

State machines, enforced by triggers (not only in code):

```
Listing:   AVAILABLE ⇄ PAUSED        AVAILABLE → PENDING_TRADE → COMPLETED
           PENDING_TRADE → AVAILABLE (trade canceled)     AVAILABLE | PAUSED → CLOSED       (COMPLETED, CLOSED final)
Proposal:  PENDING → ACCEPTED | DECLINED | WITHDRAWN | CANCELED      ACCEPTED → COMPLETED | CANCELED
```

Every status change needs an actor (`ics.actor_id`, set by the service), or the trigger refuses it. Listing content is editable only while AVAILABLE or PAUSED. Only active nonprofits can insert listings or proposals, and nobody can propose on their own listing (also enforced in the database).

### Access matrix

| Data | Same org | Other active nonprofit | Proposer org | Vendor / pending / suspended | Platform admin | Public |
|---|---|---|---|---|---|---|
| Listing AVAILABLE / PENDING_TRADE | ✅ | ✅ | ✅ | ❌ | ✅ | ❌ |
| Listing PAUSED / COMPLETED / CLOSED | ✅ | ❌ | ✅ (if it proposed) | ❌ | ✅ | ❌ |
| Proposals | owner sees all | ❌ | own only | ❌ | ✅ | ❌ |
| Post / propose / decide | ORG_ADMIN, EDITOR | — | ORG_ADMIN, EDITOR | ❌ | read only | ❌ |

| Messaging | Member of a participating org | VIEWER of one | Any other account | Platform admin |
|---|---|---|---|---|
| Read thread, unread, receipts, presence | ✅ | ✅ | ❌ (NOT_FOUND) | ❌ |
| Send, delete own message, typing | ORG_ADMIN, EDITOR | ❌ | ❌ | ❌ |
| Start a direct conversation | vendor ORG_ADMIN, EDITOR | ❌ | ❌ | ❌ |

When a membership is revoked or an organization is suspended, access ends at the next request, and real-time events stop at the next event (the hub re-checks membership on every event).

## 2. API and real-time events

### Messaging (JSON, `src/app/api/messages/…`, built)

All need a signed-in session (401 otherwise). Writes require a same-site `Origin`. Rate limits are per user.

| Method and path | Body / query | Returns |
|---|---|---|
| `GET /api/messages/conversations` | `q`, `before` (cursor), `limit` | `{ rows: ConversationSummary[], hasMore }` |
| `POST /api/messages/conversations` | `{ toOrgId, fromOrgId?, body? }` | `{ conversationId, created }` (idempotent per pair) |
| `GET /api/messages/conversations/:id/messages` | `beforeSeq` / `afterSeq`, `limit` | `{ conversation, messages, hasOlder, hasNewer, readByOrg, myReadSeq, canPost, postAs }` |
| `POST /api/messages/conversations/:id/messages` | `{ body, clientMsgId?, asOrgId? }` | `MessageDto` (a retry with the same `clientMsgId` returns the original) |
| `POST /api/messages/conversations/:id/read` | `{ seq }` | `{ lastReadSeq }` (forward only) |
| `POST /api/messages/conversations/:id/typing` | — | `{ ok }` |
| `GET /api/messages/conversations/:id/presence` | — | `{ orgs: [{ orgId, online, lastSeenAt }] }` |
| `GET /api/messages/unread` | — | `{ total, byConversation }` |
| `GET /api/messages/recipients` | `q` | `{ orgs }` (vendors you can message) |
| `DELETE /api/messages/items/:messageId` | — | `{ ok }` (own messages only) |
| `GET /api/realtime/stream` | — | `text/event-stream` |

**SSE events**: `ready`, `message` (full `MessageDto`), `message_deleted`, `read`, `typing`, `presence` (`orgIds` whose dot may have changed). The heartbeat comes every 25 s: it refreshes presence and re-validates the session (a revoked session's stream ends within 25 s). Streams end after 5 minutes and EventSource reconnects. Events are **not replayed**: on `ready` the client refetches `/unread` and, for each open thread, `messages?afterSeq=<last>`.

```
POST /messages ─► tx: bump last_seq, insert message, mark sender read ─► COMMIT ─► NOTIFY ics_realtime {t, c, id, o[]}
                                                                                   │ (every instance)
                                               hub: which of MY connected users are active members of o[]? (1 query)
                                               load message once ─► push to their open streams (all tabs)
```

### Trading Post (service functions, built; server actions come with the UI)

`createListing`, `updateListing`, `setListingStatus` (pause, resume, close), `browseListings` (q, category, exchange type, county, state, includePending, page), `getListing`, `listOrgListings`, `submitProposal`, `withdrawProposal`, `declineProposal`, `acceptProposal` (→ `{ conversationId }`), `completeTrade` (owner), `cancelTrade` (either side, reason required), `listOrgProposals`.

Emails are queued (proposal received, accepted, declined). Each links to `/trading-post/:id` or `/messages/:conversationId`, the routes the UI will add.

## 3. Frontend architecture (built)

**One client store, two views.** A `MessagingProvider` mounted once in the root layout, for signed-in users only, owns:

```ts
type MessagingState = {
  conversations: Map<id, ConversationSummary>;                       // sidebar + dock list
  threads: Map<id, { messages: MessageDto[]; hasOlder; readByOrg; pending: Map<clientMsgId, Optimistic> }>;
  unread: { total: number; byConversation: Record<id, number> };
  typing: Map<conversationId, Map<userId, { name; expiresAt }>>;
  presence: Map<orgId, boolean>;
  dock: { open: conversationId[] /* max 3 */; minimized: Set<id>; listOpen: boolean };   // persisted to sessionStorage
  connection: "connecting" | "live" | "offline";
};
```

- A plain external store with `useSyncExternalStore` and selector hooks (`useUnreadTotal()`, `useThread(id)`, `useTyping(id)`). No new state library. The dock and `/messages` render from the **same** store, so reading a thread in either clears the badge in both.
- **One EventSource per tab.** Its handler is the only writer for server events. A `message` appends by seq (dedupes by id and by `clientMsgId` for optimistic sends), bumps `unread` unless that thread is focused and visible, and reorders the conversation list. `read` updates receipts and, if the reader is me in another tab, clears my badge.
- **Optimistic send**: insert with a `clientMsgId` and pending state; POST; reconcile on response or on the SSE echo, whichever comes first; retry with the same id on failure.
- **Mark read** when a thread is visible (`document.visibilityState` plus the thread pane or dock window open), debounced 500 ms, sending the highest seq shown.
- **Typing**: POST at most every 3 s while the composer changes; the indicator expires 5 s after the last event.
- **Cross-tab** (later, if needed): a `BroadcastChannel` so one leader tab holds the EventSource. Not needed at first.
- **Dock** (`<ChatDock>` in the root layout): hidden on `/messages` (one place to read), collapsible list with an unread badge, up to 3 open thread windows (fewer on narrow screens; on phones it opens the full thread page instead). **`/messages`** and `/messages/[conversationId]`: searchable sidebar plus thread pane, sharing `<ThreadView>` and `<Composer>` with the dock.
- **Trading Post pages**: `/trading-post` (browse with filters), `/trading-post/[id]` (detail, request form, owner's proposal list with accept/decline), `/dashboard/orgs/[orgId]/trading-post` (my listings and my requests), all as server components with server actions. These follow the existing dashboard and volunteer patterns.

## Pre-mortem: why this fails in 12 months

1. **Nobody posts.** A marketplace with 6 listings is dead on arrival. *Prevent:* seed it with the first 10–20 nonprofits by hand, pair it with disaster events (surplus spikes after a response), and email a weekly digest of new listings. Track listings per week and accepted trades per listing.
2. **Vendor messaging gets used for spam or sales pitches.** *Prevent:* vendors are admin-approved; starting conversations is rate limited (30 per hour per user now; tune it); add "report conversation" plus an audited admin review before launch.
3. **A trade goes wrong (spoiled food, broken equipment, no-show) and someone blames the platform.** *Prevent:* listing terms ("as is, between organizations; Crisis Compass is not a party"), a food-safety note on FOOD_GOODS, and the event log as the record. Have counsel review the terms. Food donations between nonprofits have their own liability rules.
4. **Real-time breaks silently in production.** Proxies buffer SSE, idle timeouts kill streams, a dropped LISTEN connection stops events on one instance. *Prevent:* `X-Accel-Buffering: no`, a 25 s heartbeat, LISTEN reconnects with backoff, and clients always resync on `ready`. Add a health metric (live connections per instance, notifications per minute).
5. **Rate limits are per instance** (in-memory, as the runbook already notes). With N instances, effective limits are N×. Move to a shared store before scaling out.

## Frontend as built

- Store: `src/components/messaging/store.ts` (`MessagingStore`), provider and selector hook in `provider.tsx`. The layout mounts it only when `canUseMessaging` (member of an active nonprofit or vendor organization).
- Shared pieces: `thread.tsx` (`Thread`, `ConversationList`, `Linkified`, `Presence`), used by `inbox.tsx` (`/messages`, `/messages/[conversationId]`) and `chat-dock.tsx`.
- The header shows a Messages link with the unread count only in the phone/tablet menu; on wide screens the dock button carries the count, because a sixth account link wrapped the site links at 1280px.
- Deleting a message asks for a second click ("Delete for everyone" / "Keep"). Failed sends stay in the thread with "Try again" and "Discard".
- Trading Post: `src/app/trading-post/*` (browse, detail, edit), `src/app/dashboard/orgs/[orgId]/trading-post/*` (organization view, new listing), actions in `src/app/trading-post/actions.ts`, forms in `src/components/trade-forms.tsx`, labels and badges in `src/components/trade-status.tsx`. Accepting a request redirects to its message thread.
- Listing photos: up to 6, alt text required, re-encoded to WebP (metadata removed), served by `GET /api/trading-post/photos/[photoId]` only to people whose row-level security lets them see the listing, never cached publicly.

## Message attachments (migration 0023)

- **Upload, then send.** `POST /api/messages/conversations/:id/attachments` (multipart `file`) stores the file as *pending*: visible to nobody, not even through the file route. `POST .../messages { body, attachmentIds }` attaches the sender's own pending files from the same conversation in the same transaction as the message, so the real-time push already carries them. A message may be files only (empty body).
- **Same intake as assistance documents** (`src/server/documents.ts`): type identified from the bytes; images re-encoded to WebP without metadata (5 MB limit); PDFs with JavaScript, launch actions, embedded files or forms refused (10 MB limit); malware scan required in production (fails closed), skipped in development.
- **Limits**: 5 files per message, 10 pending per person, pending files expire after 24 hours.
- **The database enforces** that an attachment is inserted pending, attached once, only to a TEXT message by its uploader in the same conversation, and never changed afterwards (`message_attachments_guard`). Readers see a file only through its message (row-level security).
- **Serving**: `GET /api/messages/attachments/:id` only to current readers of the conversation; images inline, PDFs always downloaded; `nosniff`, sandbox CSP, never cached. Deleting a message deletes its files' rows and bytes.
- **UI**: paperclip button in the /messages and dock composers, chips showing upload progress and refusals, image thumbnails that open full size, PDF links with size; the list preview reads "Attachment" for a files-only message.

## Known limits and next steps



- **Stale uploads** are purged hourly inside every app server (`src/instrumentation.ts` → `src/server/maintenance.ts`; first run one minute after start; safe on several servers). `npm run maintenance [-- --watch]` runs the same work for cron or a worker; set `MAINTENANCE_SCHEDULE=off` on the app when you do. Uploaders' own expired files are also cleared on their next upload.
- **Presence in the inbox list** is known only for conversations opened this session (presence is fetched per thread).
- **Concurrency tests** run on PGlite, which is single-connection, so "simultaneous" calls are serialized there. Correctness under real concurrency rests on the unique indexes and row locks; add them to the existing real-PostgreSQL concurrency test.
- **Vendor onboarding**: approval currently requires a primary service type (map legend) and nonprofit-oriented verification. Decide what verifying a vendor means and whether vendors appear on the public map or in Contacts (today they would if consented).
- **Inbox paging** uses an activity-timestamp cursor; ties at the same millisecond can skip a row. Switch to a (timestamp, id) cursor if that ever matters.
- **Presence fan-out** caps at 150 peer organizations per announcement (NOTIFY's 8000-byte limit); beyond that, browsers rely on periodic presence refresh.
