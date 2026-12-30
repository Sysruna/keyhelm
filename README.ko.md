# Sysruna / keyhelm

세대 펜싱(Generation-Fenced) 입력 리스, 인간 제어권 즉시 회수 및 RBAC을 지원하는 무의존성 KVM/VNC 브로커(`:8806`)입니다.

[English README](./README.md) · [`llms.txt`](./llms.txt) · [`llms-full.txt`](./llms-full.txt) · [서비스 매니페스트](./manifest/sysruna-service.json) · [쇼케이스](https://www.sysruna.com/oss/keyhelm?lang=ko)

## 핵심 기능
- 외부 npm 의존성 0개 및 GPL/AGPL 프로토콜 경계 게이트
- 세대 펜싱 리스, 키 릴리즈 페일세이프 및 인간 테이크오버 안전장치
- Stateless MCP `2026-07-28`(`/mcp`) 및 206/206 Node 테스트 통과

## 빠른 시작
```bash
git clone https://github.com/Sysruna/keyhelm.git
```

## 생태계 호환성 및 라이선스
- **독립 실행 우선**: 다른 모듈 없이 단독으로 설치·실행·검증할 수 있습니다.
- **공통 계약**: Draft 2020-12 JSON Schema(`v0.2.2` 바이트 잠금) 및 RFC 9457 Problem Details 준수.
- **MSA 오케스트레이션**: [`Sysruna/ereon`](https://github.com/Sysruna/ereon) 뒤에 표준 HTTP/MCP 인터페이스로 연결됩니다.
- **라이선스 및 기여**: `Apache-2.0` (`git commit -s` DCO 1.1 서명 필수). 보안 제보: [`SECURITY.md`](./SECURITY.md) / `space@sysruna.com`.
