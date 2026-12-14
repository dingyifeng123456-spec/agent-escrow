# Legacy Python backend (archived)

This directory holds the original Python implementation of the
Agent Escrow backend. It is **archived and unsupported**:

- The supported backend is the Node service in `backend/src/`
  (entry point `backend/src/index.js`); see `../README.md`.
- This code receives no fixes, is not exercised by CI, and must
  not be deployed. Its REST API differs from the Node service
  (for example `/api/open-deals`, `/api/events`, `POST /api/refresh`
  exist only here).
- It is kept only as a reference, including the dependency-free
  calldata encoder/decoder in `src/calldata.py`.

Nothing in the supported backend, the frontend, or CI imports
from this directory.
