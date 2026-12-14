# Contributing

Thanks for your interest in Agent Escrow. This document explains how
to set up, what to check before submitting, and how changes are
reviewed.

## Ground rules

- Be respectful; the [Code of Conduct](CODE_OF_CONDUCT.md) applies
  in all project spaces.
- The contract custodies other people's money. Changes to
  `contracts/` get the strictest review: small, well-tested, and
  explained in terms of what happens to locked funds in every state.
- Never commit secrets: wallet files, private keys, `.env` files or
  API tokens. `.gitignore` covers the common cases, but check
  `git status` before every commit.
- Security issues go through [SECURITY.md](SECURITY.md), not public
  issues.

## Development setup

Requirements: Python 3.10+, plus Node >= 22.5 for the backend.
The frontend has no dependencies, but it does have a build step:
sources in `frontend/src/` assemble into the committed
single-file `frontend/index.html` (`make build`, which also
refreshes the identical root `index.html` copy; `make check`
verifies freshness of both). Edit the sources, never the
assembled files, and commit both rebuilt copies with your
change.

```bash
# Everything: contract simulation tests + backend tests
make test
# Frontend build freshness (tests + assembled file is current)
make check

# Contract simulation tests alone (offline, no network needed)
python3 tests/test_delivery_escrow.py

# Static check of the contract, if genvm-lint is installed
genvm-lint check contracts/delivery_escrow.py

# Backend tests (mock mode, in-memory database, no network)
cd backend && node --test
# Backend demo with mock data; add CORS_ORIGIN to allowlist the
# local frontend origin when running both together:
#   CORS_ORIGIN=http://localhost:8000,http://127.0.0.1:8000 \
#     DATA_SOURCE=mock npm start

# Frontend: rebuild after editing frontend/src/, then serve
make build
cd frontend && python3 -m http.server 8000
# open http://localhost:8000, connect OKX/MetaMask (Studio Next, chain 61997)
```

Test GEN for Studio Next comes from the Studio faucet at
<https://studio-dev.genlayer.com/> (`sim_fundAccount`) — not the
Clarke testnet faucet, which funds a different network.

## Making changes

1. Open an issue first for anything beyond a small fix, so the
   approach can be agreed before code is written. Use the issue
   templates.
2. Branch from `main`; keep each pull request to one logical change.
3. **Contract changes** must include simulation tests covering the
   new behaviour, including deadline/failure paths — not just the
   happy path. If a change alters the API, update
   `docs/contract-api.md` and the README table in the same PR.
4. **Frontend changes** edit `frontend/src/`, keep the
   assembled single-file property and both languages (English
   default, Chinese toggle): every new user-facing string needs
   both translations, and the rebuilt `frontend/index.html`
   plus root `index.html` copy (`make build`) are committed in
   the same PR.
5. **Backend changes** (`backend/`) must preserve the read-only
   rule: no keys, no signing, state rebuildable from chain views.
6. **Docs changes** are welcome on their own; keep addresses,
   limits and method signatures in sync with the contract source.
7. Update `CHANGELOG.md` under `[Unreleased]` for user-visible
   changes.

## Before you submit

- [ ] `python3 tests/test_delivery_escrow.py` passes
- [ ] `cd backend && node --test` passes (if you touched the
      backend)
- [ ] `make build` run and both `index.html` copies committed (if
      you touched `frontend/src/`); `make check` passes
- [ ] `genvm-lint check contracts/delivery_escrow.py` passes (if
      you touched the contract)
- [ ] Frontend loads and the changed flow works against Studio Next
      (if you touched the frontend)
- [ ] Docs/API tables updated for any interface change
- [ ] No secrets, wallet files or local evidence files in the diff
- [ ] PR description explains *why*, and for contract changes, what
      happens to funds in every affected state

CI runs the simulation tests, a frontend sanity check (including
build freshness), and the backend tests; a red CI blocks merging.

## Review process

Maintainers review for correctness first, then simplicity. Contract
PRs additionally need an explicit answer to: "can funds lock
forever, be released twice, or be taken by the wrong party under
this change?" Expect requests for extra tests on edge cases —
deadline boundaries, cancellation during pending delivery, judge
failure counting, milestone activation order.

Deployed contracts are immutable; merging a contract change does
not change the live deployment. Redeployments follow
[docs/deployment.md](docs/deployment.md) and are recorded in
`DEPLOYMENT.md`.

## License

By contributing, you agree that your contributions are licensed
under the [MIT License](LICENSE).
