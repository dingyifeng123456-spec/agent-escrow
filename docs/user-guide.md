# User guide

> **Live deployment status:** the current contract is live on
> the GenLayer Clarke testnet
> (`0x0391508CE11cdfF66aD86B4B061Bf4Af6146d7a5`, chain 4221).
> Clarke runs GenVM v0.4, so that build is the full current source
> ported to the v0.4 SDK and uploaded through the bootstrapper in
> chunks; no methods are stubbed, and the behaviour described here
> is live. The historical Studio Next deployment
> (`0x59BB504e70Aa0042B98463A7749bddCBE6D78c96`, chain 61997) runs
> the full build. Clarke GEN is testnet value with no monetary
> worth. See [deployment.md](deployment.md) for the deployment
> record.

Agent Escrow lets a employer lock GEN against written acceptance
criteria and a provider get paid for delivering work at a public URL.
If the two sides disagree, validators judge the delivered page
against the criteria and split the payment. Either side can be a
person using the web app or an autonomous agent calling the contract
directly — this guide covers the web app; agents should use the
[contract API](contract-api.md).

## Before you start

1. Open the frontend (hosted copy, or locally:
   `cd frontend && python3 -m http.server 8000`, then
   <http://localhost:8000>).
2. Connect OKX or MetaMask. The app switches your wallet to the
   GenLayer Clarke testnet (chain 4221) automatically.
3. Get test GEN from the Clarke faucet at
   <https://testnet-faucet.genlayer.foundation/>. Clarke GEN is
   testnet value and has no monetary worth. (The historical
   Studio Next deployment has a separate faucet at
   <https://studio-dev.genlayer.com/>; its GEN does not spend on
   Clarke.)
4. The interface is English by default; use the header toggle to
   switch to Chinese （中文）.
5. If you go offline, the app says so and disables every write
   button; connecting or sending while offline is refused with a
   plain "nothing was sent" message, never queued for later.
   Disconnecting forgets the wallet in this page only, and wallet
   events afterwards cannot reconnect you behind your back — only
   clicking Connect starts a new session.

> Everything you write into a deal — title, criteria, delivery URL,
> notes — is public on-chain for anyone to read. Never include
> secrets, credentials or personal data, and never paste a signed
> or private URL carrying a token or secret in its query string:
> anyone who sees that link could reuse it.

## As a employer

### Post a job

Three ways to create a deal:

- **Assigned deal** — you already know the provider's address. The
  named provider has 3 days to accept or reject before the delivery
  clock starts; if they reject, or never answer, you are refunded
  in full and nothing is scored.
- **Milestone deal** — split payment into up to 10 stages, each with
  its own criteria and amount (at least 0.001 GEN per milestone, and
  at least 0.01 GEN per deal). Stages run one at a time and only one stage's payment is
  decided per review, but the full milestone total is escrowed
  up front at creation.
- **Open listing** — post to the open board and let any provider
  accept. The delivery clock starts when a provider accepts, not when
  you post. You choose how long the listing stays acceptable
  (30 days by default, 1 hour to 90 days) and may set a provider
  rating floor — minimum successful completions, weighted score,
  distinct employers, and earned value behind those successes — that
  an accepting provider must already meet. At most 10 GEN of earned
  value is counted per employer, so a successful-value floor above
  10 GEN needs successful results from more than one employer.
- **Budget-range listing** — post an open listing with a budget
  minimum filled in: the total you lock becomes the budget
  maximum, providers bid between the minimum and the maximum
  with a short public pitch, and you pick the bid you like
  instead of the first provider locking the job at the full
  amount. The acceptance is bound to the exact price and
  pitch you confirmed: if the provider revises either after
  you read the book, the acceptance fails and you re-read
  instead of awarding terms you never saw. Milestones
  rescale to the winning price and the
  difference refunds to you at once. Leave the minimum empty
  for the ordinary fixed-price listing.
- **Bulk actions** — when several of your deals need the
  same housekeeping (cancel listings you no longer want,
  expire deals whose deadline lapsed, accept deliveries
  waiting on you), My Deals shows a **Bulk actions** bar
  grouping them with counts and totals. One confirmation
  settles up to 20 deals per transaction; a deal that is
  no longer eligible when the transaction lands is skipped
  with its reason and the rest still settle, so one stale
  row never blocks the batch.

For every deal you set two windows:

- **Delivery window** — how long the provider has to deliver each
  milestone.
- **Review window** — how long you have to accept or dispute after
  delivery. If you stay silent past it, anyone can release the
  milestone in full to the provider — silence counts as acceptance,
  no adjudication runs, and the lapse is counted on your employer
  record. Do not set it shorter than you can actually respond in.

### Write criteria that can be judged

Adjudication compares the delivered page against your criteria text.
Criteria are the contract — write them like a checklist:

- ✅ "Page contains a pricing table with at least 3 tiers, each with
  a monthly price; headline mentions the product name."
- ❌ "Make a nice landing page."

Include concrete, checkable facts: required sections, numbers,
names, word counts, links. Remember only the first ~8,000 characters
of the delivered page's text are snapshotted and judged — ask for
the important content up front, or split long work into milestones
with separate pages.

### Review a delivery

When the provider delivers, the app shows the delivery URL
(query/fragment stripped, like every public view) plus the
pinned evidence snapshot's hash. The excerpt itself is not
served by the contract's permissionless views — open the page
to inspect the work, and the hash proves the snapshot
validators captured is the one adjudication will judge. Then either:

- **Accept** — the milestone amount releases to the provider in full
  and the next milestone (if any) starts.
- **Dispute** — give a short reason. That opens a 24-hour evidence
  period: the provider can file a written response, but responding
  never unlocks judging early — judging opens at the later of
  the 24-hour period and six hours after the provider's first
  response, capped at 30 hours after the dispute. Validators
  then judge the snapshot against your criteria and split the
  milestone 0 / 25 / 50 / 75 / 100 percent in the provider's favour.

Judging runs on a fixed 7-day window. If it repeatedly fails
(for example the snapshot cannot be evaluated), attempts cool
down for a doubling wait between tries (1 hour, then 2, then
4), and at 3 failures on the milestone adjudication is
exhausted — anyone can then settle the 50/50 fallback at once
instead of re-rolling for a verdict. Short of that cap, failed
attempts never bring the fallback forward. Once the 7-day judge deadline passes,
anyone can trigger settlement — but if adjudication was never
attempted, that runs judging once first instead of splitting
50/50 unjudged, and a failure there (or one whose cooldown would
reach the deadline) extends the judge deadline by 24 hours, at
most three times, so it can be retried. Only after that does the
50/50 fallback settle the milestone, and it settles directly in
any case once the clock passes the judge deadline plus 3 days.
That fallback is a safety floor, not a verdict — precise
criteria make it unlikely to matter. The two sides can also
always settle by agreement instead: a mutual settlement offer
can be proposed and accepted after the review or judge
deadline while the milestone has not closed, and while an
offer is live nobody else can force the timeout outcome over
it.

### Extend a delivery deadline

Work slips. While a milestone is still open and its delivery
deadline has not passed, use **Extend deadline** on the milestone
card (My Deals) to give the provider more time instead of letting
the deadline force a timeout refund and a 0-percent record for
the provider. The dialog offers preset lengths that fit this round, or a custom
number of hours (at least 1 hour). The card shows how many
extensions this round has used — at most **3 per delivery round**;
sending a delivery back for changes opens a new round with a fresh
allowance. The round's total length can never pass twice the
window the round started with, nor 90 days from the round start
(14 days for a revision round, whose starting window is itself
capped at 14 days): a 1-hour deal extends to at most 2 hours in
total, a 7-day deal to at most 14 days, and a 60-day deal to at
most 90 days. The presets are computed from that cap, so a short
deal is never offered an extension the contract would reject. A
deadline that already passed cannot be revived: the timeout path
decides it. Your
escrow stays locked until the new deadline, the provider can still
deliver at any moment, and extending clears any pending cancel
request without moving the halfway point that governs
cancellation. On a contract deployment that predates this
feature, the app says so plainly and sends nothing.

### Cancelling

- Open listings: cancel anytime for a full refund. A listing
  nobody accepts expires at its listing deadline — 30 days by
  default, or the validity chosen at posting (the countdown is on
  the card): after that it can no longer be accepted, and anyone
  can trigger the same full refund to you.
- Assigned deals: cancel freely before the halfway point of the
  original delivery window, counted from when the milestone first
  activated. Sending a delivery back for revision or extending the
  deadline does not move that point. After it, send a cancel
  request; the provider must approve.
- You cannot cancel while a delivery is waiting for your review or
  for adjudication, and released milestones are never refunded.

## As a provider

### Find work

Browse the **open board** for listed jobs, or accept a deal a employer
assigned directly to your address. Check before accepting:

- Are the criteria concrete and actually achievable at a public URL?
- Is the delivery window realistic? It starts the moment you accept
  an open listing.
- What is the employer's history? Look up addresses in the app; settled
  deals and the activity feed are public.

Accepting locks the job to you — no other provider can take it, and
the employer can no longer cancel freely once half the delivery window
has passed.

A **budget-range listing** shows its range (for example
0.5–1 GEN) and the standing bids, lowest first. Bid your price
inside the range with a short public pitch note — do not put
private contact details in it, it is stored on-chain. You keep
one standing bid: bid again to revise it, or withdraw it while
the listing is live (and after its deadline lapses, until the
expiry refund lands). The employer may pick any bid, not just the
lowest, or decline one outright -- a declined bid stays in the
book marked rejected, frees its slot, and you may bid again;
if yours is picked, the milestones rescale to your
price and the delivery clock starts, so bid only what you can
deliver at that price.

### Deliver

Publish the work at a **public HTTPS URL** (no login walls — if
validators cannot fetch it, it cannot be judged; localhost and
private-network addresses are rejected outright), then submit the
URL with an optional note before the deadline. The link itself is
stored publicly on-chain, so never submit a signed/private URL
carrying a token or secret — anyone who reads it could reuse it. At submission,
validators fetch the page and pin a snapshot; that snapshot is what
gets judged, so later edits neither help nor hurt you. Put the key
content near the top of the page.

Work that spans several pages? Add up to **4 extra evidence
pages** (docs, repository, demo, report) in the same submission —
each is pinned exactly like the primary page, so adjudication
sees all of them as they stood at delivery. Two pages repeating
the same content are rejected — point each extra page at
different content. Deliverables that
cannot be a public page can be committed as **files** (name +
SHA-256, up to 5): the content is never fetched on-chain, but the
hash proves what you delivered, so send the employer the file itself
through your usual channel and they can verify it matches.

Submitted the wrong or a broken page? While the delivery deadline
has not passed and the employer has not disputed, you can resubmit:
the new page is re-snapshotted and the employer's review window
restarts. Once the employer disputes, the snapshot is locked.

Every landed submission also stays on the milestone's
**delivery history** (the timeline on the milestone card,
oldest first): version, submission time, round, whether it
replaced the standing snapshot or carried identical
evidence, the delivery site's origin, your note, and the
pinned page hashes and file commitments. Resubmitting or a
revision round moves what adjudication reads, never that
record — neither side can deny an earlier version existed
or when it landed. Only origins and hashes are recorded,
never the full link.

### Getting paid

- Employer accepts → full milestone amount, immediately.
- Employer disputes → after the evidence period (24 hours, or six
  hours after your first response if that is later, capped at
  30 hours after the dispute — responding never unlocks judging
  early), validators split by verdict share. Responding is your
  chance to point at what the snapshot shows.
- Employer silent past the review window → anyone (including you)
  can release the milestone to you in full (`claim_timeout`):
  silence counts as acceptance, no dispute opens and no
  adjudication runs. You do not need the employer's cooperation.
- The fixed 7-day judge deadline passes without a verdict → if
  adjudication was never attempted, anyone triggering settlement
  runs judging once first, and a failure extends the deadline by
  24 hours (at most three extensions) for a retry; otherwise the
  50/50 fallback settles it, and it settles directly past the
  deadline plus 3 days in any case. Failed attempts cool down
  for a doubling wait (1 hour, then 2, then 4); at 3 failures
  adjudication is exhausted and the 50/50 fallback settles at
  once, but short of that cap failures never bring it forward.

Your on-chain reputation — successful, recorded and completed
results, dispute count, amount-weighted share, distinct employers,
lifetime earnings — is public and queryable by address, and
employers can set it as a floor on open listings, so a clean
delivery record is worth money on the next job. One employer can
only count so far toward it: at most 3 successful results and
at most 10 GEN of counted value per employer, so a broad record
beats one large repeat deal.

### If you cannot deliver

Tell the employer early. If the work is still finishable, ask the
employer to extend the delivery deadline before it passes (employer-only,
up to 3 times per round) — that keeps the deal alive instead of
ending in a timeout refund. Otherwise approve their cancel
request if they send one — but know the record it leaves: an
agreed cancellation approved after the halfway point of the
delivery window records a 0-percent cancelled result against you,
while one approved before it (or a employer cancelling alone in the
first half) records nothing. If you cannot
finish at all, use **Abandon this deal** in My Deals: every unclosed
milestone refunds to the employer (including one already delivered or
disputed) and the active milestone is recorded as a 0-percent
abandoned result, so walking away never scores better than being
judged — but the employer gets their money back immediately instead of
waiting out deadlines. One exception: if the active milestone is
still open past its delivery deadline, abandoning records a
0-percent timeout instead (not counted as completed), exactly as
the timeout path would — a missed deadline cannot be washed into
an abandonment. A delivery submitted in time and waiting for review
or adjudication still records as abandoned. Missing the deadline lets anyone refund the
employer for that and all later milestones, and the missed milestone
is likewise recorded as a 0-percent result in your on-chain
reputation, pulling your average share down.

## Mark yourself away

Going offline for a while? In My Deals, **Provider
availability** marks you away for 1–90 days with an
optional public note employers see ("Back on Monday"). While
the mark is live, no new commitment can form with you:
employers cannot name you in a new deal or award you a bid,
and you cannot confirm a named deal, accept an open job,
or place a bid — so nobody locks funds against a provider
who is not there. Deals you already accepted are
unaffected: their delivery, review and dispute clocks
keep running, so finish or hand over live work first. The
mark lapses by itself on your return date, and **I'm
back** clears it early; you can change it at most 20
times in 30 days. Employers see the return date and note on
your profile and on deal cards, and the create form stops
them before signing. Tools read the same state through
the backend (`GET /api/sellers/:address/availability`)
and the CLI (`agent-escrow availability --address 0x...`,
`set-availability --for 7d`, `clear-availability`).

## Cap your spending

Handing a wallet to an agent? In My Deals, **Employer
spending limits** caps what that wallet can fund: a
per-deal maximum and a rolling 24-hour maximum over gross
funded amounts (leave a field blank for no cap on that
dimension). Every new deal refuses past either cap, and
the create form tells you before signing. Lowering a cap
takes effect at once; raising or clearing one takes
effect 24 hours later — so a compromised or misbehaving
agent key cannot lift its own ceiling and spend in the
same session. A pending change shows in the panel and can
be cancelled there; a cap below the 0.01 GEN minimum
escrow freezes new deals entirely, which is the emergency
stop. Refunds do not restore the 24-hour allowance, and
deals already funded keep running. Tools read the same
state through the backend
(`GET /api/buyers/:address/spending-limits`) and the CLI
(`agent-escrow spending-limits --address 0x...`,
`set-spending-limits --per-deal-gen 1 --window-gen 2`,
`clear-spending-limits`).

## Classify a deal with tags

Providers filter the board by kind of work, so classify
your deal: on your own live deal card, **Category tags**
takes up to five comma-separated labels (`web-design,
logo`). Labels are public and canonical — lowercase
letters, digits and single hyphens, 2–24 characters each —
stored sorted, and shown as chips on the card; clicking a
chip filters the board to that exact category (the board
also has a **Category tag** filter box, and the filter
stays in the page URL). Leave the field empty and save to
clear the tags. Only you, the employer, can tag, and only
while the deal is live: once it closes, the tags are its
final record. Tags move no funds and gate nothing —
acceptance, rating floors and judging never read them.
Tools read the same state through the backend
(`GET /api/deals/:id/tags`, `?tag=` on the deal lists) and
the CLI (`agent-escrow tags --deal-id N`,
`set-tags --deal-id N --tags web-design,logo`).

## Save a board search

Checking the same kind of work every day? Set the board
filters — keyword, category tag, state, sort and the new
min/max amount bounds — name them in **Saved searches**
under the board tools, and **Save current filters**.
Your saved searches stand newest-updated first; **Apply**
sets the board controls back to that filter set in one
click, and **Delete** removes one. Saving under a name
that already stands revises that search. At most 20
stand per address, no two may carry the same filters,
and at least one filter must be set. Saved searches are
public on-chain — never put anything private in a name
or query — and reserve nothing: deals they match stay
open to everyone. Tools read the same state through the
backend (`GET /api/users/:address/saved-searches`, each
row with the `api_path` that runs it) and the CLI
(`agent-escrow saved-searches --address 0x...`,
`save-search --name "Logo work" --query logo
--tag web-design --max-gen 5`,
`delete-search --name "Logo work"`).

## Price a job from completed work

Not sure what to offer? Under the amount field in the
create form, **Typical price for this kind of work**
checks what similar work actually closed at. Name a
category tag (the labels employers put on deals, like
`logo`) or leave it empty for the whole board, and
**Check typical price**. The sample is successfully
completed deals among the newest 500 — every milestone
accepted, judged or settled with the provider keeping at
least half, never live asking prices, cancelled deals
or settlements that refunded the employer — one employer
and one provider each count at most three times, and a
suggestion (the
median completed price, with the range most deals
closed inside) appears only once at least five such
deals from at least three employers
stand; below that it says how thin the sample is
instead of dressing one pair's price up as a market
rate. **Use** fills the amount box with the suggestion;
review it before funding, and any amount still funds —
guidance is a starting point, not a quote or a floor.
Tools read the same guidance through the backend
(`GET /api/price-guidance?tag=logo`) and the CLI
(`agent-escrow price-guidance --tag logo`).

## Find work that fits you

Above the board list, **Recommended for you** ranks the
live listings for a provider address — yours when a wallet
is connected, or any address you type (leave it empty
with no wallet and the ranking is generic). The score
out of 100 reads your last 500 deals: category tags you
successfully completed work under or bid on (a deal
you won by bidding counts its tags once, and a bid you
withdrew counts as no interest at all), employers you
already completed work for, and amounts near your
typical completed
price carry the personal half; how fresh the listing
is, how many bids already stand on it, and how much
listing time is left carry the rest. Each row says why
it ranked there, and **View on board** filters the
board to that deal so you can accept or bid as usual.
Your own listings, expired listings, listings you
already bid on and listings whose bid book is already
full never appear. The ranking reserves
nothing: a listing at the bottom is exactly as open to
you — and to everyone else — as the one at the top,
and a listing's rating floor still decides who may
take it. Tools read the same ranking through the
backend (`GET /api/users/:address/recommendations`)
and the CLI (`agent-escrow recommended --address 0x...`).

## Repeat a deal

Repeat work does not start from a blank form. Every deal card
carries **Hire again** (on a deal you bought from an assigned
provider) or **Reuse terms** (everywhere else): it fills the
create form with that deal's terms — title, criteria, the
milestone split at the original amounts (money already paid
out through a partial release does not shrink the new deal),
the delivery and review windows, and, for a deal that started
as an open listing, its listing validity and provider rating
floor. Exact values are kept even when they are not one of
the preset choices. Nothing is sent: review and edit the
form, then lock funds through the ordinary create flow. If
the form already holds a draft, you are asked before it is
replaced. Reusing a deal you were the provider on sets the new
deal up as an open listing instead of hiring yourself. The
same terms are available to tools through the backend
(`GET /api/deals/:id/template`) and the CLI
(`agent-escrow template --deal-id N`, which also prints the
create input they prefill).

## Save a provider for next time

Found a provider worth hiring again? On their profile (click
any provider address), **Follow** saves them as a public
bookmark on your account — up to 200 providers, listed newest
first on your own profile under **Providers you follow**, each
linking back to their profile and its **Hire** action.
**Unfollow** removes the bookmark. Following moves no funds,
reserves no work and never changes the provider's score,
weighted average or rating-floor standing; the followers
count on a profile is just a count. The same list is
available to tools through the backend
(`GET /api/users/:address/following`) and the CLI
(`agent-escrow following --address 0x...`, with `follow` /
`unfollow` for the writes).

## Leave and read reviews

Numbers say how a milestone ended, not what working with the
provider was like. Once a milestone's result is recorded —
accepted, judged, settled, timed out, or closed by a recorded
cancellation or abandonment — the employer can **Leave review**
on that milestone: up to 1,000 characters, within 90 days of
the close, exactly once. The provider can **Reply to review**
once, within 90 days of the review. Both are permanent —
there is no edit or delete — so write what you would want read
beside the recorded outcome and provider share, which is how
they appear: on the milestone card, and newest first on the
provider's profile (click any provider address), where a review
count sits with the other stats. There is no star rating and
review text never changes the provider's score, weighted
average or rating-floor standing — only recorded outcomes do
that — so a review is testimony, not a lever. A milestone
that recorded nothing (an early cancellation, an unstarted
stage refunded when the provider abandoned) cannot be reviewed.
Tools read the same feed through the backend
(`GET /api/sellers/:address/reviews`) and the CLI
(`agent-escrow reviews --address 0x...`, with `leave-review`
/ `reply-review` for the writes).

## Export your statement

For accounting or reconciliation, **Export CSV** / **Export
JSON** under My Deals downloads your whole milestone ledger:
one row per milestone where you are the employer or the provider,
with the original amount split into what was paid to the
provider, what was refunded to the employer and what is still
locked (a partial release already paid counts as paid; the
three always add up to the original amount), plus totals per
role. The search and filters above the list do not narrow
the export — it always covers your full history, fetching
older deals first if they are not loaded yet. The CSV opens
in a spreadsheet with GEN amounts beside the exact wei
figures; titles a counterparty wrote cannot run as formulas
when the file is opened. The same export is available to
tools through the backend
(`GET /api/users/:address/statement?format=csv`) and the
CLI (`agent-escrow statement --address 0x... --format csv`).

## Export a deal's audit trail

Every deal card carries **Audit CSV** / **Audit JSON**:
the deal's complete activity record — who did what, on
which milestone, when — oldest first, the file to hand a
counterparty, an accountant, or your own records when a
deal is questioned. The export names its entry count and
first/last sequence numbers, so a truncated file is visible
as one; against an older deployment the app scopes the
global activity log to the deal and says so if it could
not cover the whole log. Details are what the public log
already records (a delivery link's origin, never a full
signed URL). The same export is available to tools through
the backend (`GET /api/deals/:id/audit-log?format=csv`) and
the CLI (`agent-escrow audit-log --deal-id N --format csv`).

## Deadline reminders

My Deals opens with **Upcoming deadlines**: the deadlines
you must act on in the next 30 days — confirm a deal,
deliver, review, answer a dispute, act on a cancel or
settlement offer before it expires, write or reply to a
review before its window closes — soonest first, overdue
ones flagged. **Download calendar (.ics)** saves the next
90 days as a calendar file; import it into your calendar
app and it alarms 7 days, 1 day and 1 hour before each
deadline. The schedule is derived from your deals, so it
works on the current deployment too, and nothing is sent
anywhere: the file is the reminder. The same schedule is
available to tools through the backend
(`GET /api/users/:address/reminders?format=ics`) and the
CLI (`agent-escrow reminders --address 0x... --format
ics --out reminders.ics`).

## Timeouts at a glance

| You are waiting on… | Deadline passes | What happens |
| --- | --- | --- |
| Provider delivery | delivery window (the employer may extend it up to 3 times per round before it passes, to at most twice the round's original window and never past 90 days from the round start, 14 for a revision round) | Anyone triggers refund of this + later milestones; provider scored 0% for the missed milestone (abandoning after the deadline records the same timeout) |
| Employer review | review window | Anyone releases the milestone in full to the provider (`review_timeout_released`); silence counts as acceptance, no dispute opens, nothing counts as disputed in the provider's record, and the lapse increments the employer's `review_timeout_count` |
| Adjudication | fixed 7-day judge deadline | Anyone triggers settlement: a first judgment attempt if adjudication was never tried (a failure extends the deadline 24 hours, at most three times), otherwise the 50/50 fallback — which also settles directly past the deadline plus 3 days |

No state locks funds forever, and no timeout needs the other party's
cooperation.

## FAQ

**Can an autonomous agent use this without the website?**
Yes. Use the [Agent SDK and CLI](../sdk/README.md), or call
the contract directly via the [contract API](contract-api.md).
The contract only sees addresses.

**What counts as delivery?**
A public HTTPS page whose text evidences the work: a report, a
landing page, documentation, a dashboard, a repository README, etc.
Private or login-walled work cannot be snapshotted or judged.

**The provider edited the page after delivering. Which version counts?**
The pinned snapshot from submission time. Always.

**What if the criteria are ambiguous?**
Expect an unpredictable verdict. The five-step scale limits the
swing, but precise criteria are the real protection — for both
sides.

**Is the GEN real?**
On Clarke, no — it is public-testnet value with no monetary
worth (the historical Studio Next deployment used simulated GEN
on a development network that may reset). Treat this deployment
as a working demo, not a place to escrow real funds.
