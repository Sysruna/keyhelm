# 01. 초저지연 전송 프로토콜, 60Hz 미디어 엔진 및 입력 계층 설계

## 1. 전송 계층 설계 (Transport Layer)

패킷 유실로 인한 Head-of-Line(HoL) Blocking을 차단하기 위해 **비신뢰 데이터그램**과 **신뢰성 스트림**을 분리한다.

- **우선순위 프로토콜**: `WebTransport` (HTTP/3 기반) 또는 `WebRTC DataChannel`
- **폴백(Fallback)**: 방화벽/프록시 제한 환경에서는 `WebSocket` 바이너리 프레이밍으로 자동 전환
- **채널 분리 구조**:
  - `Unordered Datagram (maxRetransmits: 0)`: 실시간 비디오 프레임, 오디오(Opus). 유실 시 재전송 대기 없이 폐기하고 최신 프레임으로 즉시 갱신.
  - `Reliable Ordered Stream`: 키보드/마우스 입력, Lease 락 제어, 클립보드, 파일 전송, 정지 시 무손실 타일 패치, 텔레메트리 피드백.

### 1.1 바이너리 패킷 공통 헤더 (16 Bytes)

| 오프셋 | 크기 | 필드명 | 설명 |
| --- | --- | --- | --- |
| `0` | 1B | `version` | 프로토콜 버전 (`0x01`) |
| `1` | 1B | `msg_type` | `0x01`: Video, `0x02`: Audio, `0x03`: LosslessTile, `0x10`: Input, `0x20`: Lock, `0x30`: Telemetry |
| `2` | 2B | `flags` | 키프레임 여부, 압축 방식(H.264/AV1/QOI/WebP), 슬라이스 여부 |
| `4` | 4B | `seq_no` | 단조 증가 시퀀스 번호 (순서 정렬 및 유실률 계산용) |
| `8` | 8B | `pts_us` | 송신 측 단조 시계(`CLOCK_MONOTONIC`) 기준 마이크로초 타임스탬프 (A/V 동기화) |

---

## 2. 60Hz 적응형 듀얼 모드 (Adaptive Dual-Mode)

영상 재생의 부드러움(60Hz)과 코딩/문서 작업의 1px 텍스트 선명도를 동시에 달성한다.

1. **동적 스트리밍 모드 (Dynamic Video Mode)**
   - 화면 변경 면적(`Dirty Ratio`)이 임계치(예: 35%)를 초과하거나 연속 모션이 감지되면 즉시 전환.
   - 하드웨어 인코더 `zerolatency` 프로파일, B-프레임 비활성(`bf=0`), `Intra-Refresh` 적용으로 16.6ms 프레임 예산 내 인코딩 완료.
2. **정지 무손실 보정 모드 (Build-to-Lossless Mode)**
   - 화면 변화가 멈춘 뒤 80~120ms(Dwell Time) 경과 시, 변경 블록(`Dirty Rect`)을 해시 비교해 `QOI` 또는 `WebP` 무손실 타일로 1회 덮어씌워 4:2:0 색번짐 제거.
3. **스크롤/창 이동 벡터화 (`CopyRect`)**
   - 픽셀 재전송 대신 기존 영역의 좌표 이동 명령과 신규 노출 띠만 전송해 대역폭을 절감한다.

---

## 3. 폐루프 리소스 거버너 (4-Tier Adaptive Governor)

매 100~200ms마다 네트워크(`RTT`, `Jitter`, `Loss %`, `Send Queue`), 송신 연산(인코딩 지연 ms, CPU/GPU 점유율), 브라우저 수신(`Decode Queue Depth`, `rAF` 드롭률) 지표를 수집해 티어를 자동 전환한다.

| 티어 | 진입 조건 | 스트림 전략 | 목표 해상도/FPS | 보정 정책 |
| --- | --- | --- | --- | --- |
| **Tier 0: Ultra-Sync** | RTT < 10ms, Loss < 0.1%, 인코딩 < 6ms | HW 초저지연 스트림 + Datagram | 네이티브 / 60Hz+ | 정지 80ms 후 무손실 타일 |
| **Tier 1: Balanced** | RTT 10~40ms 또는 SW 인코딩 환경 | Dirty Rect 크롭 + CopyRect 우선 | 네이티브 / 30~60Hz | 변경 텍스트 영역 선별 패치 |
| **Tier 2: Constrained** | 인코딩 > 12ms 또는 Loss > 1% | QP 상향 + 4:2:0 강제 | 720p~1080p / 30Hz | 활성 마우스 반경(ROI)만 보정 |
| **Tier 3: Survival** | RTT > 150ms 또는 Loss > 5% | 스트림 중지 → 키프레임+델타 폴링 | 5~15Hz / 저비트 | 텍스트 가독성 최우선 |

- **비대칭 히스테리시스**: 부하·유실 감지 시 즉시(1~2프레임 내) 하향하고, 복구 시 3~5초 연속 안정 확인 후 단계적 상향해 진동(Oscillation)을 방지한다.
- **품질 양보 우선순위**: `입력 제어권·로컬 커서(절대 사수) > FPS > 해상도 > 무손실 보정 빈도`

---

## 4. 브라우저 렌더링 및 네이티브급 입력 계층

### 4.1 Zero-Copy 브라우저 렌더링 파이프라인
- **Dedicated Web Worker**: 패킷 수신, 조립, 디코딩, 캔버스 합성을 메인 스레드에서 완전 격리.
- **WebCodecs (`VideoDecoder`)**: `hardwareAcceleration: "prefer-hardware"`, `optimizeForLatency: true` 적용.
- **OffscreenCanvas (`WebGL2` / `WebGPU`)**: 디코딩된 `VideoFrame`을 GPU 텍스처로 직결해 합성하며, 디코더 큐에 프레임이 2개 이상 쌓이면 구형 프레임을 즉시 `.close()` 폐기(`Frame-Catching`).

### 4.2 입력 감각 및 안전장치
- **시스템 단축키 캡처**: `Fullscreen API` + `Keyboard Lock API` (`navigator.keyboard.lock()`)로 `Alt+Tab`, `Ctrl+W`, `Win` 키까지 원격 전달(비전체화면용 가상 특수키 플로팅 툴바 병행).
- **마우스 가속 제거**: `Pointer Lock API` (`unadjustedMovement: true`)로 원시 상대 이동량 전달.
- **로컬 커서 분리**: 커서 비트맵과 핫스팟만 별도 수신해 브라우저 네이티브 커서로 렌더링(체감 지연 0ms).
- **물리 스캔코드 & 한글 IME**: `KeyboardEvent.code` 물리 키 매핑과 `compositionstart/end` 조합 텍스트 전송 병행.
- **키 릴리스 안전장치 (Key-Release Failsafe)**: 연결 단절, 포커스 이탈(`blur`), Lease 만료 시 눌려 있던 모든 키/버튼에 대해 자동 `KeyUp` / `0x00` 클리어 패킷을 실행해 키 고착을 0건으로 유지한다.
