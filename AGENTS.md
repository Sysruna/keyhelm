# AGENTS.md — KeyHelm

## Purpose
KeyHelm is a zero-dependency Node.js KVM/VNC session broker with fenced input leases, human takeover safety, RBAC, and MCP routing. It runs standalone or behind `Sysruna/ereon` on port `8806`.

## Commands
- Test suite: `node --test tests/*.test.mjs`
- License gate: `node scripts/check_licenses.mjs`
- Contracts check: `python3 tools/verify_contracts.py`
- License zone check: `python3 tools/verify_license_zones.py`
- Start broker: `KEYHELM_HOST=127.0.0.1 KEYHELM_PORT=8806 node src/server/broker.mjs`

## Boundaries & Invariants
1. **Zero external npm dependencies**: Keep runtime code pure Node.js built-ins only.
2. **Protocol-boundary isolation**: Do not vendor, link, or copy GPL/AGPL code (PiKVM, JetKVM, LibVNCServer, RustDesk, Teleport). Communicate strictly via HTTP/WebSocket APIs.
3. **Immutable shared contracts**: Never modify files under `schemas/contracts/` (`0.2.2`).
4. **Lease safety**: Input packets require a valid active fencing token from `LeaseManager`. Disconnects must always invoke `failsafe.releaseAll(...)`.
5. **DCO & Privacy**: Sign commits with `-s`. Never commit private LAN IPs, host paths, or credentials.

## Endpoints
- `GET /health`, `GET /ready`
- `GET /.well-known/sysruna-service.json`
- `GET /.well-known/oauth-protected-resource`
- `GET /llms.txt`
- `GET /api/nodes`, `POST /api/nodes/register`
- `GET /api/leases`, `POST /api/leases/acquire`, `POST /api/leases/heartbeat`
- `GET /api/sessions`, `/api/adapters`, `/api/bridges`, `/mcp` (`MCP-Protocol-Version: 2026-07-28`, `Mcp-Method`, `Mcp-Name`) and `GET /api/mcp/tools`
