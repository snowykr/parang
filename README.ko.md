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

</div>

---

## 왜 Parang인가

리뷰 봇의 어려운 부분은 코멘트를 쓰는 것만이 아닙니다. **어떤 커밋을 검토했는지, 요청이 아직 유효한지, 이미 게시했는지, 중단된 작업을 다시 실행해도 되는지**까지 알아야 합니다.

Parang은 그 운영 상태를 SQLite에 보관합니다. 모델의 “리뷰를 끝냈다”는 말 대신 GitHub의 게시 증거를 확인하고, 운영자의 Stop을 단순한 프로세스 종료와 구분합니다.

| 기능 | 실제로 하는 일 |
| :--- | :--- |
| **요청부터 게시까지** | 리뷰 요청·PR head·CI를 관찰하고, 실행 가능한 작업을 큐에 넣습니다. |
| **다각도 GJC 리뷰** | Critic들이 다섯 축을 검토하고, GJC가 구조화된 분석을 반환하면 Parang이 통합 리뷰를 렌더링하고 게시합니다. |
| **커밋에 묶인 판단** | 요청·정책·CI·게시 결과를 head와 함께 검증합니다. 오래된 관찰로 새 작업을 승인하지 않습니다. |
| **독립적인 두 프로세스** | 웹과 관찰은 control plane, 모델 실행은 worker가 맡습니다. 한쪽의 재시작이 다른 쪽의 재시작을 요구하지 않습니다. |
| **운영자가 잡는 브레이크** | Stop, 명시적 Retry, 우선순위, 동시성 조정, 완료·중단 카드 숨기기를 제공합니다. |
| **선택적인 연결** | 기본은 polling. GitHub webhook, 서명 검증된 Slack·Discord ingress, 알림 채널을 추가할 수 있습니다. |

> **Parang은 리뷰 서비스입니다.** PR을 자동 병합하는 서비스가 아니며, 모델 검토가 사람의 최종 판단을 대체하지 않습니다.

## 동작 구조

```mermaid
flowchart LR
    GH[GitHub PR · 요청 · CI] --> CP[Control plane]
    IN[Dashboard · CLI · Chat] --> CP
    CP <--> DB[(SQLite · WAL)]
    DB <--> WK[Review worker]
    WK --> GJC[GJC · 검토 및 종합]
    GJC --> RV[GitHub native review]
    RV --> CP
    CP --> OUT[Dashboard · Metrics · 알림]
```

| 프로세스 | 책임 | 실행 명령 |
| :--- | :--- | :--- |
| **Control plane** | PR/CI/게시 관찰, 접수, dashboard, ingress, 알림 | `parang daemon` |
| **Review worker** | durable claim, GJC 실행, heartbeat, workspace 정리 | `parang review-worker` |

두 프로세스는 같은 DB와 설정을 사용합니다. DB 하나당 control plane 하나와 worker 하나를 운영하며, 중복 worker는 파일 잠금으로 차단합니다.

### 검토 범위

기본 [리뷰 프롬프트](src/runtime/gjc-review-prompt.txt)는 다음 다섯 축을 다룹니다. 축마다 지적을 만들어 내는 방식이 아니라, **근거가 있는 실제 결함만** 최종 finding으로 남기도록 지시합니다.

정책은 초기 critic을 정확히 다섯 명으로 정하고, 결론을 공유하기 전에 독립적인 초기 분석을 제출하도록 요구합니다. 담당 축은 최소 책임이지 조사 범위의 상한이 아닙니다. SDK 호스트는 ID A1–A5와 명시적인 `inheritContext: none`을 사용하는 단일 초기 배치, 서로 다른 다섯 critic의 성공한 yield 제출과 완료, 최종 메시지 및 인계 시 미완료 자식 작업이 없음을 기계적으로 확인합니다. 초기 분석 완료 전 추가 배치나 critic 조작·재개는 실행을 무효화하며, 초기 작업이 실패하면 새로운 호스트 시도가 필요합니다. 초기 성공 후 사실 확인은 기존 critic 문맥을 재사용할 수 있습니다. 이 검사는 배정·제출·완료의 증거이지 의미상 독립성, 충분한 조사나 누락 방지를 보장하지 않습니다. 조정은 다수결이나 중복 조사 대신 범위가 명확한 사실 확인과 중요한 충돌·고영향 후보 기각에 대한 독립 반증을 사용합니다. 영속 데이터가 바뀌는 경우 base가 남긴 상태를 head의 시작·복구 경로에 대입하고 중단 시점과 guard 실행 순서를 확인합니다. 구조화된 결과와 불변 소스 인용 검증은 계속 코드가 강제합니다.

각 레인은 `critic` 모델 역할을 사용합니다. Parang은 실행하는 동안 일회성 리뷰 체크아웃의 `.gjc/agents/critic.md`에 읽기 전용 [PR 코드 리뷰 critic 계약](src/runtime/gjc-review-critic.txt)을 두어, 프로젝트 에이전트 탐색을 통해 GJC에 내장된 계획 검토용 critic 계약을 대신합니다. 이 파일은 실행이 끝나면 지우며, 공유 프로바이더 상태와 프리셋 매핑은 바꾸지 않습니다. 체크아웃이 가져온 커스터마이징이 있으면 아무것도 덮어쓰거나 실행하거나 지우지 않고 실행을 실패시킵니다. 대상은 `.gjc/` 안의 `agents` 외 항목, 실제 디렉터리가 아닌(예: 심볼릭 링크) `.gjc`나 `.gjc/agents`, `.agent/SYSTEM.md`, `.agents/SYSTEM.md`, `.gemini/system.md`, 이미 있는 `.gjc/agents/critic.md`, `.gjc/agents` 안의 심볼릭 링크 Markdown 파일, 그리고 그 안에서 `name: critic`을 선언한 Markdown 역할 파일입니다. 이 역할에서는 내용을 바꾸는 LSP 도구를 빼고, 셸은 읽기 전용 Git 명령으로만 제한합니다. 부모 프롬프트와 critic 계약은 모두 리뷰 정책 식별자에 반영됩니다.

| 축 | 확인하는 것 |
| :--- | :--- |
| **Intent & Contract** | 변경 의도, 정책, API·데이터 계약 |
| **Correctness & Failure** | 상태 전이, 동시성, 재시도, 부분 실패 |
| **Security & Trust** | 인증·인가, 비밀정보, 입력과 실행 권한의 경계 |
| **Verification & CI** | 테스트의 실효성, 경계 조건, 해당 head의 CI |
| **Context & Platform** | 기존 시스템과의 연결, 배포·플랫폼 적합성 |

### 게시 방식은 시작 전에 결정합니다

| 새로 조회한 PR 상태 | 게시 방식 |
| :--- | :--- |
| 다른 사람의 PR이고 현재 내게 리뷰가 요청됨 | `APPROVE` 또는 `REQUEST_CHANGES` |
| 내 PR이고 `commentOnSelfReview = true` | `COMMENT` 리뷰 + 본문의 검토 결과 |
| 다른 사람의 PR이고 현재 내게 리뷰 요청이 없음 | `COMMENT` 리뷰 + 본문의 검토 결과. 단, 그 PR에 내가 남긴 `COMMENT` 외 마지막 리뷰가 dismiss되지 않은 `CHANGES_REQUESTED`면 `APPROVE` 또는 `REQUEST_CHANGES` |
| 내 PR이고 `commentOnSelfReview = false` | 자체 리뷰 게시를 허용하지 않음 |

