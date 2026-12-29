# 02. 범용 타깃 노드 어댑터 및 `pi-kvm`(`External Video/HID Bridge`) 연계 규격

## 1. 타깃 노드 추상화 원칙

KeyHelm은 제어 대상의 물리적 형태나 운영체제를 가정하지 않는다. 모든 제어 대상은 표준 어댑터 인터페이스(`NodeAdapter`)를 구현하는 독립 노드로 취급되며, **KeyHelm 서버**로 아웃바운드 연결을 맺는 **클라이언트(Edge Agent)** 역할을 수행한다.

---

## 2. 어댑터 3대 계열 (Adapter Families)

| 어댑터 계열 | 제어 방식 | 미디어 스트림 유형 | 주요 활용 시나리오 |
| --- | --- | --- | --- |
| **1. Terminal / Session** | PTY, 원격 셸, 직렬 콘솔 | UTF-8 텍스트/ANSI 스트림 (`xterm.js`) | 초저대역폭 서버 관리, CLI 자동화 |
| **2. Desktop / Display** | OS 컴포지터, 가상 프레임버퍼, 기존 원격 프로토콜 래핑 | 적응형 듀얼 모드 (H.264/AV1 + 무손실 타일) | 일반 데스크톱, 클라우드 VM, 개발 환경 |
| **3. External Video / HID Bridge** | 외부 영상 캡처 + 외부 HID 신호 주입기 (`pi-kvm` / `External Video/HID Bridge`) | 하드웨어 캡처 스트림 + 물리 키보드/마우스 신호 | 비침습 원격 제어, BIOS/UEFI, OS 장애 복구 |

---

## 3. 공통 어댑터 인터페이스 명세 (`NodeAdapter`)

```typescript
interface NodeAdapter {
  // 1. 노드 능력치 선언
  getCapabilities(): NodeCapabilities;

  // 2. 세션 초기화 및 스트림 시작/중지
  startSession(config: NegotiatedConfig): Promise<void>;
  stopSession(reason: string): Promise<void>;

  // 3. 리소스 거버너의 런타임 파라미터 반영
  applyGovernorProfile(profile: GovernorProfile): void;

  // 4. 정규화된 입력 이벤트 주입 (시퀀스 정렬 완료 상태)
  injectInput(event: NormalizedInputEvent): void;

  // 5. 안전장치: 모든 입력 상태 즉시 초기화
  releaseAllInputs(): void;
}
```

---

## 4. Capability 핸드셰이크 규격

연결 수립 시 타깃 노드 클라이언트는 자신의 하드웨어·네트워크 상한선을 JSON으로 선언하고, 서버/브라우저는 `min(노드 최대치, 브라우저 디코더 지원치, 플랜 한도)`로 세션을 협상한다.

```json
{
  "node_id": "node-pikvm-01",
  "adapter_family": "external_bridge",
  "capabilities": {
    "max_resolution": { "width": 1920, "height": 1080 },
    "max_fps": 60,
    "supported_video_codecs": ["h264_zerolatency"],
    "supports_lossless_tiles": true,
    "supports_dual_res_roi": true,
    "supports_hardware_cursor": false,
    "supports_audio_opus": false,
    "input_modes": ["absolute_pointer", "relative_pointer", "scancode_keyboard"],
    "physical_modes": ["live_pass", "air_work", "multi_link"],
    "physical_power_control": true
  }
}
```

---

## 5. `pi-kvm` (`External Video/HID Bridge`) 클라이언트 연계 설계

기존 `pi4`에서 동작 중인 `External Video/HID Bridge`은 KeyHelm의 **External Video / HID Bridge 클라이언트**로 통합 연계된다.

1. **연결 방향 (Outbound Client)**
   - `pi4`(`external_bridge_agent.py` 또는 경량 브릿지 데몬)가 KeyHelm 서버로 아웃바운드 WebTransport/WebSocket 연결을 유지한다.
   - NAT/방화벽 뒤에 있는 `pi4`도 별도 포트포워딩 없이 서버에 등록되어 브라우저 단일 화면에서 제어 가능해진다.
2. **하드웨어 철학 및 3대 모드 보존**
   - **비침습성(Non-Invasive)**: 대상 PC 소프트웨어 설치 0% 유지.
   - **모드 제어 확장**: Control Plane의 모드 전환 명령을 통해 `Live-Pass`(무전원 0ms 바이패스) ↔ `Air-Work`(헤드리스 가상 EDID) ↔ `Multi-Link`(다채널 스위칭) 상태를 전환한다.
   - **USB OTG HID (`hid.usb0` / `hid.usb1`)**: KeyHelm 표준 입력 패킷(`0x10`)을 `pi4`의 `libcomposite` HID 리포트로 변환 주입하고, `releaseAllInputs()` 시 `0x00` 클리어 패킷을 즉시 전송한다.
3. **Dual-Res ROI & AI 관제 연계**
   - `pi4`가 수행하는 `320x180` 공간 차분 + 정지 유지(Dwell Time) 필터 + `1080p ROI` 무손실 크롭 결과를 KeyHelm의 `LosslessTile(0x03)` 패킷으로 그대로 매핑해 대역폭을 절감한다.
   - AI 관제(OCR 없는 OpenCV 앵커 매칭 / `3-Tier Edge` 3-Tier 라우팅 / PII 마스킹)는 `pi4` 엣지 또는 KeyHelm 서버 측 Observer 파이프라인과 병행 운용한다.
