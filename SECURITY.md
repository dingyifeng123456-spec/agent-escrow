# Security policy

## Scope and status

Agent Escrow is **unaudited** software. The live deployment runs on
GenLayer Studio Next (chain 61997), a development network with
simulated GEN that may reset; it is a working demo, not a place to
escrow real value. Do not use this code to custody funds you cannot
afford to lose.

In scope for reports:

- `contracts/delivery_escrow.py` — anything that could lock funds
  forever, release them twice, pay the wrong party, bypass
  deadlines/cancellation rules, or forge/manipulate evidence
  snapshots and verdicts.
- `frontend/index.html` — anything that could make a user sign a
  transaction different from what the UI shows, or leak wallet data.
- `backend/` (when present) — it is read-only by design; any path
  that lets it sign, custody keys, or serve forged deal state as
  authoritative is a security bug.

Out of scope: the GenLayer network/validators themselves, wallet
software, and the contents of third-party delivery pages.

## Reporting a vulnerability

Please report privately — do **not** open a public issue for a
security problem.

1. Use GitHub's private vulnerability reporting for this repository
   (Security tab → "Report a vulnerability") if it is enabled.
2. Otherwise, contact the maintainer through the repository owner's
   GitHub profile and ask for a private channel before sending
   details.

Include: affected component and version/commit, a description of
the issue, steps or a proof of concept to reproduce it (a failing
simulation test in `tests/` style is ideal), and the impact on
escrowed funds or users.

## What to expect

- Acknowledgement as soon as the maintainer sees the report.
- An assessment of severity and affected deployments, shared with
  the reporter.
- Fixes land in the repository first; because deployed contracts
  are immutable, a contract fix means a new deployment. The new
  address and the reason for superseding the old one are recorded
  in `DEPLOYMENT.md`, and users are told to stop creating deals on
  the old contract while existing deals settle via their deadline
  paths.
- Credit in the changelog/release notes for reporters who want it.

## Safe-use reminders for users

- Verify the contract address against `DEPLOYMENT.md` before
  sending value; look-alike addresses are a common scam.
- Everything written to a deal (title, criteria, URL, notes) is
  public on-chain. Never include secrets or personal data.
- Write precise acceptance criteria; vague criteria are the most
  common cause of disputed outcomes, and adjudication judges the
  pinned evidence snapshot, not later edits.
- The 50/50 judge-failure fallback is a floor against locked funds,
  not a verdict. Price that risk into large deals, and prefer
  milestones so only one stage is ever at stake.
