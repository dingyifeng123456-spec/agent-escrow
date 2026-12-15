# Agent Escrow — one-command entry points.
#
#   make test          contract simulation tests + backend tests
#                      + SDK/CLI tests + frontend unit tests
#                      (helpers pure functions, i18n consistency)
#   make build         assemble frontend/index.html from frontend/src/
#                      and refresh the identical root index.html copy
#   make check         tests + frontend freshness (incl. root copy)
#                      + deployment-script syntax and dry-runs
#
# No installs needed: the contract suite is plain Python, the
# frontend build is plain Python, and the backend tests run on
# Node's built-in test runner (Node >= 22.5 for node:sqlite).
# The script dry-runs send nothing and need no keys or network.

.PHONY: test build check contract-test backend-test sdk-test frontend-test frontend-check scripts-check

test: contract-test backend-test sdk-test frontend-test

contract-test:
	python3 tests/test_delivery_escrow.py

backend-test:
	cd backend && node --disable-warning=ExperimentalWarning --test "test/*.test.js"

sdk-test:
	cd sdk && npm run --silent check && node --test "test/*.test.js"
	node sdk/bin/agent-escrow.js create \
		--seller 0x1111111111111111111111111111111111111111 \
		--title "Dry run" --criteria "Plan only" \
		--amount-gen 0.1 --dry-run >/dev/null
	@echo "sdk/cli: syntax, tests and dry-run OK"

frontend-test:
	cd frontend && node --test "test/*.test.js"
	@echo "frontend: helpers + i18n tests OK"

build:
	python3 frontend/build.py
	cp frontend/index.html index.html

frontend-check:
	python3 frontend/build.py --check
	@if ! cmp -s index.html frontend/index.html; then \
		echo "index.html and frontend/index.html differ."; \
		echo "Run: make build"; \
		exit 1; \
	fi
	@echo "index.html copies are identical"

scripts-check:
	cd scripts && npm run --silent check
	node scripts/deploy.mjs --dry-run >/dev/null
	node scripts/deploy-clarke.mjs --dry-run >/dev/null
	node scripts/smoke.mjs --dry-run \
		--contract-address 0x0000000000000000000000000000000000000001 >/dev/null
	node scripts/update-address.mjs \
		--address 0x0000000000000000000000000000000000000001 >/dev/null
	@echo "deployment scripts: syntax and dry-runs OK"

check: test frontend-check scripts-check
