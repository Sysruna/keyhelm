![keyhelm banner](assets/banner.svg)

# KeyHelm

Target-Agnostic, Zero-Install, 60Hz Browser Software KVM.

## Structure
- `docs/` — Architecture, Protocol, Universal Adapter (`pi-kvm` / `External Video/HID Bridge`), Multi-Tenant Lease & Billing, WBS
- `src/protocol/framing.mjs` — 16-byte binary packet header (`version`, `msg_type`, `flags`, `seq_no`, `pts_us`)
- `src/server/broker.mjs` — Control & Data Plane server (HTTP + Binary Framing)
- `src/server/vnc_store.mjs` / `vnc_proxy.mjs` / `vnc_des.mjs` — VNC 연결 프로필·레이아웃 저장, RFB WebSocket 프록시(서버 측 VNC DES 인증, 뷰온리 필터)
- `src/adapters/unified_contract.mjs` — Unified Adapter Contract v1 (6 RPC + error codes + legacy adapter mapping)
- `src/server/mcp_router.mjs` / `mcp_api.mjs` — MCP 2026-07-28 stateless router (`/mcp`), explicit `session_handle`, Tool Packs, tasks, subscriptions
- `src/server/generation_fence.mjs` — safety invariant 2: Generation & Repaint Fence (`SCREEN_CHANGED`)
- `src/server/mrtr_approval.mjs` / `safe_write.mjs` — safety invariant 3: MRTR approval gate + safe config write
- `src/server/input_sequencer.mjs` / `human_takeover.mjs` — safety invariant 4: InputSequencer + Human Takeover
- `src/server/audit_log.mjs` — Plane 4 immutable audit (sha256 hash chain, WORM stub, recording metadata, OTel attributes)
- `src/server/zero_trust_policy.mjs` — Dual-Principal ABAC, policy DSL draft, SPIFFE/Vault/Boundary mocks, OAuth metadata
- `src/server/usage_metering.mjs` + `db/migrations/` — P5-01 RLS schema, idempotent `usage_ledger`, Free/Pro/Team soft throttle
- `scripts/check_licenses.mjs` — license/SBOM gate (MIT/Apache-2.0 only, copyleft blocked)
- `src/web/` — Browser client: VNC 관제 콘솔(`app.js`, `rfb_client.js` 순수 JS RFB 클라이언트) + 레거시 노드 콘솔 자산(`worker.js`, `protocol.js`, `input_capture.js`)
- `tests/` — Automated unit & contract tests (`./verify_all.sh`)

## VNC 관제 콘솔 (실사용 기능, 2026-12-28)

`src/web/index.html` + `src/web/app.js` + `src/web/rfb_client.js` — 외부 CDN·npm 의존 없이 내부망에서 동작하는 순수 JS RFB 클라이언트 기반 VNC 관제 화면.

- **연결 프로필 관리**: `GET/POST /api/connections`, `GET/PUT/PATCH/DELETE /api/connections/:id` — `name`, `protocol`(`vnc`), `host`, `port`(기본 5900), `password`(선택), `viewOnly`(기본 true), `group`, `note`. 저장소는 저장소 밖 `~/keyhelm-run/data/connections.json`(디렉터리 0700, 파일 0600). `GET` 응답에는 평문 암호를 절대 싣지 않고 `hasPassword`만 반환하며, 수정 시 암호를 비워두면 기존 암호 유지·새로 입력하면 교체·`clearPassword: true`로 삭제.
- **VNC 프록시**: `ws://<host>:8787/api/vnc-proxy?id=<connectionId>&viewOnly=0|1` (`connectionId` 별칭 지원). 서버(`src/server/vnc_proxy.mjs`)가 대상 VNC 서버와 실제 RFB 3.3/3.7/3.8 핸드셰이크와 VNC DES 인증(`src/server/vnc_des.mjs`, 순수 JS)을 대신 처리하므로 암호가 브라우저로 나가지 않는다. 브라우저에는 표준 RFB 3.8 SecurityType None 세션으로 보인다.
- **뷰온리 이중 차단(Strict Read-Only)**: 브라우저(`RfbClient`, `setViewOnly`)가 KeyEvent/PointerEvent/ClientCutText 전송을 멈추고, 같은 WebSocket의 텍스트 제어 메시지 `{"type":"view_only","viewOnly":true|false}`로 서버 프록시에 즉시 반영된다. 뷰온리 중 프록시를 통과할 수 있는 RFB 클라이언트 메시지는 **SetPixelFormat(0)·SetEncodings(2)·FramebufferUpdateRequest(3)뿐**이며 KeyEvent(4)·PointerEvent(5)·ClientCutText(6)를 포함한 그 밖의 메시지(SetDesktopSize(251) 등)와 해석 불가 메시지는 모두 드롭된다(fail-closed). 읽기 전용으로 전환할 때 눌려 있던 키·마우스 버튼은 업스트림으로 자동 해제된다.
- **관제 월(Control-Room Wall)**: 프리셋 `1×1`·`2×2`·`3×3`·`자유 배치(Free)`. 자유 배치에서 타일 제목줄 드래그 이동, 모서리 핸들로 가로·세로 리사이즈, 타일 최대화(더블클릭)/복원, 타일 닫기. 레이아웃은 `localStorage`와 `GET/PUT /api/layouts`(`~/keyhelm-run/data/layouts.json`, 0600)에 함께 저장된다.
- **프로토콜 범위·호환성**: 브라우저 클라이언트는 32bpp little-endian true-colour로 `SetPixelFormat`을 요청하고 Raw(0)·CopyRect(1) 인코딩을 디코드한다(그 외 서버 인코딩은 광고하지 않으며, 오면 오류 처리). 증분 갱신을 누적하며 60초마다 non-incremental 전체 갱신을 요청해 잔상을 방지하고, 연결이 끊기면 1→2→4→8→10초 백오프로 자동 재연결한다. 프로토콜 필드는 추후 확장용으로 열려 있고 현재는 `vnc`만 동작한다.
- **보안 경계**: HTTP 평문·인증 없는 LAN 전용 콘솔이다. 인터넷/공인망에 노출하지 말 것. 런타임 데이터(`data/`)는 절대 커밋하지 않는다(`.gitignore`).

## Links
- Repository: https://github.com/Sysruna/keyhelm
- Portal: https://www.sysruna.com/oss/keyhelm
- Agent Guide: `llms.txt` / `AGENTS.md`
- License: Apache-2.0 (`LICENSE`, `NOTICE`)
