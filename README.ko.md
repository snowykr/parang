<div align="center">

# PARANG

### 리뷰는 자동으로. 통제권은 당신에게.

GitHub PR을 관찰하고, GJC로 검토하고, 실제 게시 결과까지 추적하는 셀프호스팅 리뷰 서비스.

[English](README.md) · **한국어**

[![CI](https://github.com/snowykr/parang/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/snowykr/parang/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.4.0-18181B?style=flat-square&logo=bun&logoColor=white)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-5E6AD2?style=flat-square)](LICENSE)

[왜 Parang인가](#왜-parang인가) · [동작 구조](#동작-구조) · [시작하기](#시작하기) · [운영](#운영) · [개발](#개발)

더 보기: [리뷰 실행 구조](docs/architecture.ko.md) · [대시보드](docs/dashboard.ko.md) · [CLI](docs/cli.ko.md) · [운영 가이드(영문)](docs/rollout-runbook.md) · [변경 기록](CHANGELOG.md)

</div>

---

## 왜 Parang인가

리뷰 봇의 어려운 부분은 코멘트를 쓰는 것만이 아닙니다. **어떤 커밋을 검토했는지, 요청이 아직 유효한지, 이미 게시했는지, 중단된 작업을 다시 실행해도 되는지**까지 알아야 합니다.

Parang은 그 운영 상태를 SQLite에 보관합니다. 모델의 “리뷰를 끝냈다”는 말 대신 GitHub의 게시 증거를 확인하고, 운영자의 Stop을 단순한 프로세스 종료와 구분합니다.

| 기능 | 실제로 하는 일 |
| :--- | :--- |
| **요청부터 게시까지** | 리뷰 요청·PR head·CI를 관찰하고, 실행 가능한 작업을 큐에 넣습니다. |
| **다각도 GJC 리뷰** | 여섯 명의 독립 critic이 제품 경험·사용성을 포함한 여섯 축을 검토하고, GJC가 구조화된 분석을 반환하면 Parang이 귀속 판정과 증거 검사를 통과한 통합 리뷰만 렌더링해 게시합니다. |
| **커밋에 묶인 판단** | 요청·정책·CI·게시 결과를 head와 함께 검증합니다. 오래된 관찰로 새 작업을 승인하지 않습니다. |
| **독립적인 두 프로세스** | 웹과 관찰은 control plane, Local·SSH 리뷰 실행 조정은 worker가 맡으며 원격 compute에는 상주 agent가 필요합니다. 같은 빌드의 재시작은 독립적이지만, 공유 DB 스키마 업그레이드 때는 두 역할을 함께 중지하고 업그레이드해야 합니다. |
| **운영자가 잡는 브레이크** | Stop, 명시적 Retry, 리뷰 우선순위, 환경별 실행 용량·배정 우선순위, 완료·중단 카드 숨기기를 제공합니다. |
| **선택적인 연결** | 기본은 polling. GitHub webhook, 서명 검증된 Slack·Discord ingress, 알림 채널을 추가할 수 있습니다. |

> **Parang은 리뷰 서비스입니다.** PR을 자동 병합하는 서비스가 아니며, 모델 검토가 사람의 최종 판단을 대체하지 않습니다.

## 동작 구조

```mermaid
flowchart LR
    GH[GitHub PR · 요청 · CI] --> CP[Control plane]
    IN[Dashboard · CLI · Chat] --> CP
    CP <--> DB[(SQLite · WAL)]
    DB <--> WK[Review worker]
    WK <--> GJC[GJC · 분석만]
    WK --> RV[GitHub native review]
    RV --> CP
    CP --> OUT[Dashboard · Metrics · 알림]
```

| 프로세스 | 책임 | 실행 명령 |
| :--- | :--- | :--- |
| **Control plane** | PR/CI/게시 관찰, 접수, dashboard, ingress, 알림 | `parang daemon` |
| **Review worker** | durable claim, GJC 실행, heartbeat, workspace 정리 | `parang review-worker` |

두 프로세스는 같은 DB와 설정을 사용합니다. DB 하나당 control plane 하나와 worker 하나를 운영하며, 중복 worker는 파일 잠금으로 차단합니다.

### 자동 자체 리뷰

등록한 저장소에서 인증된 GitHub 계정이 작성한 OPEN·비초안 PR은 리뷰 할당 없이도 자동 후보가 됩니다. **Auto self-review** (`autoSelfReview`)는 DB가 관리하는 Settings의 스케줄링 스위치이며 `parang repo update <id> --auto-self-review true|false`로도 바꿉니다. 신규 등록의 기본값은 ON입니다. 이 설정을 처음 도입한 마이그레이션은 모든 기존 행을 ON으로 초기화했지만, 이후 업그레이드는 OFF를 포함한 저장값을 유지합니다. 설정이 ON이면 기존에 요청이 없던 적격 PR도 첫 성공적인 탐색에서 대기열에 들어갈 수 있지만, 마이그레이션 자체는 작업을 접수하지 않습니다. 기존에 설정한 CI·필수 체크 정책, 동시 실행·운영자 Stop 규칙은 그대로 적용됩니다.

OFF는 새 자동 자체 리뷰 접수만 막으며 이미 접수된 대기·실행 중 작업과 그 재시도는 리뷰 식별자 조정 과정에서도 계속됩니다. 실제 계정·호스트 식별, 리뷰 요청, head·base·설명 및 설정된 CI 정책은 그대로 적용됩니다. 재등록은 나중에 저장한 OFF를 포함한 정책을 유지합니다. 자체 리뷰는 항상 네이티브 `COMMENT`를 사용하며, 자동 자체 리뷰가 OFF여도 내 PR을 명시적으로 수동 요청할 수 있습니다. 실제 GitHub 리뷰 요청도 이 스케줄링 스위치와 독립적입니다. 확실히 검증된 COMMENT 완료가 있으면 재시작·토글·메타데이터 변경 후에도 같은 계정·호스트·정확한 head를 자동으로 다시 리뷰하지 않으며 새 커밋은 후보가 됩니다. 저장소 설정은 TOML에 넣지 않습니다.

### PR 알림

**Require passed CI**가 켜진 상태에서 요청받은 리뷰가 현재 head의 GitHub PR status-check rollup 실패로 기다리고 있으면 Parang은 이미 쓰고 있는 계정으로 그 PR에 알립니다: head, 확인 시각, 실제 실패한 체크를 담은 이슈 댓글 하나입니다. needs-human으로 표시된 체크와 리뷰 자체가 만든 체크는 이름을 적지 않으며, 댓글은 실행 중인 체크가 없고 실제 실패한 체크 이름이 있는 관측에만 답니다. 취소된 체크만으로 실패한 rollup에는 댓글을 달지 않습니다. 새 head도 실패하거나 실패한 체크가 바뀌면 그 댓글을 고치고, CI가 통과해 그 head의 리뷰가 생기면 **Fixed**를 덧붙입니다. 그 밖의 이유로 끝나면 댓글을 고치지 않고 추적만 멈춥니다.

병합 충돌이 있는 PR에는 GitHub가 `pull_request` workflow를 실행하지 않으므로, CI 통과를 요구하는 요청 리뷰는 시작할 수 없는 CI를 기다리게 됩니다. Parang은 이것도 별도의 댓글로 알립니다. head, base, 확인 시각을 담으며, 대시보드의 **CONFLICTING** 태그가 성립하고, 같은 데몬 주기의 조회 하나가 충돌과 함께 head에 체크가 하나도 없음을 확인했을 때 답니다. 상태가 무엇이든 체크가 하나라도 있는 head에는 달지 않습니다. 그래서 push로 실행되는 workflow처럼 head마다 체크가 항상 붙는 저장소에는 충돌 댓글을 달지 않습니다. 확정된 실패 rollup에 실제 실패한 체크가 있는 head에는 CI 실패 댓글만 답니다. 충돌하는 새 head나 base가 생기면 그 댓글을 고치고, GitHub가 그 head를 병합 가능하다고 답하거나 통과한 head의 리뷰가 생기면 **Fixed**를 덧붙입니다. 태그가 사라진 것만으로는 해결됐다고 보지 않습니다.

**PR notices** (`prNotices`)는 Settings의 저장소별 스위치로 기본값은 ON이며, `parang repo update <id> --pr-notices true|false`로도 바꿉니다. 리뷰에는 영향을 주지 않습니다. 업그레이드 후 **Require passed CI**가 켜져 있으면, 그때 실제 실패한 체크가 있는 확정된 실패 rollup으로 기다리거나 head에 체크가 없는 채 충돌로 기다리는 PR마다 다음에 체크를 읽을 때 댓글을 답니다. 보통 데몬이 시작한 뒤 첫 주기이며, 한 주기에 세 개까지입니다. 자세한 내용은 [PR 알림](docs/architecture.ko.md#pr-알림)을 보세요.

### 검토 범위

기본 [리뷰 프롬프트](src/runtime/gjc-review-prompt.txt)는 다음 여섯 축을 다룹니다. 축은 꼭 살펴야 할 범위이지 지적 할당량이 아닙니다. 축마다 지적을 만들어 내는 방식이 아니라, **근거가 있는 실제 결함만** 최종 finding으로 남기도록 지시합니다. 현재 결과 계약은 schema v2이며, 호스트는 결론을 공유하기 전에 여섯 초기 critic(A1–A6) 모두가 독립 분석을 제출하도록 기계적으로 요구합니다.

| 축 | 확인하는 것 |
| :--- | :--- |
| **Intent & Contract** | 변경 의도, 정책, API·데이터 계약 |
| **Correctness & Failure** | 상태 전이, 동시성, 재시도, 부분 실패 |
| **Security & Trust** | 인증·인가, 비밀정보, 입력과 실행 권한의 경계 |
| **Verification & CI** | 테스트의 실효성, 경계 조건, 해당 head의 CI |
| **Context & Platform** | 기존 시스템과의 연결, 배포·플랫폼 적합성 |
| **제품 경험·사용성** | 의도한 사용자가 전체 과제를 발견하고 수행·이해·검증·복구할 수 있는지 |

**A6는 필수 독립 critic**이며 프런트엔드 경로 전용이나 A5의 하위 항목이 아닙니다. A1은 변경이 입증된 의도를 충족하는지 묻고, A6는 PR이 자체 구현을 정확히 설명하더라도 의도한 사용자가 사용자 목표를 끝까지 달성할 수 있는지 묻습니다. A5는 계속 통합·플랫폼 호환성을 담당합니다. A6 finding에는 구체적인 base→head 변경, 도달 가능한 전제, 실제 시나리오, 기대·관찰 결과 차이, 영향도와 가장 강한 대안 경로 같은 행동 증거가 필요합니다. 정적 리뷰는 승인된 저장소 증거만 사용하며 PR을 실행하거나 외부 설계를 가져오거나 보이지 않는 mock·사용성 조사를 만들어 내거나 렌더링하지 않은 출력을 관찰했다고 주장하지 않습니다. 지원 환경에서 주요 과제의 유일한 사용 가능 경로 상실, 잘못된 대상·중대한 의도치 않은 행동을 부르는 성공·범위 오표시, 핵심 입증 요구사항 미충족(새 주요 기능 포함)이 증명되면 변경을 요청합니다. 제한된 P2도 차단할 수 있습니다. 단축키·접근성 대안, 목록/상세, CLI/GUI, 의도적으로 범위가 다른 세션·프로젝트·전역 컨트롤은 동등하거나 명확히 구분되면 정당하며 하나의 물리 화면을 요구하지 않습니다. 취향, 간격, 추측성 혼란, 컨트롤 개수 자체, 선호하는 재설계는 필수 변경이 아니며 증거 부족을 임의의 차단 finding으로 만들지 않습니다. 호스트가 blocking finding에서 축·전체 판정을 파생하며, 필수 판정이 불완전하면 승인할 수 없고 증거 공백은 limitations에 남습니다.

**PR 귀속 게이트.** Finding은 PR이 그 실패를 새로 도입했거나, 기존 실패 경로를 새로 도달 가능하게 만들었거나, 실질적으로 악화시켰다는 증거가 있을 때만 게시할 수 있습니다. 기존 결함과 입증되지 않은 후보는 최종 수용 전에 제거되고 요약·축 서술·판정은 살아남은 finding에서 다시 계산됩니다. 모두 제거된 경우에도 필수 검토 범위와 증거 검사가 통과해야만 승인할 수 있습니다. 귀속 anchor와 고정 시점 인용은 기계적 검사일 뿐 의미 증명이 아니며, 병합·이름 변경 계보가 모호하면 `attribution_unproven`으로 분류합니다. 검증된 기존 버그를 별도 이슈로 선택 보고하는 #273은 이 게이트에 속하지 않으며 리뷰 판정을 바꾸지 않습니다.

역사적인 5축 schema v1 결과와 중단된 v1 체크포인트는 원래 모양 그대로의 역사 진단으로만 읽을 수 있습니다. v2로 변환하거나 합성 A6를 붙이지 않으며 새 게시나 승인을 허용하지 않습니다. 새 캡처·파싱·게시는 schema v2만 받습니다. 오래된 5축 결과는 현재 정책으로 다시 리뷰해야 합니다.

프롬프트 계약·결정론적 테스트는 문구·프로토콜·연결을 확인할 뿐 경험적 모델 품질, 결함 재현율, 누락 방지를 보증하지 않습니다. 비게시 의미 평가 하네스는 출시 전 양성/음성 쌍 fixture와 고정 재구성을 같은 입력에서 반복 실행하고 실행별 범위·finding·판정·오탐·누락을 기록해야 합니다. 이 문서는 그 실행이나 게이트 결과를 주장하지 않습니다.

### 게시 방식은 게시 직전에 결정합니다

| POST 직전 마지막으로 조회한 PR 상태 | 게시 방식 |
| :--- | :--- |
| 다른 사람의 PR이고 현재 내게 리뷰가 요청됨 | `APPROVE` 또는 `REQUEST_CHANGES` |
| 내 PR | `COMMENT` 리뷰 + 본문의 검토 결과 |
| 다른 사람의 PR이고 현재 내게 리뷰 요청이 없음 | `COMMENT` 리뷰 + 본문의 검토 결과. 단, 그 PR에 내가 남긴 `COMMENT` 외 마지막 리뷰가 dismiss되지 않은 `CHANGES_REQUESTED`면 `APPROVE` 또는 `REQUEST_CHANGES` |

여기서 `COMMENT`는 일반 이슈 댓글이 아니라 커밋에 묶인 GitHub 네이티브 리뷰입니다. GJC와 크리틱은 분석만 하고, 결과 검증과 리뷰 게시는 Parang이 직접, 내구성 있는 펜스 뒤에서 한 번만 합니다. 크리틱 실행 방식, 샌드박스가 노출하는 것, 진단용으로 남기는 것은 [리뷰 실행 구조](docs/architecture.ko.md)에 있습니다.

## 시작하기

**Parang은 웹 대시보드로 사용하는 것을 권장합니다.** 터미널에서는 최초 설치·인증·서비스 기동만 준비하고, 저장소 등록·리뷰 요청·큐 관리는 브라우저에서 진행하세요.

**설치 → 대시보드 접속 → 저장소 등록 → 리뷰 요청과 관리**

아래 안내는 저장소를 등록하지 않은 상태로 시작하므로, 리뷰 작업을 활성화하기 전에 대시보드부터 확인할 수 있습니다. CLI 리뷰 명령은 선택적인 대안이며 필수 단계가 아닙니다.

### 준비물

- **Linux x86-64 또는 ARM64 / glibc** — native process 구현은 시스템 동적 로더를 통해 `libc.so.6`을 로드합니다. CI는 Ubuntu 24.04의 x86-64와 ARM64에서 실행됩니다.
- **Bun 1.4.0 이상** — 고정된 GJC SDK의 요구 버전이며 CI는 Bun 1.4.2를 사용합니다.
- **Git + GitHub CLI (`gh`)**
- native 자식 프로세스 관리를 위한 PATH상의 **Linux `setsid` (util-linux)** — 개발용 TLS 테스트에는 OpenSSL도 필요합니다.
- **`/usr/bin/bwrap`의 Bubblewrap** 및 비특권 user/mount namespace 생성 권한 — Ubuntu에서는 `bubblewrap`을 설치합니다. AppArmor가 비특권 user namespace를 막는 환경(`kernel.apparmor_restrict_unprivileged_userns=1`, Ubuntu 24.04 기본값)에서는 CI처럼 AppArmor 프로필로 worker에 허용해야 합니다. worker 서비스의 `NoNewPrivileges` 환경에서도 격리가 없거나 동작하지 않으면 실행을 거부합니다.
- 대상 저장소에 접근하고 리뷰를 게시할 수 있는 **GitHub 사용자 토큰**
- 사용할 모델의 인증 정보와 프리셋이 설정된 **전용 GJC 상태 디렉터리**

GJC 실행 파일은 프로젝트 의존성에 포함됩니다. 모델 인증과 프리셋 설정은 [GJC 문서](https://github.com/Yeachan-Heo/gajae-code#readme)를 따릅니다. GitHub 로그인과 모델 제공자 로그인은 별개입니다.

### 1. 설치

```bash
git clone https://github.com/snowykr/parang.git
cd parang
bun install --frozen-lockfile --ignore-scripts
bun run install:local --prefix "$HOME/.local"
export PATH="$HOME/.local/bin:$PATH"
parang --help
```

사용자 prefix 설치 프로그램은 런타임 소스·자산 전체를 복사하고 운영 의존성을 `<prefix>/lib/parang`에 설치합니다. `<prefix>/bin/parang`은 이 체크아웃이 아니라 설치된 사본을 가리킵니다. 번들된 GJC 엔진의 최소 요구 버전에 맞춰 PATH에 **Bun 1.4.0 이상**을 두세요(CI는 1.4.2로 고정). 설치한 뒤에는 어느 디렉터리에서나 명령을 쓸 수 있으며, Node만으로는 실행되지 않습니다. 레지스트리 배포, 관리자 권한, 서비스, 전역 런타임 설정은 필요하지 않습니다. 기존 설치는 덮어쓰지 않으므로, 업그레이드할 때는 새 prefix에 설치하고 PATH를 바꾼 뒤 이전 prefix만 지우세요. 기본 설치를 제거하려면 `$HOME/.local/bin/parang`과 `$HOME/.local/lib/parang`을 삭제합니다. 개발용으로 소스에서 직접 실행할 때는 `bun run cli -- <command>`를 씁니다.

### 2. 서비스 기본 설정

아래 예시는 **새 인스턴스**용입니다. 기존 설정 파일이 있다면 덮어쓰지 말고 필요한 항목만 반영하세요. 첫 저장소는 대시보드에서 추가합니다.

```bash
install -d -m 700 "$HOME/.config/parang" "$HOME/.local/share/parang"
cat > "$HOME/.config/parang/config.toml" <<'TOML'
[providers.github]
apiUrl = "https://api.github.com"
TOML

parang config validate "$HOME/.config/parang/config.toml"
```

이 구성에는 chat이나 webhook 비밀정보가 필요하지 않습니다. 대시보드에서 추가한 저장소는 기본적으로 polling을 사용합니다(2분마다, `PARANG_POLL_INTERVAL_MS`, 최소 30초). 고급 설정은 [예제 설정](config/parang.example.toml)을 참고하세요. 예제 파일의 Slack·Discord 표는 실제로 사용할 때만 주석을 풉니다. 표가 있으면 그 연동이 켜진 것이고, `parang.env`에 비밀값(`PARANG_DISCORD_PUBLIC_KEY`, 또는 `PARANG_SLACK_SIGNING_SECRET`과 `PARANG_SLACK_BOT_TOKEN`)이 없으면 daemon이 시작하지 않습니다. 서명 검증 엔드포인트는 `/ingress/discord`, `/ingress/slack`입니다. 저장소의 GitHub webhook에는 `PARANG_GITHUB_WEBHOOK_URL`과 `PARANG_GITHUB_WEBHOOK_SECRET`이 필요합니다. 채팅의 `review <PR URL>`은 대시보드의 **Queue review**와 같은 수동 요청입니다(읽을 수 있는 PR이면 무엇이든, CI를 기다리지 않음). `status [job-id]`는 대기·실행 중인 리뷰 작업을 보여 주고, `cancel <job-id>`는 대시보드의 Stop처럼 그 작업을 멈춥니다(이미 GitHub에 리뷰를 게시하고 있는 작업은 멈출 수 없으며, 채팅이 그렇게 알려 줍니다).

저장소와 저장소 설정, compute environment는 DB에 저장되며 대시보드나 `parang repo ...`, `parang env ...`로만 관리합니다. `config.toml`에는 프로세스 연결 설정(`providers.github.apiUrl`, `gjc.preset`, chat ingress 허용 목록)만 둡니다. 예전 파일에 남은 `[[repositories]]`나 `maxConcurrentReviews`는 경고를 남기고 무시합니다. 알림 대상은 `[notifications]` 테이블이 아니라 `parang.env`(`PARANG_DISCORD_WEBHOOK_URL`, `PARANG_SLACK_WEBHOOK_URL`, `PARANG_TELEGRAM_BOT_TOKEN`과 `PARANG_TELEGRAM_CHAT_ID`)에 둡니다. 리뷰가 실패로 끝나면 설정된 대상마다 메시지가 한 번 갑니다: `Review failed: <PR URL> (job <id>, <code>)`. 예외는 POST 결과가 아직 확정되지 않은 리뷰(`publication_reconciliation`)입니다. 나중에 게시된 것으로 밝혀질 수 있기 때문이며, reconciliation이 POST가 없었다고 확인하면 그때의 `publication_absent` 실패를 알립니다. 취소된 리뷰는 알리지 않습니다.

**GitHub Enterprise:** 두 **CI source** 모드 모두 PR status-check rollup에 대한 GraphQL 접근을 사용합니다. 기본값 `rest_check_runs`는 실패한 체크의 REST check-run 진단도 읽고, `graphql_status_check_rollup`은 이를 생략합니다. `providers.github.apiUrl` 설정만으로 서버 호환성을 보장하지 않으며, 지원하지 않는 쿼리는 REST 대체 경로나 통과 근거 없이 CI 관측을 실패시킵니다. `config validate`는 로컬 설정만 검사하며 원격 스키마를 검증하지 않습니다.

### 3. 인증과 실행 환경

아래 환경을 **두 실행 터미널에 동일하게 적용**합니다. 운영 시에는 서비스 전용 계정과 보호된 환경 파일을 사용하세요. 서비스 설정과 기본값은 [`systemd/parang.env.example`](systemd/parang.env.example)에 있습니다. `PARANG_HTTP_HOST`가 없으면 daemon이 모든 인터페이스에서 수신하므로 꼭 설정하세요. `PARANG_GITHUB_USER_LOGIN`으로 토큰이 속해야 할 계정을 고정할 수 있습니다(선택).

```bash
export PARANG_CONFIG_PATH="$HOME/.config/parang/config.toml"
export PARANG_DATABASE_PATH="$HOME/.local/share/parang/parang.sqlite"
export PARANG_WORKSPACE_ROOT="$HOME/.local/share/parang/workspaces"
export PARANG_GJC_AGENT_DIR="$HOME/.local/share/parang/gjc-agent"
export PARANG_HTTP_HOST="127.0.0.1"
export PARANG_HTTP_PORT="8787"
export PARANG_DASHBOARD_USER="operator"

install -d -m 700 "$PARANG_WORKSPACE_ROOT" "$PARANG_GJC_AGENT_DIR"

# gh auth login으로 준비한 사용자 계정의 토큰을 출력 없이 전달합니다.
export PARANG_GITHUB_USER_TOKEN="$(gh auth token --hostname github.com)"

# Bash: 입력값을 화면이나 shell history에 남기지 않습니다.
read -r -s -p 'Dashboard password: ' PARANG_DASHBOARD_PASSWORD
printf '\n'
export PARANG_DASHBOARD_PASSWORD
```

Worker를 시작하기 전에 아래 명령으로 **그 전용 디렉터리의** GJC 모델 인증·프리셋 설정을 마칩니다. `[gjc]`를 생략하면 기본 프리셋은 `review-luna`입니다.

```bash
GJC_CODING_AGENT_DIR="$PARANG_GJC_AGENT_DIR" ./node_modules/.bin/gjc
```

다른 프리셋을 사용하려면 설정 파일에 다음 테이블을 추가합니다. 이름은 실행 호스트의 전용 GJC 디렉터리에 실제로 설정된 프리셋과 일치해야 합니다. 로컬 준비가 안 됐거나 로컬에 프리셋이 없으면 Local만 차단되며, worker는 시작해 정상 원격 환경을 선택할 수 있습니다. Local 준비 상태는 HTTP 응답이 아니라 제공자 레지스트리와 실제 샌드박스로 검증합니다. 비용이 큰 검사는 최대 분당 한 번 수행하며, 설정을 고치면 저장된 lane 제한을 바꾸지 않고 온라인 용량이 복구됩니다. 누락된 `PARANG_GJC_AGENT_DIR`을 추가하려면 worker를 재시작해야 합니다. 해당 변수가 설정되어 있으면 `parang config validate <path>`로 선택한 로컬 프리셋을 검증할 수 있습니다.

```toml
[gjc]
preset = "your-configured-preset"
```

### 4. Parang을 시작하고 대시보드 열기

Control plane을 먼저 시작해 DB와 웹 화면을 준비합니다.

```bash
# 터미널 A — 관찰과 웹 UI
parang daemon
```

**<http://127.0.0.1:8787/dashboard>**에 접속해 사용자명 `operator`와 앞에서 설정한 대시보드 비밀번호로 로그인하세요. 새 인스턴스에서는 보드와 저장소 목록이 비어 있습니다. 대시보드를 활성화하려면 사용자명과 비밀번호가 모두 비어 있지 않아야 합니다.

화면이 정상적으로 열리는 것을 확인한 뒤, 같은 환경을 적용한 두 번째 터미널에서 worker를 시작합니다. 두 프로세스는 계속 실행해 둡니다.

```bash
# 터미널 B — 모델 실행
parang review-worker
```

위 주소는 Parang이 실행되는 호스트의 로컬 주소입니다. 다른 기기에서 접속하려면 인증된 HTTPS reverse proxy나 접근이 제한된 사설 네트워크 구성을 사용하세요. 관리 화면을 보호 없이 공개하지 마세요. 자세한 내용은 [운영](#운영)을 참고하세요.

### 5. 브라우저에서 저장소 등록과 리뷰 관리

1. **Settings → Add repository**를 열고 설정된 호스트의 정식 저장소 URL 하나를 입력합니다. 예: `https://github.com/Yeachan-Heo/gajae-code`. 계정이 읽을 수 있는 저장소면 비공개 저장소도 됩니다. 대시보드는 GitHub를 읽지 않고 URL에서 로컬 ID, External ID, Owner, 저장소 이름을 도출하므로, **Default branch**에는 저장소의 실제 기본 브랜치를 입력하세요(입력란은 `main`으로 시작합니다). 나중에 webhook을 켜면 GitHub와 대조합니다. `parang repo add`는 기본 브랜치를 GitHub에서 읽습니다.

   **Automatic reviews**는 체크해 둡니다. **Require passed CI**는 기본으로 켜져 있으므로 자동 리뷰가 CI를 기다릴지 선택한 뒤 **Add repository**를 누릅니다.

2. 직접 리뷰를 요청하려면 **Reviews → Manual review request**에서 전체 PR URL을 붙여 넣고 **Queue review**를 누릅니다. 설정된 GitHub 계정이 읽을 수 있는 설정 호스트의 PR이면 저장소가 목록에 있든 없든, 자동 리뷰가 켜져 있든 꺼져 있든 리뷰합니다. 그 head의 리뷰가 이미 있을 때 요청이 어떻게 처리되는지는 [대시보드](docs/dashboard.ko.md#수동-리뷰-요청)에 있습니다.
3. **Overview**에서 **Queued**, **In progress**, **Completed**, **Inactive** 카드를 확인합니다. 카드 상태에 따라 중단·재시도, 대기 작업 우선순위 조정(CLI에서는 `parang review priority`), 완료·중단 카드 숨기기를 사용할 수 있습니다. 용량 요약의 **Manage workers**를 누르면 Settings의 **Review compute environments**로 이동합니다. 기본 **Local**과 등록한 SSH 환경을 여기서 관리합니다.

카드 정렬, **Review executions** 탭, 저장소 목록 설정, 중지 안전성은 [대시보드](docs/dashboard.ko.md)에 있습니다.

이 흐름에서는 CLI 리뷰 명령이 필요하지 않습니다. 유효한 GitHub 리뷰 요청도 자동으로 처리하지만, 목록에 있고 **Automatic reviews**가 켜진 저장소에서 설정된 계정 자체에 리뷰를 요청한 경우에만 그렇습니다. 계정이 속한 팀에 요청한 리뷰는 처리하지 않습니다.

**환경 drain:** Settings에서 해당 환경의 configured lanes를 **0**으로 저장하거나 비활성화합니다. 다른 가용 환경이 없으면 수동 요청·Retry를 포함한 PR은 큐에서 대기하며, 이미 승인된 실행을 취소하지 않습니다. 한도를 낮춰도 실행 중인 리뷰를 선점하지 않고 drain합니다. 활성 환경의 lane을 **1–32**로 복구하면 준비 상태가 확인된 뒤 신규 작업을 받습니다. 전체 설치를 멈추려면 모든 환경을 drain해야 합니다. Local만 0으로 해도 SSH 환경은 계속 실행합니다. PR 탐색·CI 관측·웹훅·대시보드는 계속 동작합니다.

**Local도 독립적인 일급 환경입니다.** 원격 실패 시 대체 실행 경로나 전역 동시성 설정이 아니며, 활성 여부·lane 한도·배정 우선순위·준비 상태를 따로 가집니다. Local은 삭제하거나 SSH 연결을 설정할 수 없습니다. 새 DB는 Local **3** lane으로 시작하지만, 현재 worker의 준비 상태가 관측되어야 online 용량이 됩니다. 설정은 재시작 후에도 유지됩니다. TOML 동시성 설정, 전역 동시성 편집기, `runtime concurrency` 명령은 없습니다.

**Configured / online / available**은 다릅니다. Configured는 원하는 용량이고, online은 현재 설정 revision에 대한 최신·호환·조정 완료된 executor 관측이 있어야 합니다(SSH는 검증·고정한 호스트 키도 필요). Available은 실행·예약·미해결 작업을 차감하며 admission hold가 있으면 0입니다. 오프라인·미검증 호스트는 online 용량을 늘리지 않습니다. 연결이 끊겨 실행 결과가 불명확한 작업은 heartbeat 만료만으로 예약을 반환하지 않고 조정될 때까지 유지합니다. 환경 우선순위가 높을수록 가용 환경 중 먼저 배정하지만, 대기 리뷰의 우선순위와 별개이며 용량을 늘리거나 실행 중인 리뷰를 선점하지 않습니다.

> **실제 동작 주의:** 자동 리뷰가 켜진 저장소를 추가하면 실행 중인 worker가 기존의 유효한 리뷰 요청을 처리할 수 있습니다. **Queue review**는 미리보기가 아니라 실제 수동 요청이며, 대시보드 수동 접수는 CI·draft 접수 제한을 우회할 수 있습니다. head·정책 검증은 유지되며, 수동 요청은 Retry처럼 그 PR의 Stop을 풉니다.

### CLI

배포 호스트에서는 CLI에 따로 설정할 것이 없습니다. `parang status`, `parang review ...`, `parang repo ...`, `parang env ...`는 유닛의 환경 파일(`~/.config/parang/parang.env` 또는 `PARANG_ENV_FILE`)을 읽고, daemon이 대시보드 요청을 처리하듯 배포 DB에 바로 실행되며 토큰도 TLS도 필요 없습니다. 다른 머신의 daemon을 제어하려면 daemon의 `PARANG_CONTROL_TOKEN`과 함께 `--endpoint <https-url>`을 주거나 `PARANG_CONTROL_URL`을 설정합니다. `parang --help`와 `parang help <command>`는 daemon 없이도 동작합니다. 명령, 결과, 각 변경의 반영 시점, 원격 HTTPS 설정은 [CLI](docs/cli.ko.md)에 있습니다.

### Compute environment 명령

**SSH 전용 제어 호스트 요구 사항:** review worker를 실행하는 Linux 제어 호스트에 OpenSSH 클라이언트를 설치하세요(Debian/Ubuntu: `sudo apt-get install openssh-client`). SSH 환경에는 `/usr/bin/ssh`와 `/usr/bin/ssh-keyscan`이 필요하지만 Local 리뷰에는 필요하지 않습니다. 실행 파일 누락 진단에 표시된 경로를 확인해 제어 호스트의 클라이언트를 설치·복구한 뒤 현재 revision으로 `env test` 또는 `env retry`를 요청하세요. 호스트 키 검증·인증·네트워크 오류는 별개이며, 클라이언트 설치가 호스트 키 승인이나 고정 키 검증 완화를 대신하지 않습니다.

```text
parang env list
parang env show <id>
parang env add <label> <host> [--lanes <n>] [--priority <n>]
parang env update <id> <revision> [--lanes <n>] [--priority <n>]
parang env remove <id> <revision>
parang env test <id> <revision>
parang env retry <id> <revision>
parang env approve-host-key <id> <revision> <fingerprint>
parang env confirm-local <revision> <lanes> [--resume-admission]
```

`env list`나 `env show`에서 현재 ID와 revision을 복사합니다. 변경·작업은 오래된 revision을 거부하므로 변경 뒤 다시 조회하세요. 두 조회 명령은 연결을 시도하지 않고 저장된 관측만 읽습니다. `env add`의 기본값은 1 lane, 우선순위 0입니다. Add/update는 `--enabled true|false`, `--user`, `--port`(1–65535), `--mode auto|native|wsl`, `--distro`, `--entrypoint`, `--runtime-path`, `--workspace-root`, `--cache-root`도 받습니다. Update는 `--label`, `--host`도 받으며 하나 이상의 변경이 필요하고, SSH 일부 설정을 포함해 지정한 필드만 바꿉니다. 저장된 SSH/WSL 재정의를 지우려면 update에 `--clear-user`, `--clear-port`, `--clear-distro`, `--clear-entrypoint`, `--clear-runtime-path`, `--clear-workspace-root`, `--clear-cache-root`를 지정합니다. 같은 revision 기준 변경 하나로 적용되며 예시는 `parang env update <id> <revision> --mode native --clear-distro`입니다. 같은 필드를 동시에 지정·삭제할 수 없고 host는 지울 수 없으며, 실행 모드는 `--mode auto`로 되돌립니다. Lane은 정수 **0–32**, 우선순위는 **-100–100** 또는 `critical`, `high`, `normal`, `low`(100, 50, 0, -50)입니다. 전체 옵션은 `parang help env <verb>`로 확인합니다.

예를 들어 `parang env add "Review worker" review-host --lanes 2 --priority high`는 SSH 별칭을 등록할 뿐 준비 완료를 증명하거나 런타임을 설치하지 않습니다. 원격 런타임과 모델 제공자 인증은 별도로 준비해야 합니다. `env test`는 제한된 연결 점검을, `env retry`는 재연결을 요청하며 즉시 성공을 보장하지 않습니다. 관측된 SHA256 호스트 키 지문을 별도의 신뢰 가능한 경로로 확인한 뒤 `approve-host-key`에 전달하세요. 해당 revision에 저장된 후보와 정확히 일치해야 승인하며 키가 바뀌면 실행을 거부합니다. 리뷰 실행에는 제어 측 GitHub 게시 권한이나 SSH agent forwarding을 넘기지 않습니다. Remove는 유휴 SSH 환경만 가능하며 미해결 실행·보존된 checkout custody부터 해결해야 합니다.

실행 호스트의 비대화형 SSH 계정에서 `parang`을 찾을 수 있어야 합니다. 그렇지 않으면 `--entrypoint`로 Linux 절대 경로를 지정하세요. 해당 계정의 실행 환경에 `PARANG_REVIEW_ENVIRONMENT_ID`를 `env add`가 반환한 ID로, `PARANG_GJC_AGENT_DIR`를 미리 준비한 제공자 디렉터리(계정 소유, 권한 `0700`)로 설정하세요. 설정 파일이 `/etc/parang/config.toml`이 아니면 `PARANG_CONFIG_PATH`도 지정합니다. `gjc.preset`은 제어 측과 같아야 합니다. 상주 프로세스를 시작하기 전 실행 호스트에서 `parang review-agent probe`로 확인하세요. 실행 호스트는 리뷰할 커밋을 GitHub에서 직접 가져옵니다. `gh`와 `git`을 설치하고 상주 프로세스를 실행하는 계정으로 `gh auth login`(GitHub Enterprise Server는 `--hostname <host>` 추가)을 마치세요. 이 계정에는 리뷰 대상 저장소의 읽기 권한이 필요합니다. 제어 측의 환경 파일이나 토큰은 복사하지 마세요. SSH 별칭의 host·user·port·identity는 지원하지만 `Include`, `Match`, `ProxyJump`, `ProxyCommand`는 지원하지 않습니다. 직접 접속할 수 있는 주소를 사용하세요.

**WSL2 제한:** 실행에는 Linux x86-64 또는 ARM64/glibc, Bubblewrap user/mount namespace, native subreaper가 필요하며 `setsid`만으로 충분하지 않습니다. WSL2 배포판에 SSH로 직접 연결하면 추가 WSL 호출은 없습니다. Windows OpenSSH에 연결하면 검증된 WSL2 배포판 안에서 실행해야 합니다(`--mode wsl`, 필요하면 `--distro Ubuntu`). Worktree·캐시·저널·임시 파일은 모두 배포판의 Linux 파일시스템에 두어야 하며 Windows 마운트 파일시스템은 안 됩니다. WSL1·native Windows·macOS/BSD·musl로 대체 실행하지 않습니다. Windows OpenSSH(`cmd`)와 x86-64 Ubuntu WSL2에서 실제 모델 리뷰를 검증했습니다. 실행 도중 재연결해도 같은 분석을 두 번 시작하지 않았고, 분석 프로세스가 강제 종료되면 새 시도로 재실행해 리뷰를 한 번만 게시했습니다. 상주 워커 재시작 뒤에도 설정한 lane 한도는 유지됐습니다. 이 결과가 모든 Windows 셸·배포판이나 Windows에서의 운영자 취소 동작을 보증하지는 않습니다.

## 운영

**Metrics:** 위 로컬 기본 설정 기준으로 control plane은 `http://127.0.0.1:8787/metrics`, worker는 `http://127.0.0.1:8788/metrics`에서 제공합니다. `parang_api_requests_total`은 HTTP 요청 수가 아니라 논리 작업 수입니다. `pr_check_observation`은 GraphQL rollup과 필요한 REST 진단을 포함하고, `refresh_ci_batch`는 배치 결과를 셉니다. 이 라벨로 REST와 GraphQL의 실제 요청량을 비교할 수는 없습니다.

### 기억할 네 가지

**1. Stop과 Hide는 다릅니다.**\
Stop은 중단한 head에만 적용되는 durable 상태입니다. 그 head는 Retry나 새 수동 요청 전까지 다시 실행되지 않으며, 재시작·폴링·CI 변경으로 풀리지 않습니다. 같은 PR에 새 커밋이나 force-push로 새 head가 생기면 평소처럼 리뷰합니다. Hide는 카드만 치우며, 중단 상태와 리뷰 이력은 보존합니다. 명시적인 Retry나 수동 리뷰 요청(**Queue review**, `review request`, 채팅 `review`)만 새 증거를 확인하고 Stop을 해제합니다. Retry는 실패하거나 취소된 수동 리뷰의 카드에도 표시되고, 자동 리뷰라면 GitHub 리뷰 요청이 아직 열려 있는 동안 카드에 표시됩니다. `review retry <job-id>`는 실패하거나 취소된 리뷰라면 다시 실행합니다. 다만 head가 이미 게시된 리뷰, PR이 닫혔거나 병합된 리뷰, 롤백이 취소한 리뷰(`blocked_published_before_rollback`, **Queue review**를 쓰세요), POST 결과가 확정되지 않은 리뷰(아래 참고)는 예외입니다. 필수 CI를 기다리지 않고 바로 실행됩니다. 리뷰 POST 결과가 확정되지 않은 카드에서는 Retry가 먼저 GitHub에서 PR을 확인하라고 묻습니다. 그 head에 Parang 리뷰가 게시되지 않았을 때만 확인을 누르세요. 이미 게시되어 있다면 두 번째 리뷰가 게시됩니다. 확인은 카드에 표시된 head에만 적용되므로, 그사이 PR에 새 head가 생겼다면 아무것도 정리하거나 대기열에 넣지 않습니다. PR을 다시 확인하세요.

**2. 모델 프리셋 변경에 worker 재시작은 필요 없습니다.**\
`gjc.preset`은 실행 시작 때 다시 읽습니다. 대기 작업은 새 값을, 이미 실행 중인 작업은 시작 당시 값을 사용합니다. 설정 파일은 원자적으로 교체하세요. 이 동작은 프리셋에 한정되며, 다른 설정 전체를 hot-reload하는 것은 아닙니다.

**3. Heartbeat는 진행률이 아닙니다.**\
각 네이티브 리뷰에는 독립적인 호스트 실행 제한이 적용됩니다. 기본값은 60분이며, 워커 환경의 `PARANG_REVIEW_DEADLINE_MINUTES`로 분 단위 정수를 지정해 바꿀 수 있습니다(0, 정수가 아닌 값, 35791보다 큰 값이면 워커가 시작하지 않습니다). 이는 조사 목표 시간이 아니라 안전 상한입니다. 이 소프트 제한 시점에 컨트롤러는 결정 응답 시각이 아니라 원래 제한 시각을 기준으로 고정 30분 연장을 최대 한 번만 허용하므로, 최대 실행 시간은 설정한 제한에 30분을 더한 값입니다(기본 90분). 결정은 최대 15초 안에 끝나며, 정확한 시도가 아직 실행 중이고 현재 상태가 유효하며, 최근 10분 안에 호스트가 검증한 진행 마일스톤이 있을 때만 승인합니다. 마일스톤은 승인된 필수 critic 축 결과 또는 여섯 축이 모두 완료된 뒤 검증·최종화 단계로의 전환입니다. heartbeat, 재연결, 스트리밍, 도구·자식 프로세스 활동, 재시도·watchdog 이벤트, 바뀌지 않은 같은 체크포인트의 반복, 모델의 주장은 진행으로 인정되지 않습니다. 생산자 스냅샷이 오래되었거나 알 수 없음, 증거 없음·상관 불가, 응답 없음, 종료 결과, 또는 Stop/임대/head/base/요청/정책 대체가 있으면 연장하지 않습니다. 30분 하드 상한에서는 두 번째 연장이나 새 결정 대기 시간이 없으며, 워커 재시작이나 재연결로 시계가 초기화되지 않습니다. 워커에는 리뷰 전체를 묶는 실행 제한이 없으며, 하위 명령은 `timeoutMs: null`을 사용하므로 명령 실행기의 기본 10분 제한이 분석을 중단하지 않습니다. SDK 제어 프롬프트 임대 시간은 기본 60분, 최대 실행 시간은 6시간입니다. 네이티브 헬퍼는 이 제어 전송 경로가 아니라 `session.prompt`의 완료를 직접 기다립니다. 자식 프로세스 종료 대기와 정리는 별도로 완료를 기다리므로 총 소요 시간은 제한 시간을 넘을 수 있습니다. 실효 제한 시간(연장이 없으면 소프트 제한, 연장되면 하드 상한) 도달, PR 종료, 실행 권한 회수 또는 워커 종료 시 리뷰를 취소하고 자식 프로세스가 모두 종료된 후 작업 공간을 정리합니다. 지원되는 시스템 및 사용자 워커 서비스는 종료 시 90초를 허용한 뒤 cgroup을 강제 종료합니다. 분석 중에는 기본적으로 매분 PR 종료 여부를 확인하며, 원격 리뷰가 검증된 출력이나 호스트의 게시 펜스를 대신할 수는 없습니다. 연장 결정은 `review_execution_extension_decisions_v1`에 불변으로 기록되고 이유·시퀀스 카운터와 해당되는 경우 단계·마일스톤 경과 시간·결정 및 연장 기한 필드와 함께 기록되며, 원문 프롬프트나 도구 출력은 저장하지 않습니다. 보존된 실행 진단에는 범위가 제한된 진행 스냅샷이 포함됩니다. SSH 레지던트는 `review_progress_extension_v1` 기능을 광고해야 하며, 이 기능이 없는 이전 레지던트는 호환되지 않으므로 컨트롤러·워커와 같은 빌드로 업데이트하고 재시작해야 합니다. 닫히거나 병합된 PR은 재시도하지 않습니다. PR이 닫히거나 드래프트로 바뀌어 멈춘 자동 리뷰는, 리뷰 요청이 남아 있는 상태에서 같은 헤드로 PR이 다시 열리거나 리뷰 준비 상태가 되면 다시 실행됩니다. 아무것도 게시하기 전에 분석이 실패한 리뷰(`review_analysis_failed`: 리뷰 프로세스가 0이 아닌 코드로 끝났거나 출력 한도를 넘었거나, 결과 형식이 잘못되었거나, 허용된 커밋에 없는 소스를 인용했거나, 렌더링할 수 없는 경우)는 새 체크아웃과 새 critic 여섯 명으로 새로 시도합니다. 이 시도는 제한 시간 초과와 같은 세 번의 시도 횟수를 함께 쓰며, 다음 시도까지 1분을 기다립니다. 제한 시간을 넘긴 리뷰, 아무것도 게시하기 전에 게시 확인이 실패한 리뷰(예: 설정한 로그인 고정값이 토큰의 계정과 더 이상 맞지 않는 경우), 그리고 PR 읽기나 커밋 가져오기(fetch)가 502나 시간 초과 같은 일시적인 GitHub 오류로 실패한 리뷰(`github_unavailable`)는 같은 증거에 대해 최대 세 번까지 시도한 뒤 실패로 표시되고 Retry를 제공합니다. 게시 확인이나 GitHub 읽기가 실패했다면 다음 시도까지 1분을 기다립니다. 다만 POST 직전 마지막 확인의 일시적 실패는 곧바로 다시 시도하며, 세 번 실패하면 `publication_retry_exhausted`로 끝납니다. 이 읽기에서 GitHub 요청 한도에 걸리면 한도가 풀릴 때까지 기다리며, 시도 횟수에는 들어가지 않습니다. 리뷰 프로세스가 실패했다면 그 뒤의 GitHub 읽기가 함께 실패해도 프로세스의 실패를 보고합니다. 워커가 종료되면 리뷰 POST에 아직 게시 펜스가 걸리지 않은 중단된 리뷰는 같은 작업 그대로 곧바로 큐로 돌아가고, 다음에 시작하는 워커가 이를 실행합니다. 중단된 실행은 이력에 취소로 남지만 시도 횟수에는 들어가지 않습니다. 90초 한도에서 강제 종료되거나 비정상 종료된 워커의 리뷰는 임대 복구가 실패(`runtime_recovery`)로 처리하므로 Retry로 다시 실행하세요. 리뷰 프로세스가 시작되기 전의 거부(체크아웃 커스터마이징, 샌드박스·프로바이더 설정)와 리뷰 프로세스가 자기 설정을 거부한 경우(종료 코드 78)를 포함한 그 밖의 실패는 자동으로 다시 실행하지 않으므로 카드의 Retry나 `review retry`를 사용하세요. 게시 여부가 불확실한 작업은 다시 실행하지 않습니다. 실제 종료 시점은 취소 처리와 API 응답에 따라 달라집니다.

**4. Dashboard는 관리 인터페이스입니다.**\
공개 노출 시 HTTPS와 인증을 사용하세요. `PARANG_DASHBOARD_TRUST_TAILNET=true`는 Basic 인증을 제거합니다. 이 모드를 사용할 때는 **리스너 바인딩과 네트워크 접근 제어를 직접 제한**해야 합니다. 리뷰 대상 코드와 모델 실행은 신뢰할 수 없는 입력을 다루므로, 호스트와 계정도 그에 맞게 분리하세요.

<details>
<summary><strong>systemd 사용자 서비스로 운영하기</strong></summary>

설정·인증을 마친 뒤, 위 환경값을 `~/.config/parang/parang.env`에 `KEY=value` 형식으로 저장합니다. 이 파일에는 `export`, 명령 치환, `~` 대신 **실제 값과 절대 경로**를 사용하고 권한을 `0600`으로 제한하세요.

Stager의 기본 소스 경로는 `~/coding/parang`입니다. 다른 위치에 clone했다면 환경 파일에 `PARANG_SOURCE_ROOT`를 지정합니다. Bun이 `~/.bun/bin/bun` 외부에 있다면 `PARANG_BUN_SOURCE`도 지정합니다. 서비스가 시작될 때마다 그 체크아웃의 소스와 `node_modules`를 역할별 런타임으로 복사하지만 의존성을 설치하지는 않습니다. 두 역할을 조율하는 `parang update`(아래)를 권장합니다. Compute environment schema 전환은 아래의 새 프로세스 updater를 사용하세요. 그 경계를 넘지 않는 수동 업그레이드는 **모든** 환경을 0 lane으로 drain하고 실행·미해결 작업의 조정이 끝난 뒤 worker와 control plane을 **모두** 중지하세요. 체크아웃 갱신이나 새 코드로 DB를 여는 작업은 그 이후에 합니다. 중지된 배포를 백업하고 두 역할을 같은 빌드로 갱신한 뒤 체크아웃에서 `bun install --frozen-lockfile --ignore-scripts`를 실행하세요. Control plane을 먼저 시작해 마이그레이션과 정상 기동을 확인하고, 같은 빌드의 worker를 시작한 뒤 다른 admission hold를 풀지 않고 선택한 환경별 lane 한도를 복원합니다. [공유 DB 수동 업그레이드 절차](docs/rollout-runbook.md#manual-shared-database-upgrades)를 따르세요. 스키마 업그레이드에 control만 재시작하는 명령을 사용하면 안 됩니다.

```bash
install -d -m 700 "$HOME/.local/bin" "$HOME/.config/systemd/user"
chmod 600 "$HOME/.config/parang/parang.env"
install -m 755 systemd/user/parang-stage-runtime "$HOME/.local/bin/parang-stage-runtime"
install -m 644 systemd/user/parang.service "$HOME/.config/systemd/user/parang.service"
install -m 644 systemd/user/parang-review-worker.service "$HOME/.config/systemd/user/parang-review-worker.service"

systemctl --user daemon-reload
systemctl --user enable --now parang.service
# Control plane의 정상 기동을 확인한 뒤:
systemctl --user enable --now parang-review-worker.service
```

직접 띄운 foreground 프로세스와 서비스를 중복 실행하지 마세요. Control과 worker는 별도 runtime 디렉터리로 staging됩니다. 아래의 독립적인 재시작 명령은 **같은 빌드**에만 해당하며, 체크아웃·스키마 업그레이드 절차가 아닙니다. 런타임 디렉터리가 분리되어 있어도 서로 다른 버전의 공유 DB 접근이 안전해지는 것은 아닙니다.

```bash
systemctl --user restart parang.service               # 웹·관찰만 재시작
systemctl --user stop parang-review-worker.service    # 실행 중 리뷰는 중단되고 시작 시 다시 실행됨
systemctl --user start parang-review-worker.service   # 실행 가능한 큐 처리
journalctl --user -u parang.service -u parang-review-worker.service -f
```

DB 백업, 역할별 배포, 복구 절차는 [운영 가이드](docs/rollout-runbook.md)를 참고하세요.

</details>

### 업데이트

`parang update`는 위의 user unit 배포를 GitHub release로 업데이트합니다. System unit 배포는 거부합니다. `~/.config/parang/parang.env`를 직접 읽고(다른 파일은 `--env-file`), 사용자의 `gh` 로그인을 쓰며, release 소스를 `~/.local/share/parang/sources/<tag>`에 둡니다. 런처 `~/.local/bin/parang`은 실행할 때마다 선택한 배포 파일에서 `PARANG_SOURCE_ROOT`와 `PARANG_BUN_SOURCE`를 읽습니다. 해당 경로에 다른 실행 파일이나 `install:local` 링크가 있으면 덮어쓰지 않고 알립니다.

**Compute environment 전환:** 전환 이전 출발 버전은 **schema 105의 v0.4.0 또는 v0.4.1 → schema 106+**만 지원합니다. 그 밖의 0.4.x 버전은 지원되는 출발 버전이 아닙니다. 이미 로드된 구 CLI가 아니라 **새 소스 트리**의 새 프로세스에서 시작하세요.

```bash
bun run /absolute/new-tree/src/cli/bin.ts update --env-file /absolute/parang.env --yes
```

기존 작업을 drain하고 두 역할을 함께 중지한 뒤 공유 DB를 마이그레이션하며, 운영자가 걸어 둔 일시정지를 보존합니다. 예전 동시 실행 값을 활성 용량으로 조용히 옮기지 않습니다. 업그레이드한 DB는 Local 0 lane과 `local_confirmation` admission hold를 유지합니다. 업그레이드 뒤 `parang env show local`로 확인하고 `parang env confirm-local <revision> <lanes>`로 용량을 명시적으로 선택하세요. 이 명령은 확인 hold만 풀며 활성 `update` hold나 기존 운영자 일시정지는 풀지 않습니다. 운영자 일시정지까지 명시적으로 해제할 때만 `--resume-admission`을 추가하세요. 확인만으로 executor가 준비되는 것은 아닙니다. **전환 중 `--now`와 전환 경계를 넘는 rollback은 거부합니다.** 더 오래된 설치는 먼저 지원되는 출발 버전에 도달해야 하며, 구 updater로 경계를 넘기지 마세요.

사용자 지정 배포 파일을 쓴다면 롤백을 포함해 런처를 실행할 때마다 `PARANG_ENV_FILE`을 같은 경로로 설정하세요. `update --env-file <path>`는 해당 업데이트의 파일만 선택하며 런처의 파일 선택을 설정하거나 저장하지 않습니다. 런처는 CLI 인자를 전달하기 전에 파일을 선택하므로, `--env-file`만으로는 누락되었거나 오래된 런처 설정을 바로잡을 수 없습니다.

제공되는 `parang.service`와 `parang-review-worker.service`는 여전히 `%h/.config/parang/parang.env`를 읽습니다. 사용자 지정 파일을 쓴다면 **설치된 두 user unit 모두**의 `EnvironmentFile` 항목을 같은 절대 경로로 교체하고(drop-in을 쓰면 기존 항목을 먼저 비움), 업데이트나 롤백 전에 `systemctl --user daemon-reload`를 실행하세요. `PARANG_ENV_FILE`은 이 유닛들을 재설정하지 않습니다.

```bash
parang update --check      # 실행 중인 버전과 최신 release
parang update --dry-run    # DB 사본 마이그레이션까지 포함한 전체 사전 점검. 배포는 바꾸지 않음
                           # (릴리스 소스 트리는 sources/ 아래에 clone·설치함)
parang update              # 확인을 묻고 업데이트를 예약한 뒤 바로 반환 (터미널이 없으면 --yes)
parang update --to <tag>   # 최신 대신, 실행 중인 버전보다 새로운 특정 릴리스로
parang update --status     # 진행 확인 (또는 journalctl --user -u parang-update-<id>)
parang update --cancel     # 중지 단계 이전에 update admission hold만 해제
parang update --rollback   # schema 전환 경계를 넘지 않는 백업으로 한 단계 되돌림
                           # (다른 백업은 --backup <id>)
```

러너는 새 소스 트리의 transient user unit에서 실행하므로 로그아웃해도 계속됩니다(linger 필요, `--foreground`면 터미널에 붙어 실행). 저장된 환경별 한도를 덮어쓰지 않고 `update` admission hold로 전체 설치를 drain합니다. `--wait-timeout`(기본 2h)까지 기다린 뒤 두 역할을 중지하고, `~/.local/share/parang/backups/<id>`에 DB를 백업하고, 소스·stager를 전환해 새 역할을 시작합니다. 성공 시 `update`만 해제하며 확인·운영자 일시정지 hold는 유지합니다.

전환 마이그레이션 뒤 `starting` 단계가 중단·실패하면 구 코드를 새 schema에 실행하지 말고 **`parang update --status`로 앞으로 복구**합니다. 대상 schema, 깨끗한 소스 revision/version, stager, 백업, 저장된 작업 식별자를 확인한 뒤 변경하며, 불일치하면 변경 없이 거부합니다. 재시작·readiness 확인 중에도 update hold를 유지하며 재시도 가능한 실패는 `starting`에 남습니다. 전환 경계를 넘는 rollback은 여전히 거부합니다. 전환 경계를 넘지 않는 rollback은 백업 이후 기록을 대체하므로 이미 게시된 head를 `published_before_rollback`으로 보호하고 Retry를 거부합니다(`blocked_published_before_rollback`). 의도적으로 다시 리뷰하려면 **Queue review**를 사용하세요. 백업·복구 절차는 운영 문서의 [Updating](docs/rollout-runbook.md#updating)을 참고하세요.

**0.5.9 → 0.6.0:** 0.6.0은 6축·귀속 계약의 대상 릴리스이며, 이 문서는 v0.6.0이 공개됐거나 자격 게이트를 통과했다고 주장하지 않습니다. v0.6.0 GitHub 릴리스가 실제로 존재한 뒤에만 시작하세요. 통합 브랜치는 schema 124를 유지하며 마이그레이션이 없으므로 전환 전에 공개 릴리스의 schema를 다시 확인하세요. 6축 계약은 리뷰 정책 identity를 바꾸므로, 시작 시 조정 과정에서 구 identity 작업을 대체하고 현재 identity proof 증거가 아직 없으면 `review_config_changed`로 취소합니다. 열린 요청은 현재 identity의 proof-bound `PASSED` CI 관찰(`ciEvaluatorVersion: 1`, `rollupState: SUCCESS`, `ciPolicyResult: SATISFIED`)이 생기면 새 identity로 자동 재접수합니다. 운영자 Stop은 identity 회전 후에도 유지되며, 닫힘·초안·철회된 요청이나 해결되지 않은 게시 fence가 있으면 `review_config_changed`가 종료 상태로 남습니다. Local user unit은 `parang update`로 두 역할을 함께 전환하고, system unit은 worker와 control plane을 순서대로 중지한 뒤 같은 빌드로 옮깁니다. `parang update`는 SSH resident를 바꾸지 않으므로 모든 SSH·WSL resident를 수동 drain·전환해야 하며, 0.5.9/0.6.0 혼합 운영은 거부됩니다. 역사 v1 결과는 새 게시를 승인할 수 없습니다. drain·백업·identity·재시도·롤백 조건은 [0.5.9에서 0.6.0으로 업그레이드](docs/rollout-runbook.md#upgrading-from-059-to-060)를 따르세요.

## 릴리스

`package.json`의 `version`이 릴리스 버전입니다. `parang --version`은 이 버전을 소스 리비전과 함께 출력합니다(`parang 0.2.5 (7c7d399)`, `--json`이면 `{version, revision, commit}`). 리비전은 체크아웃의 커밋이거나, staged runtime이면 stager가 기록한 커밋입니다. `install:local`로 설치한 사본은 `(unknown)`을 출력합니다. 릴리스는 `main`에 붙인 annotated tag `vX.Y.Z`와 그 GitHub release이며 빌드 산출물은 없습니다. `parang update`는 최신 GitHub release를 따라갑니다. 변경 사항은 [CHANGELOG.md](CHANGELOG.md)의 `## [Unreleased]` 아래에 적거나 릴리스를 준비할 때 작성합니다. 기능 PR의 대상은 `develop`입니다. 릴리스는 일회용 브랜치 `release/X.Y.Z`의 커밋 하나로 `main`에 들어갑니다.

```bash
# 0.5.5에 무엇이 들어가는지 확인: PR, PR이 언급한 이슈, 채워 넣을 scope 파일을 출력합니다.
bun scripts/release.ts prepare 0.5.5 --dry-run
# 입력 파일 두 개를 작업 트리 밖에 쓰고, 후보·커밋 메시지·PR을 미리 봅니다.
bun scripts/release.ts prepare 0.5.5 --scope ~/release/scope.json --notes ~/release/notes.md --dry-run
bun scripts/release.ts prepare 0.5.5 --scope ~/release/scope.json --notes ~/release/notes.md
# 바로 그 커밋(로컬 브랜치 release/0.5.5)을 리뷰·검증한 뒤 push하고 PR을 엽니다.
bun scripts/release.ts promote 0.5.5 --dry-run
bun scripts/release.ts promote 0.5.5
bun scripts/release.ts promote 0.5.5     # 다시 실행: 게이트 상태와, 모두 충족되면 정확한 병합 명령
# 병합 후 main 자체의 CI가 통과하면:
bun scripts/release.ts publish 0.5.5 --dry-run
bun scripts/release.ts publish 0.5.5     # v0.5.5 태그를 push하면 Release 워크플로가 GitHub release를 만듭니다
# 릴리스한 커밋을 develop에 합치기: backmerge/0.5.5 브랜치를 리뷰하고 바로 그 커밋을 적용합니다.
bun scripts/release.ts backmerge 0.5.5
bun scripts/release.ts backmerge 0.5.5 --apply <커밋>
```

scope 파일에는 이 릴리스가 해결하는 이슈를 적습니다. 자동으로 추정하는 것은 없습니다. 포함된 PR이 언급한 이슈는 모두 `resolved`(`kind`는 `fix` 또는 `change`)나 이유를 적은 `related`에 있어야 하고, 직접 커밋과 revert는 각각 `reviewedCommits`에 메모가 필요합니다. `compatibility`에는 마이그레이션과 controller/worker 호환 조건을 적습니다.

```json
{
  "resolved": [{ "number": 306, "kind": "fix" }],
  "related": [{ "number": 307, "reason": "Partial: the operational follow-up is still open." }],
  "reviewedCommits": [],
  "compatibility": "Schema stays at 116. Upgrade the controller and the workers together."
}
```

`prepare`는 `origin/main`, `origin/develop`, 최신 릴리스 태그를 고정합니다. 작업 트리가 깨끗하지 않거나, 이미 쓴 버전이거나 더 오래된 버전이거나, `main`이 릴리스된 태그와 다르거나, `develop`에 그 릴리스가 없으면 거부합니다. 후보는 `develop`의 트리 그대로에 파일 세 개만 더한 것입니다. `package.json`의 버전, 날짜가 붙은 `CHANGELOG.md` 섹션, 검토한 범위를 담은 `releases/X.Y.Z.json`입니다. 부모는 `main` 하나뿐이라 이전에 릴리스한 커밋이 다시 나타나지 않습니다. 이미 있는 `release/X.Y.Z`는 덮어쓰지 않습니다. `prepare`를 다시 실행하면 똑같은 후보만 받아들이므로, 범위나 노트를 바꾸려면 브랜치를 지우고(PR도 닫고) 다시 준비하세요. 이후 `develop`에 들어온 작업은 다음 릴리스에 포함됩니다.

`promote`는 후보가 가리키는 `develop` 커밋에서 후보를 다시 만들어 비교하고, 다른 차이가 있으면 거부합니다. 브랜치를 push하고 PR을 열 뿐 병합하지 않습니다. PR 실행의 `Check`, `Test`, `Test (arm64)`, GitGuardian, 그리고 바로 그 head에 대한 Parang의 `APPROVED`가 모두 있어야 병합 명령이 나옵니다. GitGuardian의 `neutral`은 검사하지 않았다는 뜻입니다. PR에 이를 알리는 댓글이 있어야 게이트가 통과하며, 그 댓글을 다는 명령이 함께 출력됩니다. PR은 이슈를 `Refs #123`으로 참조합니다. `main`으로 가는 PR에 닫기 키워드가 있으면 릴리스 전에 이슈가 닫히기 때문입니다. `promote`는 닫기 키워드와 손으로 연결한 이슈를 모두 거부합니다. `main`이 움직였으면 다시 준비하세요.

`publish`는 병합된 승격 PR을 GitHub에서 찾으므로 릴리스 브랜치나 `main` 체크아웃이 필요 없습니다. `main`의 커밋이 고정된 부모와 후보의 트리를 그대로 가지는지, 승격 게이트가 여전히 충족되는지 확인하고, 그 커밋에 대한 `main` push의 `CI` 성공을 요구합니다. 새 태그는 `main`의 끝 커밋에만 만듭니다. push된 annotated tag가 유일한 게시 주체인 `Release` 워크플로를 시작합니다. 워크플로는 모든 검사를 반복하고, `CHANGELOG.md`의 해당 버전 섹션으로 GitHub release를 만든 뒤 다시 읽어 확인합니다. 이미 있는 태그와 release는 옮기거나 바꾸지 않으며, 두 단계 모두 반복해도 안전합니다. 복구하거나 게시 없이 예행연습하려면 `main`에서 정확한 버전으로 워크플로를 시작하세요([Releases](docs/rollout-runbook.md#releases)).

`Release issues` 워크플로가 이슈에 진행 상황을 알립니다. 검토한 매니페스트의 `resolved`에 있는 이슈만 대상입니다.

| 시점 | 이슈 |
|---|---|
| PR이 `develop`에 병합되거나 승격 PR이 열려 있음 | 아무것도 하지 않고 열어 둡니다. |
| 승격 PR이 `main`에 병합됨 | "The fix is now on `main` via #N"(또는 "This change") 댓글을 한 번 답니다. 이슈는 열려 있습니다. |
| 태그가 push됨 | 아무것도 하지 않습니다. |
| GitHub release가 공개됨 | release 링크 댓글을 한 번 달고 완료(completed)로 닫습니다. |

이미 닫힌 이슈는 건너뜁니다. `release-hold` 라벨이 있거나, 승격 병합 후에 다시 열렸거나, 그 뒤 `develop`에서 해당 PR이 revert된 이슈는 직접 판단하도록 열어 둡니다. `issues X.Y.Z --dry-run`은 대상과 정확한 문구를 출력합니다. 릴리스했다고 해서 배포됐다는 뜻은 아닙니다.

`backmerge`는 현재의 `main`이 아니라 릴리스한 커밋을 `backmerge/X.Y.Z` 브랜치에서 지금의 `develop`에 병합합니다. 버전, 릴리스한 `CHANGELOG.md` 섹션, 매니페스트만 바꾸고, 새 `[Unreleased]` 항목을 포함해 그 사이 `develop`에 들어온 작업은 모두 유지합니다. PR은 리뷰만 하고 버튼으로 병합하지 마세요. squash하면 다음 `prepare`에 필요한 조상 관계가 사라집니다. `--apply <커밋>`은 그 커밋, 또는 `main`에 있는 동일한 릴리스 트리의 CI가 통과했을 때 리뷰한 커밋으로 `develop`을 fast-forward합니다. `develop`이 움직였으면 `backmerge`를 다시 실행하고 새 커밋을 리뷰하세요. sync가 빠지면 다음 `prepare`만 막히고, 이미 게시한 릴리스에는 영향이 없습니다.

언제든 어느 체크아웃에서나 쓸 수 있습니다.

```bash
bun scripts/release.ts watch 0.5.5                  # 모든 단계와 링크, 끝나지 않은 첫 단계
bun scripts/release.ts watch 0.5.5 --wait 30        # 기다리기만 하면 되는 동안 최대 30분까지 다시 확인
bun scripts/release.ts watch 0.5.5 --json
bun scripts/release.ts resume 0.5.5 --dry-run       # 다음에 할 일만 출력
bun scripts/release.ts resume 0.5.5
bun scripts/release.ts rehearse 0.5.6 --scope ~/release/scope.json --notes ~/release/notes.md
```

`watch`는 origin과 GitHub를 읽기만 합니다. 조회 실패는 릴리스 실패가 아니라 `unavailable`로 표시하며, 이슈나 `develop`에 할 일이 남아 있어도 릴리스는 `published`로 표시합니다. `resume`은 끝나지 않은 첫 단계가 따로 결정이 필요 없는 일일 때만 실행합니다. 빠진 승격 PR 열기, `Release` 또는 `Release issues` 워크플로 시작, backmerge 준비가 여기에 해당합니다. 후보 준비, 병합, 태그 push, `develop` 이동, 배포는 하지 않습니다. `rehearse`는 `develop`의 일회용 사본과 GitHub 대역을 상대로 실제 명령을 처음부터 끝까지 실행합니다. 후보, 노트, 이슈 댓글, 모든 ref를 보여 주고 실제로는 아무것도 쓰지 않습니다.

`--dry-run`은 가져온 객체까지 포함해 아무것도 쓰지 않습니다. 종료 코드: `0` 완료, `1` 거부(변경 없음), `2` 사용법 오류, `3` 도중 실패(마무리 방법을 메시지에 출력), `4` git 또는 GitHub를 읽을 수 없음. `watch`와 `resume`은 모두 끝났으면 `0`, 단계가 실패했거나 기록과 모순되면 `1`, 읽을 수 없으면 `4`, 다음 단계에 사용자나 `resume`이 필요하면 `5`, 기다리는 중이면 `6`을 반환합니다.

## 개발

```bash
bun run check   # Biome 포맷·import·lint + TypeScript
bun test        # 전체 테스트
# 개발용: 설치된 스냅샷이 아니라 이 체크아웃을 검증합니다.
bun run cli -- config validate config/parang.example.toml
```

`CI` 워크플로는 모든 PR(draft·stacked·fork PR 포함)을 열거나 갱신하거나 다시 열 때, 그리고 `develop`과 `main`에 push될 때(병합 결과 검증) `Check`, `Test`(x86-64), `Test (arm64)`를 실행합니다. 따라서 기능 브랜치의 커밋은 PR 실행으로 한 번만 검증됩니다(`main`으로 가는 승격 PR의 릴리스 커밋도 똑같이 검증합니다). PR 없이 브랜치만 push하면 CI가 돌지 않고, CI는 항상 PR의 head 커밋을 검증하므로 PR 설명이나 대상 브랜치를 바꿔도 다시 돌지 않습니다. fork PR은 GitHub의 fork 규칙(읽기 전용 토큰, secret 없음, 기본 설정에서는 첫 기여자 승인 필요)으로 실행됩니다. PR에 merge conflict가 있는 동안 GitHub는 PR 실행을 시작하지 않습니다. 대상 브랜치를 바꾸거나 base 쪽을 고쳐 충돌이 풀려도 실행은 시작되지 않으며, 충돌이 풀린 뒤 PR 브랜치에 새로 push해야 실행이 시작됩니다. Tag push는 자동 CI에서 제외하고 수동 실행은 유지하지만, 수동 실행의 체크는 PR의 체크로 인정되지 않습니다. 취소는 이벤트와 PR/ref별로 분리됩니다. `Check`는 checksum으로 고정한 actionlint와 러너의 ShellCheck로 워크플로와 그 안의 `run:` 스크립트도 검사합니다.

CI는 가상의 merge 결과가 아니라 PR의 실제 head 커밋(`develop`·`main`에서는 push된 커밋)을 checkout해 검증합니다. 기존 브랜치도 새 정책을 사용하려면 갱신된 워크플로를 포함해야 합니다. 테스트를 추가할 때는 출력 문구보다 **관찰 가능한 동작, 실패 경로, 상태·권한 유지**를 우선합니다.

```text
src/cli/             CLI · control plane · worker · update 진입점
src/config/          config.toml 읽기 · 검증
src/control/         대시보드 · CLI · 채팅이 함께 쓰는 제어 동작
src/contracts/       공유 계약 · 식별자
src/github-user/     GitHub 관찰 · 인증 · CI 증거 · 게시
src/http/            Dashboard · webhook · HTTP/control API
src/ingress/         GitHub · Slack · Discord 접수
src/notifications/   알림 outbox · 전송
src/observability/   로그 · 메트릭
src/review/          리뷰 결과 · 렌더링
src/runtime/         GJC 실행 · 샌드박스 · 프로세스 · review workspace
src/storage/         SQLite 스키마 · 요청 · claim · 게시 상태
src/workers/         스케줄링 · 회수 · 정리
config/              예제 설정
docs/                내부 구조 · 대시보드 · CLI · 운영 가이드
scripts/             설치 프로그램 · 릴리스 스크립트
systemd/             시스템·사용자 서비스 템플릿과 stager
test/                동작·회귀·프로세스 통합 테스트
```

---

<div align="center">

**관찰은 계속. 실행은 명시적으로. 완료는 증거로.**

Built with [GJC](https://github.com/Yeachan-Heo/gajae-code), [Bun](https://bun.sh), TypeScript & SQLite.\
[MIT License](LICENSE)

</div>
