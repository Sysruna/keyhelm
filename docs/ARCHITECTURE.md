# KeyHelm Architecture Overview

This English summary mirrors the extended design specifications under `docs/00..04`.

## 1. Plane Separation
- **Control Plane (`src/server/broker.mjs`, `mcp_router.mjs`)**: Handles node registration, capability negotiation (`min()` across node, browser, and plan limits), lease acquisition/heartbeat/revocation, RBAC, and stateless MCP `2026-07-28` routing.
- **Media & Input Relay Plane (`src/protocol/`, `src/server/vnc_proxy.mjs`)**: Binary framing over WebSocket with lossless tile scheduling and server-side view-only enforcement.
- **Safety Plane (`generation_fence.mjs`, `human_takeover.mjs`, `mrtr_approval.mjs`, `input_failsafe.mjs`)**: Enforces monotonic `generation_id` screen checks, human takeover priority, operator approval for destructive power operations, and all-zeros HID release on disconnect.
- **Audit Plane (`audit_log.mjs`)**: Records append-only structured events aligned with OpenTelemetry span attributes.

## 2. Universal Adapter Contract
All targets normalize through `src/adapters/unified_contract.mjs`:
- `terminal`: PTY/SSH text grid consoles
- `desktop`: Framebuffer/VNC/desktop capture nodes
- `external_bridge`: Outbound-connecting external video/HID bridge appliances (e.g., PiKVM/JetKVM-class devices over HTTP/WS/RFB)

## 3. License & Supply-Chain Boundary
`scripts/check_licenses.mjs` fails CI if any external npm dependency is imported, any forbidden copyleft package (GPL/AGPL) is referenced as a link target, or any copyleft license header enters the repository.

## 4. Environment Configuration
| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `KEYHELM_HOST` | `127.0.0.1` | Bind interface |
| `KEYHELM_PORT` | `8806` | HTTP/WS port (`PORT` supported as fallback) |
| `KEYHELM_DATA_DIR` | OS default | Persistence directory for mode `0600` VNC profiles & wall layouts |
