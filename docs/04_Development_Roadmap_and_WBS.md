# 04. 단계별 개발 로드맵(WBS) 및 주기적 자동 개발 운영 기준

> 본 WBS는 고정 인원수나 고정 역할 분담을 전제하지 않으며, 개별 또는 유동적 협업 단위로 착수 가능한 기능 모듈 단위로 구성한다.

---

## 1. Phase 1 ~ Phase 5 모듈형 개발 로드맵 (WBS)

### Phase 1. 코어 전송 & 브라우저 60Hz 렌더러/입력
- **목표**: 단일 타깃 노드 대상 60Hz 영상 수신 및 네이티브급 입력 감각 확보.
- **핵심 모듈**: 16B 바이너리 프레이밍, WebTransport/WebRTC 데이터그램+스트림 분리(WebSocket 폴백), Web Worker + WebCodecs + OffscreenCanvas 렌더러, Keyboard/Pointer Lock, 로컬 커서 분리, Key-Release Failsafe.
- **완료 기준 (DoD)**: 로컬망 E2E 지연 15~25ms, 60Hz 프레임 유지, 강제 단절 시 키 고착 0건.

### Phase 2. 적응형 듀얼 모드 & 폐루프 리소스 거버너
- **목표**: 60Hz 영상 재생과 1px 텍스트 선명도 양립, 네트워크/부하 변동 자동 대응.
- **핵심 모듈**: Dirty Ratio 기반 동적 스트림 ↔ QOI/WebP 무손실 타일 전환, CopyRect 스크롤 벡터화, 텔레메트리 피드백, 4단계 티어 거버너(비대칭 히스테리시스).
- **완료 기준 (DoD)**: `tc netem` 패킷 유실 3% 주입 시 2프레임 내 티어 하향 및 입력 지연 유지, 복구 5초 후 자동 상향.

### Phase 3. 범용 어댑터 & `pi-kvm`(`External Video/HID Bridge`) 클라이언트 연계
- **목표**: 기기·OS 비종속 3대 어댑터 계열 통합 및 `edge-node` 클라이언트 연결.
- **핵심 모듈**: `NodeAdapter` 표준 인터페이스, Capability 핸드셰이크, Terminal(`xterm.js`)·Desktop 어댑터, `edge-node` 아웃바운드 브릿지 클라이언트(HDMI 캡처/USB OTG HID/`Live-Pass`·`Air-Work` 모드/Dual-Res ROI 연계).
- **완료 기준 (DoD)**: 단일 브라우저 탭에서 3가지 계열 노드를 동일 프로토콜로 전환·제어 성공.

### Phase 4. 다중 접속 · Lease 락 · 감사 로그
- **목표**: 다중 사용자 동시 접속과 인간-자동화 에이전트 간 충돌 없는 제어권 공유.
- **핵심 모듈**: `Controller`/`Viewer`/`Agent` RBAC, TTL 하트비트·Fencing Token·Takeover UI, 시퀀스 입력 직렬화, 감사 로그.
- **완료 기준 (DoD)**: 1 제어자 + 5 관전자 동시 접속 시 입력 충돌 0건, 제어자 단절 10초 내 자동 락 회수.

### Phase 5. 멀티테넌트 · 릴레이 쿼터 · 유료화
- **목표**: 외부 공개 및 유료 플랜 운영이 가능한 서버 SaaS 구조 완성.
- **핵심 모듈**: PostgreSQL RLS 스키마 배포, 직결 우선/외부 릴레이 분기 라우터, `usage_ledger` 멱등성 미터링, Free/Pro/Team 쿼터 및 소프트 스로틀 적용.
- **완료 기준 (DoD)**: 쿼터 초과 시 세션 단절 없이 소프트 스로틀/직결 유도 정상 동작.

---

## 2. 주기적 자동 개발 파이프라인 운영 기준 (`External Video/HID Bridge` 벤치마킹)


1. **실행 구조**: `systemd` 타이머(1시간 주기) + `flock -n autodev.lock` 중복 실행 방지 + `timeout 40m` 예산 제한, 사이클당 1건만 처리.
4. **설계 정합 및 상태 추적**:
   - `verify_all.sh`: 매 사이클 종료 전 구문·단위·계약 회귀 테스트 통과 필수 후 `git commit`