`COMMENT`는 이슈 댓글이나 정식 승인이 아니라 **특정 커밋에 묶인 GitHub 네이티브 리뷰**입니다. GitHub은 내가 남긴 `CHANGES_REQUESTED`를(어느 head에 남겼든) 내가 이후 `APPROVED`나 `CHANGES_REQUESTED`를 다시 제출할 때까지 병합 차단으로 유지하며, 이후의 `COMMENT`로는 풀리지 않습니다. 그래서 그 차단이 남아 있으면 요청받지 않은 리뷰도 정식 리뷰로 게시합니다. 승인 결과면 차단이 풀리고, 변경 요청 결과면 차단이 그대로 유지됩니다. dismiss된 리뷰는 더 이상 차단하지 않으며, 그 이전의 `CHANGES_REQUESTED`도 되살아나지 않습니다. 차단은 이후 리뷰가 실제로 게시되어야 풀리므로, 재리뷰가 대기열에 들어가지 못한 PR은 누군가 리뷰를 dismiss할 때까지 차단된 채로 남습니다. GJC와 critic은 분석만 수행합니다. Parang은 정확한 head에 대응하는 구조화된 결과와 소스 인용을 검증하고, 두 게시 방식에 동일한 표준 렌더러를 적용한 뒤 호스트가 소유하는 v2 마커 하나를 추가합니다. 결정론적인 `gh api` 리뷰 POST는 영속적인 게시 펜스 뒤에서만 실행됩니다. 출력이 잘못되었거나 권한이 바뀌었거나 증거가 없으면 게시하지 않습니다. POST 성공 여부가 불확실하면 자동으로 두 번째 POST를 보내지 않고 조정(reconciliation)으로 넘깁니다. 요청 메타데이터를 검증할 수 없으면 게시 방식을 추측하지 않습니다.

SDK는 코디네이터에게 읽기·검색, 허용된 Git 조회, critic 위임만 허용하고, critic에게는 범위가 제한된 읽기 전용 셸 명령 접두사만 줍니다. GitHub 문맥은 자격 증명을 가진 모델 셸이 아니라 호스트가 제공합니다. 일반 셸 명령, 외부 게시 도구, 확장 기능, MCP 자동 로드는 코디네이터에게 노출되지 않습니다. Linux Bubblewrap은 코디네이터와 모든 critic이 물려받는 파일시스템 보기를 추가로 제한합니다. 다른 리뷰의 체크아웃과 보존된 호스트 분석은 부모 경로·심볼릭 링크·Git 파일 인자로도 읽을 수 없습니다. 허용된 체크아웃, 신뢰하는 런타임·시스템 파일, 시도별로 비밀을 걸러 낸 프로바이더 뷰, 비공개 임시 파일, 이번 시도의 SDK 체크포인트·소켓만 보이며, 실제 프로바이더 디렉터리는 마운트하지 않습니다. 격리에 실패하면 실행을 거부하며 격리 없이 실행하는 대체 경로는 없습니다. 프로바이더 통신을 위한 네트워크는 열려 있고, 같은 사용자 권한의 신뢰된 실행 파일·프로바이더 상태·SDK 내부 구현은 여전히 신뢰 경계 안에 있습니다. 서비스 계정도 그에 맞게 분리하세요. 리뷰 런타임은 PR 코드나 테스트를 실행하지 않습니다.

비공개 진단 자료는 `PARANG_WORKSPACE_ROOT/.review-diagnostics`에 남아 실패한 체크아웃을 정리해도 보존됩니다. 크기가 제한된 실행 메타데이터와, 가능한 경우 비밀정보를 가린 스키마 유효 최종 분석만 남기며, 중간 추론·도구 원문·프로바이더 상태는 남기지 않습니다. SDK가 만드는 텍스트 캐시는 시도별 비공개 영역에 두고, SDK의 원본 사후 분석 로그는 리뷰 뷰에서 쓸 수 없습니다. 리뷰 뷰에는 비밀이 아닌 프로바이더 설정만 들어갑니다. 실제 프로바이더 저장소는 호스트 측 auth broker가 소유하며, 리뷰는 그 broker의 루프백 엔드포인트와 bearer 토큰, 비밀이 아닌 시작 스냅샷만 비공개 stdin 채널로 받은 뒤 broker를 통해 자격 증명을 얻습니다. 갱신된 자격 증명은 호스트 저장소에만 남으므로 자격 증명이 든 프로바이더 파일은 마운트되지 않습니다. `<GJC_CODING_AGENT_DIR>/.env`의 변수를 가리키는 저장된 자격 증명은 샌드박스가 아니라 그 호스트 broker가 해석합니다. 그 파일에 변수로만 있고 이를 가리키는 저장된 자격 증명이 없는 키는 리뷰에서 쓸 수 없습니다. worker 전용 프로필을 사용하세요.

