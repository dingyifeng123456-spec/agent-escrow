## What and why

<!-- What this changes and why. Link the issue it addresses: Closes #… -->

## Component

- [ ] Contract (`contracts/`)
- [ ] Frontend (`frontend/`)
- [ ] Backend (`backend/`)
- [ ] SDK / CLI (`sdk/`)
- [ ] Docs / repo tooling only

## Funds-safety check (contract changes)

<!-- For every affected state: can funds lock forever, be released
     twice, or go to the wrong party? How do deadlines, cancellation
     and the judge fallback behave under this change?
     Write "N/A — no contract change" if it does not apply. -->

## Checklist

- [ ] `python3 tests/test_delivery_escrow.py` passes
- [ ] New contract behaviour has simulation tests, including
      deadline/failure paths
- [ ] `genvm-lint check contracts/delivery_escrow.py` passes
      (contract changes)
- [ ] Frontend flow verified against Studio Next, both languages
      updated (frontend changes)
- [ ] Backend stays read-only: no keys, no signing, rebuildable
      from chain (backend changes)
- [ ] Docs / API tables updated for interface changes
- [ ] `CHANGELOG.md` updated under `[Unreleased]` for user-visible
      changes
- [ ] No secrets, wallet files, `.env` or local evidence files in
      the diff
