<p align="center">
  <img src="./assets/banner.svg" alt="keyhelm — Zero-Dependency KVM/VNC Session Broker with Fenced Leases & MCP" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/Sysruna/keyhelm/actions/workflows/ci.yml"><img src="https://github.com/Sysruna/keyhelm/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/Sysruna/keyhelm/releases/tag/v0.2.2"><img src="https://img.shields.io/badge/Release-v0.2.2-6366f1?style=flat-square" alt="Release v0.2.2" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-3b82f6?style=flat-square" alt="Apache-2.0" /></a>
  <a href="./llms.txt"><img src="https://img.shields.io/badge/AI%20Index-llms.txt-22d3ee?style=flat-square" alt="llms.txt" /></a>
  <a href="https://www.sysruna.com/oss/keyhelm"><img src="https://img.shields.io/badge/Portal-sysruna.com%2Foss%2Fkeyhelm-0ea5e9?style=flat-square" alt="Portal" /></a>
</p>

# keyhelm

[Korean (`README.ko.md`)](./README.ko.md) · [Agent Spec (`llms.txt`)](./llms.txt) · [Full Context (`llms-full.txt`)](./llms-full.txt) · [Showcase](https://www.sysruna.com/oss/keyhelm)

> Zero-dependency Node.js KVM/VNC session broker with generation-fenced input leases, human takeover safety, RBAC, and stateless MCP `2026-07-28` routing.

`keyhelm` provides a single, browser- and agent-friendly control plane for terminals, desktops, VNC consoles, and external hardware video/HID bridges — keeping external copyleft KVM stacks strictly isolated across HTTP/WebSocket/RFB protocol boundaries.

## Key Architectural Guarantees

1. **Zero external npm dependencies**: Runtime code uses Node.js 22 built-in modules only. Enforced automatically by `node scripts/check_licenses.mjs`.
2. **Protocol-boundary license isolation**: External hardware bridges or VNC servers (e.g., PiKVM/ustreamer GPL-3.0, JetKVM/LibVNCServer GPL-2.0) communicate strictly over HTTP/WebSocket/RFB boundaries — never linked or vendored into the Apache-2.0 core. RustDesk/Teleport (AGPL-3.0) are excluded.
3. **4-Stage Safety Pipeline**:
   - **Zero-Trust Policy Engine** (`src/server/zero_trust_policy.mjs`): per-agent/tool RBAC, rate limits, and business-hour destructive-op guards.
   - **Generation Fencing** (`src/server/generation_fence.mjs`): pointer/key input actions require the latest `generation_id` from `remote_capture`; repaints trigger `SCREEN_CHANGED` rejection.
   - **MRTR Human Approval** (`src/server/mrtr_approval.mjs`): hard power operations (`off_hard`, `reset_hard`) require explicit operator approval.
   - **Human Takeover & Input Failsafe** (`src/server/human_takeover.mjs`, `src/server/input_failsafe.mjs`): operator input revokes agent leases immediately, and disconnects always emit all-zeros HID `releaseAll` packets.
4. **Stateless MCP `2026-07-28`**: No sticky `Mcp-Session-Id` handshake; routes via `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` headers with explicit `session_handle` tokens.

## Quickstart (Standalone)

```bash
# Node.js >= 20
KEYHELM_HOST=127.0.0.1 KEYHELM_PORT=8806 KEYHELM_DATA_DIR=/tmp/keyhelm-data node src/server/broker.mjs

# Docker (read-only rootfs, tmpfs /tmp)
docker build -t sysruna-keyhelm .
docker run --rm -p 127.0.0.1:8806:8806 --read-only --tmpfs /tmp --cap-drop ALL sysruna-keyhelm
```

## Endpoints

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/` | Built-in zero-dependency Web VNC console |
| `GET` | `/health` / `/ready` | Liveness & readiness probes (`service: "KeyHelm-Broker"`) |
| `GET` | `/.well-known/sysruna-service.json` | Service manifest & MCP tool catalog |
| `GET` | `/.well-known/oauth-protected-resource` | OAuth 2.1 protected resource metadata |
| `GET` | `/.well-known/oauth-authorization-server` | OAuth 2.1 authorization server metadata |
| `GET` | `/llms.txt` | Agent-readable service guide |
| `POST` | `/mcp` | Stateless MCP `2026-07-28` Streamable HTTP endpoint |
| `GET` | `/api/mcp/tools` | Tool catalog (`profile=viewer\|agent\|admin`) |
| `GET` / `POST` | `/api/nodes`, `/api/nodes/register` | Target node registration & capability negotiation |
| `GET` / `POST` | `/api/leases`, `/api/leases/acquire`, `/api/leases/heartbeat` | Exclusive control lease management |
| `GET` | `/api/adapters`, `/api/bridges`, `/api/audit`, `/api/fence` | Adapters, bridges, tamper-evident audit & fence state |
| `POST` | `/api/safety/takeover` | Human takeover request/activity/release control |

## Stateless MCP `2026-07-28` Usage

```bash
curl -fsS -X POST http://127.0.0.1:8806/mcp \
  -H 'Content-Type: application/json' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/list' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Integration with `Sysruna/ereon`

```bash
export KEYHELM_URL=http://127.0.0.1:8806
```

## Repository Layout

- `src/protocol/` — Binary framing, lossless tile codec, WebSocket relay
- `src/adapters/` — Unified contract & terminal/desktop/external bridge adapters
- `src/server/` — Broker HTTP/WS server, lease FSM, generation fence, MCP router, zero-trust policy, audit log, VNC proxy & store
- `src/web/` — Zero-build browser VNC console
- `scripts/check_licenses.mjs` — Zero-dependency & copyleft boundary gate
- `docs/ARCHITECTURE.md` — Concise English architecture overview (`docs/00..04` hold extended design notes)
- `tests/` — 206 Node.js unit & integration tests

## Verification

```bash
node --test tests/*.test.mjs
node scripts/check_licenses.mjs
python3 tools/verify_contracts.py
python3 tools/verify_license_zones.py
```

<!-- sysruna-ecosystem-v022 -->
## Sysruna Agent-Native Control Plane (31 Modular Repositories)

Every module in the **[Sysruna](https://github.com/Sysruna)** ecosystem is **100% standalone**, vendor-neutral, licensed under **Apache-2.0**, and shares **byte-pinned `v0.2.2` Draft 2020-12 JSON Schema contracts**, **RFC 9457 Problem Details**, and **stateless MCP `2026-07-28`**. Compose any subset independently or orchestrate **29 registered downstream services** behind [`Sysruna/ereon`](https://github.com/Sysruna/ereon) (`factscan` incubates Stage-1 inside `siftdex`).

- **Identity & Secrets**: [`ufq-id`](https://github.com/Sysruna/ufq-id) · [`safedok`](https://github.com/Sysruna/safedok) · [`sigpass`](https://github.com/Sysruna/sigpass)
- **Governance, Evaluation, Grants & Discovery**: [`rolemd`](https://github.com/Sysruna/rolemd) · [`vestmd`](https://github.com/Sysruna/vestmd) · [`agentapis`](https://github.com/Sysruna/agentapis) · [`toolskim`](https://github.com/Sysruna/toolskim) · [`gorigate`](https://github.com/Sysruna/gorigate) · [`spanproof`](https://github.com/Sysruna/spanproof) · [`seednow`](https://github.com/Sysruna/seednow) · [`factscan`](https://github.com/Sysruna/factscan)
- **Memory, Kinship & Routing**: [`memseal`](https://github.com/Sysruna/memseal) · [`wayve`](https://github.com/Sysruna/wayve) · [`fromfive`](https://github.com/Sysruna/fromfive) · [`folkdex`](https://github.com/Sysruna/folkdex)
- **Execution, Browser, Voice, KVM, Spatial & Alerts**: [`kaged`](https://github.com/Sysruna/kaged) · [`leowser`](https://github.com/Sysruna/leowser) · [`clearsip`](https://github.com/Sysruna/clearsip) · [`knokup`](https://github.com/Sysruna/knokup) · [`brefin`](https://github.com/Sysruna/brefin) · [`cellvane`](https://github.com/Sysruna/cellvane) · [`siftdex`](https://github.com/Sysruna/siftdex) · [`keyhelm`](https://github.com/Sysruna/keyhelm) · [`tiltmo`](https://github.com/Sysruna/tiltmo)
- **Orchestration, Stage, Intents, Intake & Settlement**: [`ereon`](https://github.com/Sysruna/ereon) · [`syncdok`](https://github.com/Sysruna/syncdok) · [`relaypad`](https://github.com/Sysruna/relaypad) · [`vroker`](https://github.com/Sysruna/vroker) · [`mimeroom`](https://github.com/Sysruna/mimeroom) · [`podtap`](https://github.com/Sysruna/podtap) · [`askbay`](https://github.com/Sysruna/askbay)

Indexes: [Portal (`www.sysruna.com/oss`)](https://www.sysruna.com/oss) · [Org Profile](https://github.com/Sysruna) · [OSS Benchmarks](https://github.com/Sysruna/.github/blob/main/docs/OSS_BENCHMARKS.md) · [`llms.txt`](https://www.sysruna.com/llms.txt) · [`llms-full.txt`](https://www.sysruna.com/llms-full.txt)
<!-- /sysruna-ecosystem-v022 -->
