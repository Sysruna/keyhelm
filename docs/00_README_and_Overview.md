# 00. KeyHelm 개요 및 마스터 아키텍처

- **서비스명**: KeyHelm (에테르KVM)
- **슬로건**: Zero-Install, Native-Feel, Universal KVM in Your Browser
- **목적**: 특정 하드웨어나 운영체제에 종속되지 않고, 터미널·데스크톱·외부 영상/입력 브릿지(`pi-kvm` / `External Video/HID Bridge` 등) 모든 제어 대상을 브라우저 단일 진입점으로 통합하는 서버 중심 초저지연·다중 접속·유료화 대응 소프트웨어 KVM 설계 기준서.

---

## 1. 핵심 설계 철학

1. **장치·OS 비종속성 (Target-Agnostic)**
   - 제어 대상을 특정 기기나 OS로 고정하지 않고 추상화된 **타깃 노드(Target Node)** 로 모델링한다.
   - 모든 노드는 표준 `NodeAdapter` 인터페이스를 통해 자신의 능력치(`Capability`: 해상도, FPS, 코덱, 입력 방식, 물리 모드 지원 여부 등)를 동적으로 선언·협상한다.
2. **서버 구동 + 엣지 클라이언트 구조 (Server-Driven & Edge Client)**
   - **KeyHelm 서버**가 인증·테넌트·세션 브로커·Lease 락·릴레이·감사 로그를 총괄한다.
   - `pi4`(`External Video/HID Bridge`)를 포함한 각 호스트/게이트웨이는 서버로 아웃바운드 연결을 맺는 **클라이언트(Target Node Agent)** 로 동작한다.
3. **로컬·직결 최우선 (Local-First & Hybrid Relay)**
   - LAN/VPN/P2P 직결 가능 구간은 중계 서버 없이 연결해 15~25ms급 초저지연을 달성한다.
   - NAT/방화벽 우회가 필요한 외부 구간만 경량 릴레이를 사용하며, 릴레이 트래픽을 과금·쿼터 기준으로 삼는다.
4. **Control Plane과 Data Plane의 완전 분리**
   - **Control Plane**: 인증, 테넌트, 권한, Lease 락, Capability 협상, 사용량 미터링.
   - **Data Plane**: 실시간 비디오·오디오 데이터그램과 입력·클립보드·무손실 타일 스트림.
5. **인간·자동화 에이전트 공존 및 오픈코어 유료화**
   - 단일 제어자(`Controller`), 다중 관전자(`Viewer`), 유동적으로 투입되는 자동화 에이전트(`Observer`/`Executor`)가 동일 Lease 락 아래 충돌 없이 협업한다.

---

## 2. 문서 구성 (`docs/KeyHelm/`)

| 파일 | 내용 |
| --- | --- |
| `00_README_and_Overview.md` | 서비스 비전, 아키텍처 개요, 서버-클라이언트 관계, 오픈소스/유료 경계 |
| `01_Protocol_and_Media_Engine.md` | WebTransport/WebRTC/WS 전송, 16B 헤더, 60Hz 적응형 듀얼 모드, 4단계 거버너, 입력 엔진 |
| `02_Universal_Adapter_and_PiKVM_Integration.md` | `NodeAdapter` 규격, Capability 협상, `pi-kvm`/`External Video/HID Bridge` 클라이언트 연계 설계 |
| `03_MultiTenant_Lease_and_Billing.md` | 다중 접속 RBAC, Lease 상태머신, PostgreSQL 스키마, Free/Pro/Team 과금 및 소프트 스로틀 |
| `04_Development_Roadmap_and_WBS.md` | Phase 1~5 모듈형 WBS, 정량 DoD, 주기적 자동 개발(modular CI + automated checks) 운영 기준 |

---

## 3. 전체 시스템 개념도

```text
+---------------------------------------------------------------------------------+
| 브라우저 클라이언트 (무설치 단일 진입점)                                         |
| [Web Worker] WebCodecs 하드웨어 디코더 + OffscreenCanvas(WebGL2/WebGPU) 60Hz   |
| [Main Thread] Keyboard/Pointer Lock + 로컬 커서 오버레이 + 락/관전 제어 UI     |
+----------------------------------------+----------------------------------------+
                                         | 비신뢰 데이터그램 (실시간 미디어)
                                         + 신뢰성 스트림 (입력·락·클립보드·폴백)
                                         v
+---------------------------------------------------------------------------------+
| KeyHelm 서버 (Control & Relay Plane)                                          |
| * 세션 브로커: JWT 인증, 동시 접속 한도, Controller/Viewer & Agent Lease 락    |
| * 상태/과금 DB: 테넌트, 노드 등록/Capability, 구독 플랜, 릴레이 사용량 원장     |
| * 릴레이 계층: 직결 불가 구간만 우회 (직결 우선 / 쿼터·소프트 스로틀)           |
+----------------------------------------+----------------------------------------+
                                         | 표준화된 통합 노드 어댑터 (아웃바운드 연결)
         +-------------------------------+-------------------------------+
         v                               v                               v
+-------------------+         +---------------------+         +-------------------------+
| Terminal/Session  |         | Desktop/Display     |         | External Video/HID      |
| * PTY / SSH 콘솔  |         | * DXGI / PipeWire   |         |   Bridge Client (pi4 등)|
| * UTF-8 / ANSI    |         | * VNC / RDP 래핑    |         | * HDMI 캡처 + USB HID   |
+-------------------+         +---------------------+         | * Live-Pass / Air-Work  |
                                                              +-------------------------+
```

---

## 4. 오픈소스 코어 vs 유료화 경계

| 영역 | 오픈소스 코어 (Free / Self-Hosted) | 유료 레이어 (Pro / Team / Enterprise) |
| --- | --- | --- |
| 전송 및 렌더링 | WebTransport/WebRTC 직결, WebCodecs 60Hz, 로컬 커서 | 관리형 글로벌 릴레이 노드, 대용량 월간 릴레이 트래픽 |
| 화질 및 모드 | 기본 적응형 스트림, 단일 세션 제어 | 무손실 보정 우선권, 멀티 모니터/고해상도 프로파일 |
| 다중 접속 및 협업 | 단일 제어자 + 소수 관전자 | 다중 동시 세션 풀, 무제한 관전, 팀 RBAC 및 제어권 위임 |
| 보안 및 감사 | 토큰 인증, 키 릴리스 안전장치 | SSO/SAML, 세션 녹화, 감사 로그, 에이전트 정책 통제 |