잠정적인 경계: 취소와 정체 감지가 호스트에서 보이는 자식 PID에 의존하므로, 리뷰는 호스트 PID 네임스페이스와 호스트가 마운트한 `/proc`을 그대로 씁니다. worker, 리뷰 프로세스, auth broker는 `PR_SET_DUMPABLE=0`을 설정하므로 `kernel.yama.ptrace_scope=0`이어도 같은 UID의 다른 프로세스는 `/proc/<pid>/{mem,root,fd,environ}`에 접근할 수 없습니다. `stat`과 `cmdline`은 계속 읽을 수 있습니다. 이는 PID 네임스페이스 격리가 아니며 호스트의 PID 항목은 그대로 보입니다. dumpable 설정을 적용하지 못하는 경우에 대비해 `kernel.yama.ptrace_scope>=1`을 배포 전제 조건으로 두세요. 잘못된 출력은 기각 메타데이터와 digest로만 남깁니다. 보존 기간과 해석상의 한계는 [운영 문서](docs/rollout-runbook.md#retained-review-diagnostics)를 참고하세요.

## 시작하기

**Parang은 웹 대시보드로 사용하는 것을 권장합니다.** 터미널에서는 최초 설치·인증·서비스 기동만 준비하고, 저장소 등록·리뷰 요청·큐 관리는 브라우저에서 진행하세요.

**설치 → 대시보드 접속 → 저장소 등록 → 리뷰 요청과 관리**

아래 안내는 저장소를 등록하지 않은 상태로 시작하므로, 리뷰 작업을 활성화하기 전에 대시보드부터 확인할 수 있습니다. CLI 리뷰 명령은 선택적인 대안이며 필수 단계가 아닙니다.

### 준비물

- **Linux x86-64 또는 ARM64 / glibc** — native process 구현은 시스템 동적 로더를 통해 `libc.so.6`을 로드합니다. CI는 Ubuntu 24.04에서 실행됩니다.
- **Bun 1.4.0 이상** — 고정된 GJC SDK의 요구 버전이며 CI는 Bun 1.4.2를 사용합니다.
- **Git + GitHub CLI (`gh`)**
- native 자식 프로세스 관리를 위한 PATH상의 **Linux `setsid` (util-linux)** — 개발용 TLS 테스트에는 OpenSSL도 필요합니다.
- **Bubblewrap (`bwrap`)** 및 비특권 user/mount namespace 생성 권한 — Ubuntu에서는 `bubblewrap`을 설치합니다. worker 서비스의 `NoNewPrivileges` 환경에서도 격리가 없거나 동작하지 않으면 실행을 거부합니다.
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

사용자 prefix 설치 프로그램은 런타임 소스·자산 전체를 복사하고 운영 의존성을 `<prefix>/lib/parang`에 설치합니다. `<prefix>/bin/parang`은 이 체크아웃을 가리키는 별칭이나 링크가 아닌 실제 실행 파일입니다. 번들된 GJC 엔진의 최소 요구 버전에 맞춰 PATH에 **Bun 1.4.0 이상**을 두세요(CI는 1.4.2로 고정). 설치한 뒤에는 어느 디렉터리에서나 명령을 쓸 수 있으며, Node만으로는 실행되지 않습니다. 레지스트리 배포, 관리자 권한, 서비스, 전역 런타임 설정은 필요하지 않습니다. 기존 설치는 덮어쓰지 않으므로, 업그레이드할 때는 새 prefix에 설치하고 PATH를 바꾼 뒤 이전 prefix만 지우세요. 기본 설치를 제거하려면 `$HOME/.local/bin/parang`과 `$HOME/.local/lib/parang`을 삭제합니다. 개발용으로 소스에서 직접 실행할 때는 `bun run cli -- <command>`를 씁니다.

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

이 구성에는 chat이나 webhook 비밀정보가 필요하지 않습니다. 대시보드에서 추가한 저장소는 기본적으로 polling을 사용합니다. 고급 설정은 [예제 설정](config/parang.example.toml)을 참고하세요. 예제 파일의 Slack·Discord 항목은 실제로 사용할 때만 추가합니다. 채팅의 `review <PR URL>`은 대시보드의 **Queue review**와 같은 수동 요청입니다(읽을 수 있는 PR이면 무엇이든, CI를 기다리지 않음). `status [job-id]`는 대기·실행 중인 리뷰 작업을 보여 주고, `cancel <job-id>`는 대시보드의 Stop처럼 그 작업을 멈춥니다(이미 GitHub에 리뷰를 게시하고 있는 작업은 멈출 수 없으며, 채팅이 그렇게 알려 줍니다).

저장소와 저장소 설정, 동시 실행 수는 DB에 저장되며 대시보드나 `parang repo ...`로만 관리합니다. `config.toml`에는 프로세스 연결 설정(`providers.github.apiUrl`, `gjc.preset`, chat ingress 허용 목록)만 둡니다. 예전 파일에 남은 `[[repositories]]`나 `maxConcurrentReviews`는 경고를 남기고 무시합니다. 알림 대상은 `[notifications]` 테이블이 아니라 `parang.env`(`PARANG_DISCORD_WEBHOOK_URL`, `PARANG_SLACK_WEBHOOK_URL`, `PARANG_TELEGRAM_BOT_TOKEN`과 `PARANG_TELEGRAM_CHAT_ID`)에 둡니다. 리뷰가 실패로 끝나면 설정된 대상마다 메시지가 한 번 갑니다: `Review failed: <PR URL> (job <id>, <code>)`. 예외는 POST 결과가 아직 확정되지 않은 리뷰(`publication_reconciliation`)입니다. 나중에 게시된 것으로 밝혀질 수 있기 때문이며, reconciliation이 POST가 없었다고 확인하면 그때의 `publication_absent` 실패를 알립니다. 취소된 리뷰는 알리지 않습니다.

### 3. 인증과 실행 환경

아래 환경을 **두 실행 터미널에 동일하게 적용**합니다. 운영 시에는 서비스 전용 계정과 보호된 환경 파일을 사용하세요.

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

다른 프리셋을 사용하려면 설정 파일에 다음 테이블을 추가합니다. 이름은 전용 GJC 디렉터리에 실제로 설정된 프리셋과 일치해야 합니다. 그 디렉터리에 없는 프리셋이면 worker는 시작하지 않고 찾은 프로필 목록을 알려 줍니다. `PARANG_GJC_AGENT_DIR`이 설정되어 있으면 `parang config validate <path>`도 같은 검사를 합니다.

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

1. **Settings → Add repository**를 열고 정식 공개 GitHub 저장소 URL 하나를 입력합니다. 예: `https://github.com/Yeachan-Heo/gajae-code`. 대시보드가 URL에서 로컬 ID, External ID, Owner, 저장소 이름을 도출합니다. **Default branch**의 기본값은 `main`이며, 저장소의 기본 브랜치가 다르면 변경할 수 있습니다.

   **Automatic reviews**는 체크해 둡니다. **Require passed CI**와 **Comment on self review**는 기본으로 켜져 있으므로 원하는 정책을 확인한 뒤 **Add repository**를 누릅니다.

2. 직접 리뷰를 요청하려면 **Reviews → Manual review request**에서 전체 PR URL을 붙여 넣고 **Queue review**를 누릅니다. 설정된 GitHub 계정이 읽을 수 있는 설정 호스트의 PR이면 저장소가 목록에 있든 없든, 자동 리뷰가 켜져 있든 꺼져 있든 리뷰합니다. 추가하지 않은 저장소는 목록에 넣지 않은 채 한 번만 기록되고, 리뷰는 평소처럼 PR 카드로 보입니다. 마지막 확인 시점에 계정이 리뷰어로 요청되어 있거나 그 PR에 계정이 남긴 `COMMENT` 외 마지막 리뷰가 dismiss되지 않은 `CHANGES_REQUESTED`면 정식 리뷰를, 아니면 `COMMENT` 리뷰를 게시합니다(계정 자신의 PR에는 항상 `COMMENT`). 요청할 때마다 새 리뷰를 시작합니다. 이미 리뷰한 head여도, base나 설명이 그대로여도 마찬가지입니다. 다만 같은 head·base의 리뷰가 이미 대기·실행 중이면 두 번째 리뷰를 넣지 않고 그 리뷰의 job을 알려 줍니다. 대기 중인 자동 리뷰는 같은 job 그대로 수동 요청이 넘겨받고, 이전 head나 base의 리뷰는 새 리뷰로 대체됩니다. 요청은 Retry처럼 그 PR의 Stop도 풉니다. PR이 닫혔거나 병합된 경우, 현재 head의 리뷰 POST 결과가 아직 확정되지 않은 경우(두 번 게시될 수 있으므로)에만 아무것도 넣지 않고 이유를 알려 줍니다. 없거나 접근할 수 없는 PR은 그렇게 알려 줍니다.
3. **Overview**에서 **Queued**, **In progress**, **Completed**, **Inactive** 카드를 확인합니다. 카드 상태에 따라 중단·재시도, 대기 작업 우선순위 조정, 완료·중단 카드 숨기기를 사용할 수 있습니다. 동시 실행 목표값도 여기서 조정합니다.

**카드 정렬:** **Updated** 줄 오른쪽 버튼으로 상태별 열 안의 **Newest first**(최신순, 기본값)와 **Oldest first**(오래된순)를 전환합니다. 화면 갱신 시각이 아닌 기록된 카드 활동 시각을 기준으로 정렬합니다. 자동 갱신과 탭 전환 중에는 선택을 유지하며 페이지를 다시 열면 최신순으로 시작합니다. 기록된 시각이 없는 카드는 항상 마지막에 표시합니다. 화면 순서만 바꾸며 워커 우선순위나 실행 순서는 변경하지 않습니다.

**Reviews → Review executions**는 이전 controller session ID 대신 실제 워커 실행 이력을 최대 200개 표시하며, 실행 중인 작업이 먼저 나옵니다. 탭이 보이는 동안 5초마다 갱신되고, 각 행에서 해당 시도의 상태·안전하게 분류된 실패 사유·워커 시작 및 종료 시각(브라우저 현지 시간대)과 GitHub에서 확인된 리뷰 링크를 볼 수 있습니다. **Comment review**는 승인이 아니며, 검증된 결과가 없는 **Completed**도 게시 성공을 뜻하지 않습니다. 재시도 이력은 별도 행으로 유지합니다. 에이전트·lane별 세부 진행률과 원본 로그는 이 목록에 제공하지 않습니다. **Stop**은 표시된 실행 시도에만 적용되며, 대기 요청은 Overview에서 확인합니다.

이 흐름에서는 CLI 리뷰 명령이 필요하지 않습니다. 유효한 GitHub 리뷰 요청도 자동으로 처리하지만, 목록에 있고 **Automatic reviews**가 켜진 저장소에서 설정된 계정 자체에 리뷰를 요청한 경우에만 그렇습니다. 계정이 속한 팀에 요청한 리뷰는 처리하지 않습니다.

**저장소 목록:** 목록의 저장소마다 **Automatic reviews** 스위치, **Require passed CI**, **Webhook**, **Self-review COMMENT**, **CI source**, **Required checks**(한 줄에 하나) 설정과 **Remove** 버튼이 있습니다. **Required checks**는 반드시 있어야 할 체크 이름을 더할 뿐입니다. **Require passed CI**가 켜져 있으면 자동 리뷰는 그 head의 모든 체크가 통과하거나 건너뛰어질 때까지 기다리며, 목록의 체크는 그중에 정확히 한 번씩 있어야 합니다. 조건을 목록의 체크로 좁히는 것이 아니며, 체크가 하나도 없는 head는 통과하지 못합니다. 따로 빼 주는 체크가 없으므로, 리뷰가 게시되어야 통과하는 체크가 있는 저장소의 자동 리뷰는 계속 기다립니다. 그런 저장소에서는 **Queue review**를 쓰거나 Require passed CI를 끄세요. 설정과 관계없이 자동 리뷰는 head의 체크가 실행 중인 동안 기다리고, 수동 리뷰는 어느 쪽도 기다리지 않습니다. Require passed CI, Self-review COMMENT, CI source, required checks를 바꾸면 `repo update`와 마찬가지로 이전 설정으로 대기·실행 중이던 리뷰가 새 설정으로 다시 대기열에 들어갑니다(실행 중이던 리뷰는 중단된 뒤 다시 실행됩니다). 리뷰 POST가 이미 펜스된 리뷰는 재조정이 마무리합니다. 자동 리뷰를 끄면 저장소와 나머지 설정은 목록에 그대로 두고 새 자동 리뷰를 멈추며 webhook도 끕니다. 자동 리뷰를 다시 켜도 webhook은 다시 켜지지 않으니 **Webhook** 설정이나 `repo update <id> --use-webhook true`로 켭니다. 자동 리뷰가 꺼진 저장소에서는 webhook을 켤 수 없으며 두 방법 모두 거절합니다. webhook을 설정하지 못하면(예: `PARANG_GITHUB_WEBHOOK_URL` 미설정) 그 이유가 **Webhook** 설정 아래와 `repo show`(`runtime.repositories[].webhookLastError`)에 표시됩니다. **Remove**는 저장소를 목록에서 뺍니다. 어느 쪽도 이미 대기·실행 중인 리뷰를 취소하지 않으며(취소는 리뷰별 Stop으로 합니다. PR을 닫으면 그 리뷰는 끝납니다), 수동 리뷰도 계속 됩니다. 대기·실행 중인 리뷰 없이 CI나 승인을 기다리던 리뷰 요청은 자동 리뷰가 꺼져 있거나 저장소를 뺀 동안 보드에서 사라지고, 다시 켜면 돌아옵니다. 뺀 저장소를 **Add repository**나 `repo add`로 다시 추가하면 같은 id·설정·이력을 가진 저장소가 목록에 돌아옵니다. 자동 리뷰가 켜진 저장소의 GitHub 조회가 실패하면(예: 저장소가 삭제됐거나 계정이 접근 권한을 잃어 *repository not found or not accessible*로 표시) 목록의 저장소 이름 아래에 어떤 조회가 실패하는지와 마지막 성공 시각이 나오고, `parang repo show <id> --json`의 `runtime.repositories[0].discoveryErrors`에도 같은 내용이 나옵니다. 다른 저장소는 매 주기 그대로 조회합니다.

**Stop 보호:** 두 탭 모두 화면에 표시된 실행 시도만 중단합니다. Overview의 대기 요청 취소는 해당 대기 상태가 그대로인 경우에만 적용되며, 확인 전에 실행이 시작되거나 재시도되면 새 작업을 중단하는 대신 거부합니다. 충돌 시 새로고침 후 현재 카드를 확인하세요.

**신규 리뷰 일시정지:** Overview의 동시 실행 목표값을 **0**으로 저장합니다. 수동 요청과 Retry를 포함한 유효한 PR은 큐에서 대기하고, 이미 실행이 승인된 리뷰는 정상적으로 완료됩니다. **1–32**로 올리면 워커 재시작 없이 기존 폴링으로 재개됩니다. PR 탐색·CI 관측·웹훅·대시보드는 계속 동작합니다.

대시보드에 저장한 목표값은 재시작 후에도 유지되며, 저장값이 없으면 워커는 한 번에 최대 **3**개 리뷰를 실행합니다. 설정 파일에는 동시성 설정이 없습니다.

> **실제 동작 주의:** 자동 리뷰가 켜진 저장소를 추가하면 실행 중인 worker가 기존의 유효한 리뷰 요청을 처리할 수 있습니다. **Queue review**는 미리보기가 아니라 실제 수동 요청이며, 대시보드 수동 접수는 CI·draft 접수 제한을 우회할 수 있습니다. head·정책 검증은 유지되며, 수동 요청은 Retry처럼 그 PR의 Stop을 풉니다.

<details>
<summary><strong>선택 사항: 스크립트·터미널용 CLI</strong></summary>

CLI는 외부 에이전트가 사용할 수 있는 데몬 클라이언트입니다. help는 데몬·설정·DB·자격증명 없이 동작합니다. 데몬 환경에 별도의 긴 무작위 `PARANG_CONTROL_TOKEN`을 설정해 machine API를 활성화한 뒤, CLI에는 해당 토큰과 데몬 URL만 전달하세요.

```bash
parang --help
parang repo update --help
export PARANG_CONTROL_URL=https://localhost:8787
export PARANG_CONTROL_TOKEN='<데몬과 동일한 전용 토큰>'
parang repo add YOUR_ORG/YOUR_REPO --id YOUR_ORG/YOUR_REPO --json
parang repo show YOUR_ORG/YOUR_REPO --json
parang repo list --json
parang repo update YOUR_ORG/YOUR_REPO --require-passed-ci true --json
parang repo update YOUR_ORG/YOUR_REPO --require-passed-ci false --json
parang repo update YOUR_ORG/YOUR_REPO --use-webhook true --json
parang repo update YOUR_ORG/YOUR_REPO --use-webhook false --json
parang repo update YOUR_ORG/YOUR_REPO --enabled false --json
parang repo update YOUR_ORG/YOUR_REPO --enabled true --json
parang review request https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --json
parang review status https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --limit 20 --offset 0 --json
parang review list --repo YOUR_ORG/YOUR_REPO --state RUNNING --limit 20 --offset 0 --json
parang review list --repo YOUR_ORG/YOUR_REPO --state QUEUED --limit 20 --offset 0 --json
parang review show '<job-id>' --json
parang runtime concurrency get --json
parang runtime concurrency set 3 --json
parang runtime concurrency set 0 --json
```

동시 실행 수는 **0부터 32까지**의 영속적인 동시 PR 한도이며, 리뷰 하나 안의 하위 에이전트 수가 아닙니다. 0이면 새 리뷰를 시작하지 않고, 값을 줄이면 진행 중인 리뷰는 취소되지 않고 끝까지 실행됩니다.

`review status`는 `github.com` PR URL(또는 등록된 엔터프라이즈 호스트·저장소와 정확히 일치하는 식별자)에 대해 데몬이 가진 증거만 읽습니다. 저장소 등록, 대기열 추가, 비공개 PR 정보 조회, GitHub 접근 권한 확인은 하지 않습니다. `remoteAccess: not_checked`는 원격 PR이 없는지, 비공개인지, 접근할 수 없는지를 실시간으로 구분할 수 없다는 뜻입니다. `never_seen`과 `registration`은 알 수 없는 PR과 등록되지 않은 저장소를 구분하고, `registered_no_review`는 관찰된 PR에 작업이 없다는 뜻입니다. `stale_head`는 이전 head의 작업만 있다는 뜻입니다. `observedHead`에는 출처와 관찰 시각이 함께 나오며, **GitHub의 현재 head를 보장하지 않습니다**. `currentJob`은 그 head의 가장 최근 요청으로, 이력 페이지와 무관합니다. `latestJob`은 이전 head를 가리킬 수 있습니다. `history.hasMore`로 범위를 나눠 페이지를 조회합니다. 네이티브 시도와 게시 식별자·상태·대상·판정은 기록되어 있을 때 표시됩니다. 완료된 작업만으로는 리뷰가 게시되었다는 증거가 되지 않으며, 원본 오류나 토큰은 반환하지 않습니다. PR 링크가 기준 링크이며, 이 로컬 조회에서는 리뷰별 URL을 제공하지 않습니다.

마지막 요청 관찰과 CI 관찰의 시각이 같은데 head가 서로 다르면, `review status`는 순서를 추측하지 않고 `ambiguous_head`를 보고하며 `observedHead.sha`와 `currentJob`을 null로 둡니다. 마찬가지로 GitHub 호스트가 바인딩되지 않은 저장소의 과거 작업은 호스트를 명시적으로 바인딩할 때까지 `pullRequestUrl`이 null입니다.

게시 필드는 작업의 현재 evidence epoch만 나타냅니다. 작업을 더 새로운 요청에 재사용하면 이전 게시 기록은 보존되지만 CLI 리뷰 조회에는 표시되지 않습니다.

CLI와 대시보드는 기존 명시적 수동 리뷰 접수 동작을 포함해 동일한 데몬 제어를 사용합니다. 자동 접수에는 저장소 CI 정책이 계속 적용되며 CLI에 새로운 force/bypass 옵션은 없습니다. 접수 성공은 리뷰 완료가 아닙니다. `review request`는 `{outcome, jobId, message, jobs}`를 반환합니다. `accepted`는 새 리뷰를 대기열에 넣었다는 뜻이고(이미 리뷰했거나 실패·취소·중단된 head도 마찬가지), `live`는 PR의 현재 head·base에서 이미 대기·실행 중인 리뷰 `jobId`가 요청에 답하므로 아무것도 넣지 않았다는 뜻입니다(대기 중인 자동 리뷰는 같은 job 그대로 넘겨받습니다). PR이 닫혔거나 병합된 경우(`closed`), 현재 head의 리뷰 POST 결과가 아직 확정되지 않은 경우(`publication_unresolved`), 읽는 동안 PR이 바뀐 경우(`stale`)에는 아무것도 넣지 않고 이유를 담은 메시지와 함께 `CONFLICT`(종료 코드 4)로 끝납니다. base나 설명이 바뀌어도 자동으로 다시 대기열에 넣지 않으니 리뷰를 다시 요청하세요. 반환 outcome과 작업 상태를 확인하고, 연결 실패 후 변경 명령을 자동 재전송하지 마세요.

취소에는 `review show`가 반환한 `cancellation` 식별자를 사용합니다. 실행 중에는 `review cancel <job-id> --attempt <n>`, 대기 중에는 `--queued-at <timestamp> --after-attempt <n>`이 필요합니다. 오래된 식별자는 새 작업을 중단하지 않고 충돌합니다. `review retry <job-id>`는 실패·취소·중단되었거나 지연 대기 중인 리뷰를 PR의 현재 head에서 새 시도로 대기열에 넣고, 워커가 곧바로 가져갑니다. 리뷰가 이미 대기·실행 중이거나 게시된 경우, 리뷰 POST 결과가 아직 확정되지 않은 경우, PR이 닫힌 경우에는 아무것도 넣지 않고 `CONFLICT`(종료 코드 4)로 끝납니다. 확정되지 않은 POST는 보통 조정 과정에서 정리됩니다. 정리되지 않는다면(예: 토큰을 다른 계정으로 바꾼 뒤) 먼저 GitHub에서 PR을 확인하고, 그 head에 Parang 리뷰가 게시되지 않았을 때만 `review retry <job-id> --unresolved-post`를 실행하세요. 이 명령은 PR의 가장 최근 시도 head의 POST를 게시되지 않은 것으로 기록하고 감사 기록을 남긴 뒤 재시도를 대기열에 넣습니다(리뷰가 이미 게시되어 있었다면 두 번째 리뷰가 게시됩니다). 그사이 PR에 새 head가 생겼다면 거절되고 아무것도 기록되지 않습니다. 새 head는 옵션 없는 `review retry <job-id>`로 리뷰합니다. `repo update <id> --enabled false|true`는 자동 리뷰를 끄고 켭니다. `repo remove`는 저장소를 목록에서 빼고 알려진 webhook 정리를 요청합니다. 대기·실행 중인 리뷰는 계속되고 수동 리뷰도 되며 이력은 남고, `repo add`로 다시 목록에 넣을 수 있습니다. `repo list`는 목록에 있는 저장소만 보여 줍니다. Webhook 변경은 조정 대기 중 `pending`을 반환할 수 있습니다.

리뷰 조회는 대시보드의 제한된 활성 카드 목록이 아닌 완료 작업을 포함한 durable job을 조회합니다. `review list --limit 200 --offset 0`으로 최신 요청부터 페이지를 조회하며 limit 최댓값은 500입니다. 필터는 페이지 분할 전에 적용하고 `review show <job-id>`는 페이지 범위와 무관합니다. 대시로 시작하는 id는 옵션을 먼저 놓고 `--`로 구분하세요. 예: `parang repo show --json -- -widget`.

저장소 정책 변경은 SQLite에 영속적으로 저장되며 재시작해도 바뀌지 않습니다. 일반 원격 제어 명령은 SQLite를 열지 않습니다. 반면 명시적인 오프라인 복구 명령 `repo bind-host`, `repo recovery-list`, `repo attest-publication`은 설정된 로컬 DB를 엽니다. 사용하기 전에 운영자 복구 절차를 따르세요. **모든 원격 CLI 연결은 루프백을 포함해 인증된 HTTPS가 필요합니다.** 데몬이 멈춘 사이 다른 로컬 UID가 비특권 HTTP 포트를 차지해 bearer 토큰을 가로챌 수 있기 때문입니다. 평문 HTTP는 자격 증명을 보내기 전에 거부합니다. 직접 TLS 연결은 상속된 프록시 설정을 무시하고, 인증서 체인과 호스트 이름을 검증하며, 검증을 건너뛰는 옵션이 없습니다. `--endpoint <URL>`은 `PARANG_CONTROL_URL`보다 우선합니다. 대시보드 Basic 인증과 trusted-tailnet 모드는 `/control/v1`을 인증하지 않습니다.

오프라인 복구에는 `PARANG_DATABASE_PATH`가 필요하며, `PARANG_CONFIG_PATH`로 설정 파일을 지정합니다(기본값 `/etc/parang/config.toml`). DB를 열면 스키마가 생성되거나 마이그레이션될 수 있습니다. 호스트 바인딩과 게시자 증명은 감사 기록이 남는 영속 증거를 쓰므로, 문서화된 운영자 절차에 따라서만 사용하세요.

신뢰할 수 있는 인증서를 쓰는 기존 HTTPS reverse proxy를 사용하거나, 하나뿐인 데몬을 시작하기 **전에** `PARANG_TLS_CERT_FILE`과 `PARANG_TLS_KEY_FILE`을 모두 설정해 기존 리스너에서 TLS를 켭니다(그러면 대시보드·webhook·제어 URL이 모두 HTTPS가 됩니다). 개인 키는 데몬 소유자만 읽을 수 있게 제한하세요. 사설 CA를 쓴다면 CLI에는 `PARANG_CONTROL_CA_FILE`로 공개 PEM 인증서만 주고, 서버 키는 절대 배포하지 마세요. 로컬 개발 환경에서는 관리자 권한 없이 사설 인증서를 만들 수 있습니다.

```bash
mkdir -p "$HOME/.config/parang/tls"
chmod 700 "$HOME/.config/parang/tls"
openssl req -x509 -newkey rsa:3072 -nodes -days 30 -subj '/CN=localhost' \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1' \
  -keyout "$HOME/.config/parang/tls/key.pem" -out "$HOME/.config/parang/tls/cert.pem"
chmod 600 "$HOME/.config/parang/tls/key.pem"
export PARANG_TLS_CERT_FILE="$HOME/.config/parang/tls/cert.pem"
export PARANG_TLS_KEY_FILE="$HOME/.config/parang/tls/key.pem"
export PARANG_CONTROL_CA_FILE="$PARANG_TLS_CERT_FILE"
# 이 변수들로 설정된 데몬 하나를 시작합니다. 두 번째 인스턴스는 띄우지 마세요.
```

polling과 대시보드만 쓰는 HTTP 데몬이거나 신뢰하는 HTTPS proxy가 TLS를 종료한다면 TLS 파일은 선택 사항입니다. 다만 CLI 자체는 HTTP를 절대 허용하지 않습니다. SSH 터널을 쓸 때도 터널 안에서 검증된 TLS를 유지해야 합니다. 이는 네이티브 리뷰가 다른 UID의 포트 탈취 가능성을 찾아낸 뒤, #34의 원래 신뢰 루프백 HTTP 예외를 의도적으로 강화한 것입니다.

`--json`은 stdout에 `{ok:true,data}`, 오류 시 stderr에 `{ok:false,error:{code,message,diagnosticId?}}`를 반환합니다. 데몬이 실패를 로그로 남길 수 있을 때는 요청별 임의 `diagnosticId`가 추가되며, 이 값은 데몬 진단 로그 줄의 `[diagnostic …]`과 일치합니다. 텍스트 모드는 같은 접미사를 덧붙이고, 로그가 남지 않은 실패에는 이 필드가 없습니다. 종료 코드는 성공 `0`, 사용법 `2`, 미발견 `3`, 충돌 `4`, 연결·인증 불가 `5`, 예상 밖 오류 `1`입니다. RPC가 성공해도 `data`의 도메인 결과가 `live`나 `pending`일 수 있으므로 확인하세요. 자격증명은 명령 인자가 아닌 환경변수로 전달합니다. MCP, wait/watch, 통신 요청 중복 제거, Unix socket은 구현 범위에 포함하지 않습니다.

</details>

## 운영

**Metrics:** 위 로컬 기본 설정 기준으로 control plane은 `http://127.0.0.1:8787/metrics`, worker는 `http://127.0.0.1:8788/metrics`에서 제공합니다.

### 기억할 네 가지

**1. Stop과 Hide는 다릅니다.**\
Stop은 중단한 head에만 적용되는 durable 상태입니다. 그 head는 Retry나 새 수동 요청 전까지 다시 실행되지 않으며, 재시작·폴링·CI 변경으로 풀리지 않습니다. 같은 PR에 새 커밋이나 force-push로 새 head가 생기면 평소처럼 리뷰합니다. Hide는 카드만 치우며, 중단 상태와 리뷰 이력은 보존합니다. 명시적인 Retry나 수동 리뷰 요청(**Queue review**, `review request`, 채팅 `review`)만 새 증거를 확인하고 Stop을 해제합니다. Retry는 실패하거나 취소된 수동 리뷰의 카드에도 표시되고, 자동 리뷰라면 GitHub 리뷰 요청이 아직 열려 있는 동안 카드에 표시됩니다. `review retry <job-id>`는 실패하거나 취소된 리뷰라면 무엇이든 다시 실행합니다. 필수 CI를 기다리지 않고 바로 실행됩니다. 리뷰 POST 결과가 확정되지 않은 카드에서는 Retry가 먼저 GitHub에서 PR을 확인하라고 묻습니다. 그 head에 Parang 리뷰가 게시되지 않았을 때만 확인을 누르세요. 이미 게시되어 있다면 두 번째 리뷰가 게시됩니다. 확인은 카드에 표시된 head에만 적용되므로, 그사이 PR에 새 head가 생겼다면 아무것도 정리하거나 대기열에 넣지 않습니다. PR을 다시 확인하세요.

**2. 모델 설정 변경에 worker 재시작은 필요 없습니다.**\
`gjc.preset`은 실행 시작 때 다시 읽습니다. 대기 작업은 새 값을, 이미 실행 중인 작업은 시작 당시 값을 사용합니다. 설정 파일은 원자적으로 교체하세요. 이 동작은 프리셋에 한정되며, 다른 설정 전체를 hot-reload하는 것은 아닙니다.

**3. Heartbeat는 진행률이 아닙니다.**\
각 네이티브 리뷰에는 독립적인 호스트 실행 제한이 적용됩니다. 기본값은 60분이며, 워커 환경의 `PARANG_REVIEW_DEADLINE_MINUTES`로 분 단위 정수를 지정해 바꿀 수 있습니다(0, 정수가 아닌 값, 35791보다 큰 값이면 워커가 시작하지 않습니다). 이는 조사 목표 시간이 아니라 안전 상한입니다. 워커에는 리뷰 전체를 묶는 실행 제한이 없으며, 하위 명령은 `timeoutMs: null`을 사용하므로 명령 실행기의 기본 10분 제한이 분석을 중단하지 않습니다. SDK 제어 프롬프트 임대 시간은 기본 60분, 최대 실행 시간은 6시간입니다. 네이티브 헬퍼는 이 제어 전송 경로가 아니라 `session.prompt`의 완료를 직접 기다립니다. 자식 프로세스 종료 대기와 정리는 별도로 완료를 기다리므로 총 소요 시간은 제한 시간을 넘을 수 있습니다. 제한 시간 도달, PR 종료, 실행 권한 회수 또는 워커 종료 시 리뷰를 취소하고 자식 프로세스가 모두 종료된 후 작업 공간을 정리합니다. 지원되는 시스템 및 사용자 워커 서비스는 종료 시 90초를 허용한 뒤 cgroup을 강제 종료합니다. 분석 중에는 매분 PR 종료 여부를 확인하며, 원격 리뷰가 검증된 출력이나 호스트의 게시 펜스를 대신할 수는 없습니다. 닫히거나 병합된 PR은 재시도하지 않습니다. PR이 닫히거나 드래프트로 바뀌어 멈춘 자동 리뷰는, 리뷰 요청이 남아 있는 상태에서 같은 헤드로 PR이 다시 열리거나 리뷰 준비 상태가 되면 다시 실행됩니다. 제한 시간을 넘긴 리뷰, 아무것도 게시하기 전에 게시 확인이 실패한 리뷰(예: 설정한 로그인 고정값이 토큰의 계정과 더 이상 맞지 않는 경우), 그리고 PR 읽기가 502나 시간 초과 같은 일시적인 GitHub 오류로 실패한 리뷰(`github_unavailable`)는 같은 증거에 대해 최대 세 번까지 시도한 뒤 실패로 표시되고 Retry를 제공합니다. 게시 확인이나 GitHub 읽기가 실패했다면 다음 시도까지 1분을 기다립니다. 이 읽기에서 GitHub 요청 한도에 걸리면 한도가 풀릴 때까지 기다리며, 시도 횟수에는 들어가지 않습니다. 분석 자체가 실패했다면 그 뒤의 GitHub 읽기가 함께 실패해도 분석의 오류를 보고합니다. 워커가 종료되면 리뷰 POST에 아직 게시 펜스가 걸리지 않은 중단된 리뷰는 같은 작업 그대로 곧바로 큐로 돌아가고, 다음에 시작하는 워커가 이를 실행합니다. 중단된 실행은 이력에 취소로 남지만 시도 횟수에는 들어가지 않습니다. 90초 한도에서 강제 종료되거나 비정상 종료된 워커의 리뷰는 임대 복구가 실패(`runtime_recovery`)로 처리하므로 Retry로 다시 실행하세요. 그 밖의 실패는 자동으로 다시 실행하지 않으므로 카드의 Retry나 `review retry`를 사용하세요. 게시 여부가 불확실한 작업은 다시 실행하지 않습니다. 실제 종료 시점은 취소 처리와 API 응답에 따라 달라집니다.

**4. Dashboard는 관리 인터페이스입니다.**\
공개 노출 시 HTTPS와 인증을 사용하세요. `PARANG_DASHBOARD_TRUST_TAILNET=true`는 Basic 인증을 제거합니다. 이 모드를 사용할 때는 **리스너 바인딩과 네트워크 접근 제어를 직접 제한**해야 합니다. 리뷰 대상 코드와 모델 실행은 신뢰할 수 없는 입력을 다루므로, 호스트와 계정도 그에 맞게 분리하세요.

<details>
<summary><strong>systemd 사용자 서비스로 운영하기</strong></summary>

설정·인증을 마친 뒤, 위 환경값을 `~/.config/parang/parang.env`에 `KEY=value` 형식으로 저장합니다. 이 파일에는 `export`, 명령 치환, `~` 대신 **실제 값과 절대 경로**를 사용하고 권한을 `0600`으로 제한하세요.

Stager의 기본 소스 경로는 `~/coding/parang`입니다. 다른 위치에 clone했다면 환경 파일에 `PARANG_SOURCE_ROOT`를 지정합니다. Bun이 `~/.bun/bin/bun` 외부에 있다면 `PARANG_BUN_SOURCE`도 지정합니다. 서비스가 시작될 때마다 그 체크아웃의 소스와 `node_modules`를 역할별 런타임으로 복사하지만 의존성을 설치하지는 않습니다. 체크아웃을 갱신했다면 재시작하기 전에 그 안에서 `bun install --frozen-lockfile --ignore-scripts`를 실행하세요. 아니면 `parang update`(아래)로 업그레이드 전체를 맡길 수 있습니다.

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

직접 띄운 foreground 프로세스와 서비스를 중복 실행하지 마세요. Control과 worker는 별도 runtime 디렉터리로 staging됩니다.

```bash
systemctl --user restart parang.service               # 웹·관찰만 재시작
systemctl --user stop parang-review-worker.service    # 실행 중 리뷰는 중단되고 시작 시 다시 실행됨
systemctl --user start parang-review-worker.service   # 실행 가능한 큐 처리
journalctl --user -u parang.service -u parang-review-worker.service -f
```

DB 백업, 역할별 배포, 복구 절차는 [운영 가이드](docs/rollout-runbook.md)를 참고하세요.

</details>

### 업데이트

`parang update`는 위의 user unit 배포를 최신 GitHub release로 업데이트합니다. System unit 배포는 거부합니다. `~/.config/parang/parang.env`를 직접 읽고(다른 파일은 `--env-file`), 사용자의 `gh` 로그인을 쓰며, release마다 소스 트리를 `~/.local/share/parang/sources/<tag>`에 둡니다. 현재 소스 트리(`PARANG_SOURCE_ROOT`)에서 `bun run src/cli/bin.ts update`로 실행합니다. 0.1.0에서 설치한 `parang`에는 `update`가 없으니, 아래 명령의 `parang update`는 줄여 쓴 표기입니다. Release 저장소는 실행 중인 트리나 `update`를 실행한 트리의 `origin` 중 첫 GitHub URL이고, 둘 다 아니면 그 트리 `package.json`의 `repository`입니다.

```bash
parang update --check      # 실행 중인 버전과 최신 release
parang update --dry-run    # DB 사본 마이그레이션까지 포함한 전체 사전 점검. 아무것도 바꾸지 않음
parang update              # 업데이트를 예약하고 바로 반환
parang update --status     # 진행 확인 (또는 journalctl --user -u parang-update-<id>)
parang update --cancel     # 중지 단계가 시작되기 전이라면 동시 실행 수를 되돌리고 아무것도 바꾸지 않음
parang update --rollback   # 실행 중인 배포를 만든 백업으로, 한 단계 되돌림
```

러너는 새 소스 트리에서 transient user unit으로 실행되므로 로그아웃해도 계속됩니다(linger가 켜져 있어야 하며, `--foreground`면 터미널에 붙어 실행). 동시 실행 수를 0으로 묶고(대시보드에 표시됨. 그동안 바꾼 값은 저장해 두었다가 업데이트가 끝날 때 적용) 실행 중인 리뷰가 없을 때까지 기다립니다. `--now`는 기다리지 않고, 중지가 실행 중이던 각 리뷰에 무엇을 했는지 보고합니다. 그다음 워커와 control plane을 멈추고, DB를 `~/.local/share/parang/backups/<id>`에 백업하고(3개 보관. 실행 중인 배포를 만든 백업과 그 이전 백업들, 즉 `--rollback`이 거슬러 올라가는 것을 먼저 남기고, 나머지는 최근 것으로 채움), `PARANG_SOURCE_ROOT`를 새 트리로 바꾸고, stager를 다시 설치하고, control plane(마이그레이션 수행)과 워커를 시작한 뒤 마지막으로 동시 실행 수를 되돌립니다. 중지 이후 단계가 실패하면 이전 버전을 다시 시작합니다. 백업이 실패했다면 아직 바뀐 것이 없고, 그 뒤의 실패라면 이전 트리, stager, DB를 먼저 되돌립니다. 러너가 죽으면 다음 `parang update --status`나 `parang update`가 그 작업을 마치거나 되돌립니다. 롤백은 백업 이후 기록된 모든 것을 대체하고, 그 이후 게시된 head의 대기 중이거나 실행 중인 리뷰와, 그중 워커 중지로 취소된 리뷰(`claim_cancelled`)를 `published_before_rollback`으로 취소하므로 같은 리뷰가 두 번 게시되지 않습니다. 이렇게 취소된 리뷰에는 Retry를 제공하지 않고, 요청해도 거부합니다(`blocked_published_before_rollback`). 그 head를 다시 리뷰하려면 **Queue review**를 사용하세요. `update`가 없는 0.1.0에서의 첫 업그레이드는 GitHub에서 직접 clone한 release 트리에서 실행하며(`PARANG_UPDATE_REPOSITORY`는 필요 없음), `--now` 대신 기본 drain을 씁니다(0.1.0 유닛은 SIGTERM을 무시해 각각 90초 뒤에야 멈추고, 중지 시점에 실행 중인 리뷰는 실패합니다). 운영 문서의 [Updating](docs/rollout-runbook.md#updating)을 참고하세요.

## 릴리스

`package.json`의 `version`이 릴리스 버전입니다. `parang --version`은 이 버전을 소스 리비전과 함께 출력합니다(`parang 0.2.0 (725310b)`, `--json`이면 `{version, revision, commit}`). 리비전은 체크아웃의 커밋이거나, staged runtime이면 stager가 기록한 커밋입니다. `install:local`로 설치한 사본은 `(unknown)`을 출력합니다. 릴리스는 `main`에 붙인 annotated tag `vX.Y.Z`와 그 GitHub release이며 빌드 산출물은 없습니다. `parang update`는 최신 GitHub release를 따라갑니다. 변경 사항은 [CHANGELOG.md](CHANGELOG.md)의 `## [Unreleased]` 아래에 적습니다. 두 단계 모두 로컬에서 실행합니다.

```bash
# develop에서 딴 브랜치에서: 버전을 올리고 [Unreleased]를 [X.Y.Z] - <오늘>로 옮깁니다.
bun scripts/release.ts prepare 0.3.0
git commit -am "Prepare release 0.3.0"   # 이어서 develop으로 PR, 그다음 main 승격 PR
# 승격 후 origin/main과 같은 main에서:
bun scripts/release.ts publish --dry-run
bun scripts/release.ts publish           # vX.Y.Z 태그 생성·push, GitHub release 생성
```

`prepare`는 작업 트리가 깨끗하지 않거나, `main`이거나, 버전이 `package.json`과 최신 `v*` 태그보다 새롭지 않으면 거부합니다. `[Unreleased]`가 비어 있으면 `--allow-empty`가 필요하고, 커밋은 하지 않습니다. `publish`는 `main`이 깨끗하고 `origin/main`과 같으며, 버전이 최신 태그보다 새롭고, 태그가 로컬과 origin 어디에도 없으며, `CHANGELOG.md`에 그 버전 섹션이 있을 때만 진행합니다. 그 섹션이 릴리스 노트가 됩니다. 종료 코드: `0` 완료, `1` 거부(변경 없음), `2` 사용법 오류, `3` 도중 실패(마무리할 명령을 메시지에 출력).

## 개발

```bash
bun run check   # Biome 포맷·import·lint + TypeScript
bun test        # 전체 테스트
# 개발용: 설치된 스냅샷이 아니라 이 체크아웃을 검증합니다.
bun run cli -- config validate config/parang.example.toml
```

`CI` 워크플로는 모든 브랜치 push와 모든 대상 브랜치의 PR에서 `Check`와 `Test`를 실행하며, draft·stacked PR도 포함합니다. PR 생성·커밋 갱신·재개·수정(대상 브랜치 변경 포함)이 검증을 실행합니다. Tag push는 자동 CI에서 제외하고 수동 실행은 유지합니다. 열린 PR에 push하면 push·PR 실행이 모두 생길 수 있으며, 취소는 이벤트와 PR/ref별로 분리됩니다. `Check`는 checksum으로 고정한 actionlint와 ShellCheck로 워크플로·shell 문법도 검사합니다.

CI는 가상의 merge 결과가 아닌 PR의 실제 head SHA를 checkout해 검증합니다. 기존 브랜치도 새 정책을 사용하려면 갱신된 워크플로를 포함해야 합니다. 테스트를 추가할 때는 출력 문구보다 **관찰 가능한 동작, 실패 경로, 상태·권한 유지**를 우선합니다.

```text
src/cli/             CLI · control plane · worker 진입점
src/github-user/     GitHub 관찰 · 인증 · CI 증거
src/runtime/         GJC 실행 · 프로세스 · review workspace
src/storage/         SQLite · 요청 · claim · 게시 상태
src/http/            Dashboard · HTTP API
src/ingress/         GitHub · Slack · Discord 접수
src/notifications/   알림 outbox · 전송
src/workers/         스케줄링 · 회수 · 정리
systemd/             시스템·사용자 서비스 템플릿
test/                동작·회귀·프로세스 통합 테스트
```

---

<div align="center">

**관찰은 계속. 실행은 명시적으로. 완료는 증거로.**

Built with [GJC](https://github.com/Yeachan-Heo/gajae-code), [Bun](https://bun.sh), TypeScript & SQLite.\
[MIT License](LICENSE)

</div>
