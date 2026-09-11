<div align="center">

# PARANG

### 리뷰는 자동으로. 통제권은 당신에게.

GitHub PR을 관찰하고, GJC로 검토하고, 실제 게시 결과까지 추적하는 셀프호스팅 리뷰 서비스.

[English](README.md) · **한국어**

[![CI](https://github.com/snowykr/parang/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/snowykr/parang/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/Bun-1.3.14-18181B?style=flat-square&logo=bun&logoColor=white)](https://bun.sh)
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
| **다각도 GJC 리뷰** | 하나의 native GJC main 세션이 검토·별도 누락 점검·후보별 독립 검증을 조율하고, Parang이 봉인된 결과를 게시합니다. |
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
    GJC --> SEAL[검증 및 봉인된 결과]
    SEAL --> PUB[Parang host publisher]
    PUB --> RV[GitHub native review]
    RV --> CP
    CP --> OUT[Dashboard · Metrics · 알림]
```

| 프로세스 | 책임 | 실행 명령 |
| :--- | :--- | :--- |
| **Control plane** | PR/CI/게시 관찰, 접수, dashboard, ingress, 알림 | `bun run cli -- daemon` |
| **Review worker** | durable claim, native GJC 분석, host 전용 게시, heartbeat, 정리 | 검증된 staged release에서 `bun run cli -- review-worker` |

두 프로세스는 같은 DB와 설정을 사용합니다. DB 하나당 control plane 하나와 worker 하나를 운영하며, 중복 worker는 파일 잠금으로 차단합니다.

### 검토 범위

운영용 [리뷰 프롬프트](src/runtime/gjc-quality-review-prompt.txt)는 고정된 5개 worker가 아니라 native task 위임으로 다음 관점을 다룹니다. 축마다 지적을 만들어 내는 방식이 아니라, **근거가 있는 실제 결함만** 최종 finding으로 남기도록 지시합니다.

| 축 | 확인하는 것 |
| :--- | :--- |
| **Intent & Contract** | 변경 의도, 정책, API·데이터 계약 |
| **Correctness & Failure** | 상태 전이, 동시성, 재시도, 부분 실패 |
| **Security & Trust** | 인증·인가, 비밀정보, 입력과 실행 권한의 경계 |
| **Verification & CI** | 테스트의 실효성, 경계 조건, 해당 head의 CI |
| **Context & Platform** | 기존 시스템과의 연결, 배포·플랫폼 적합성 |

모든 리뷰는 초기 범위 검토와 **전체 범위를 다루는 별도 누락 점검**을 완료해야 합니다. 결함 후보가 없어도 생략하지 않습니다. 최종 결과에 포함될 후보의 각 버전은 발견자와 다른 검증자에게 명시적으로 배정해 독립 검증합니다. 하나의 native main 세션이 근거·반증·판정과 추가 전용 revision 이력을 보존하며, native task·복구·IRC의 수명주기를 별도 스케줄러로 대체하지 않습니다.

분석은 관련 전체 코드, head/base/merge-base 이력, 소비 지점, 해당 head의 CI 증거를 동결한 corpus로 수행합니다. 정적 검토만 허용하며 PR 코드·테스트·빌드·hook·임의 명령을 실행하지 않습니다. 필수 증거 누락, 작업 실패, 잘못된 결과 또는 불완전한 정리를 깨끗한 리뷰로 처리하지 않습니다. 이 경우 **아무것도 게시하지 않습니다**.

### 게시 방식은 시작 전에 결정합니다

| 새로 조회한 PR 상태 | 게시 방식 |
| :--- | :--- |
| 다른 사람의 PR이고 현재 내게 리뷰가 요청됨 | `APPROVE` 또는 `REQUEST_CHANGES` |
| 내 PR이고 `commentOnSelfReview = true` | `COMMENT` 리뷰 + 본문의 검토 결과 |
| 다른 사람의 PR이고 현재 내게 리뷰 요청이 없음 | `COMMENT` 리뷰 + 본문의 검토 결과 |
| 내 PR이고 `commentOnSelfReview = false` | 자체 리뷰 게시를 허용하지 않음 |

여기서 `COMMENT`는 일반 이슈 댓글이 아니라 **커밋에 연결된 GitHub native review**입니다. **Parang host publisher만** 정확한 `commit_id`로 GitHub의 `/pulls/{number}/reviews` endpoint에 게시합니다. GJC main 세션과 모든 자식에는 게시 자격 증명과 게시 도구가 없으며, 일반 이슈 댓글로 우회하지 않습니다. 요청 메타데이터를 확인할 수 없으면 임의로 게시 방식을 선택하지 않습니다.

최초 운영 admission은 불변입니다. claim, head/base, 요청·설명 증거, 정책·CI, 인증된 사용자, 게시 방식, 모델 profile, prompt, 검증된 runtime 식별자를 묶으며, 결과 봉인 시 이 권한을 추가하거나 바꿀 수 없습니다. 게시 fence 전후의 복구는 원래 권한에 연결된 동일한 봉인 본문만 다룹니다. POST 결과가 불확실하면 읽기 전용 대조만 허용하며, 분석 재실행이나 무조건 재게시로 해결하지 않습니다.

이는 소스에 연결된 운영 계약이며, **기존 설치에 새 버전이 배포됐다는 확인이 아닙니다**. 격리된 no-post CLI는 별도 평가 진입점으로 유지합니다. 테스트 통과는 리뷰 정확도 향상, 실제 배포 완료 또는 PR pilot 완료의 증거가 아닙니다.

## 시작하기

**Parang은 웹 대시보드로 사용하는 것을 권장합니다.** 터미널에서는 최초 설치·인증·서비스 기동만 준비하고, 저장소 등록·리뷰 요청·큐 관리는 브라우저에서 진행하세요.

**설치 → 대시보드 접속 → 저장소 등록 → 리뷰 요청과 관리**

아래 안내는 저장소를 등록하지 않은 상태로 시작하므로, 리뷰 작업을 활성화하기 전에 대시보드부터 확인할 수 있습니다. CLI 리뷰 명령은 선택적인 대안이며 필수 단계가 아닙니다.

### 준비물

- **Linux x86-64 / glibc** — 현재 native process 구현은 `/lib/x86_64-linux-gnu/libc.so.6`을 사용합니다. CI는 Ubuntu 24.04에서 실행됩니다.
- **Bun 1.3.14** — CI에 고정된 버전입니다.
- **Git + GitHub CLI (`gh`)**
- 격리된 분석 자식을 위한 비특권 namespace 격리가 동작하는 **Bubblewrap (`bwrap`)**
- 대상 저장소에 접근하고 리뷰를 게시할 수 있는 **GitHub 사용자 토큰**
- 제공자 정의·모델 인증·모든 리뷰 역할의 명시적 매핑을 담은 **서비스 소유의 비공개 `models.yml`**
- 지원하는 고정 SDK patch를 포함한 **검증된 staged worker bundle**

Native GJC SDK는 프로젝트 의존성에 포함됩니다. 운영 경로는 인증된 GJC CLI를 실행하거나 기존 대화형 GJC 로그인 상태를 사용하지 않습니다. GitHub와 모델 제공자 자격 증명은 Parang host에만 두고 격리된 main 세션·자식과 분리합니다. [인증 계약](docs/rollout-runbook.md#credentials)을 참고하세요.

### 1. 설치

```bash
git clone https://github.com/snowykr/parang.git
cd parang
bun install --frozen-lockfile --ignore-scripts
```

설치는 새 독립 checkout에서 진행합니다. GJC 세션이나 서비스가 사용하는 소스 의존성 트리에는 실행 중 의존성 설치나 patch를 적용하지 마세요. 아래 worker staging은 별도 디렉터리로 의존성을 복사한 뒤 지원하는 patch만 적용·검증합니다.

### 2. 서비스 기본 설정

아래 예시는 **새 인스턴스**용입니다. 기존 설정 파일이 있다면 덮어쓰지 말고 필요한 항목만 반영하세요. 첫 저장소는 대시보드에서 추가할 것이므로 `repositories`는 비워 둡니다.

```bash
install -d -m 700 "$HOME/.config/parang" "$HOME/.local/share/parang"
cat > "$HOME/.config/parang/config.toml" <<'TOML'
maxConcurrentReviews = 3
repositories = []

[providers.github]
apiUrl = "https://api.github.com"
TOML

bun run cli -- config validate "$HOME/.config/parang/config.toml"
```

이 구성에는 chat이나 webhook 비밀정보가 필요하지 않습니다. 대시보드에서 추가한 저장소는 기본적으로 polling을 사용합니다. 고급 설정과 파일 기반 저장소 초기 등록은 [예제 설정](config/parang.example.toml)을 참고하세요. 예제 파일의 Slack·Discord 항목은 실제로 사용할 때만 추가합니다.

대시보드에서 등록한 저장소 설정은 DB에 저장되므로 TOML에 다시 옮겨 적을 필요가 없습니다. 파일의 저장소 항목은 최초 등록의 기본값이며, 등록 이후에는 DB에 저장된 관리 상태가 우선합니다.

### 3. 인증과 실행 환경

아래 서비스 환경을 **두 Parang 실행 터미널에 동일하게 적용**하되, 대화형 GJC 세션에는 전달하지 않습니다. 운영 시에는 서비스 전용 계정과 보호된 환경 파일을 사용하세요. 모델 제공자 자격 증명은 worker host에만 필요합니다.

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

Worker를 시작하기 전에 `0700` 전용 디렉터리 안에 `$PARANG_GJC_AGENT_DIR/models.yml`을 서비스 소유의 `0600` 일반 파일로 준비합니다. symlink와 hard link는 사용하지 않습니다. 사용할 제공자와 정확한 모델 선택자를 정의하고 **`default`, `executor`, `architect`, `planner`, `critic`** 역할을 모두 명시적으로 매핑합니다. 인증이 필요한 제공자는 모델 전용 `apiKey` 값 또는 worker host 환경에서 값이 제공되는 `apiKeyEnv` 참조가 필요합니다. 실행형 인증 명령, 기존 OAuth·로그인 상태, 게시 토큰 참조, 암묵적인 역할·모델 선택은 지원하지 않습니다. 이 파일을 commit하거나 staged bundle에 넣지 마세요.

`[gjc]`를 생략하면 선택하는 profile 이름은 `review-luna`이며, 이 경우에도 `models.yml`에 완전한 정의가 있어야 합니다. 다른 profile을 선택하려면 설정 파일에 다음 테이블을 추가합니다.

```toml
[gjc]
preset = "your-configured-preset"
```

### 4. Parang을 시작하고 대시보드 열기

Control plane을 먼저 시작해 DB와 웹 화면을 준비합니다.

```bash
# 터미널 A — 관찰과 웹 UI
bun run cli -- daemon
```

**<http://127.0.0.1:8787/dashboard>**에 접속해 사용자명 `operator`와 앞에서 설정한 대시보드 비밀번호로 로그인하세요. 새 인스턴스에서는 보드와 저장소 목록이 비어 있습니다. 대시보드를 활성화하려면 사용자명과 비밀번호가 모두 비어 있지 않아야 합니다.

화면이 정상적으로 열리는 것을 확인한 뒤, 같은 서비스 환경을 적용한 두 번째 Parang 터미널에서 worker를 staging하고 시작합니다. 소스 checkout에서 staging 명령을 실행하면 소스 의존성 트리에 설치하지 않고 manifest에 연결된 별도 release를 만듭니다.

```bash
# 터미널 B — 검증된 worker staging 후 모델 실행과 host 게시
PARANG_SOURCE_ROOT="$PWD" PARANG_BUN_SOURCE="$(command -v bun)" \
  sh systemd/user/parang-stage-runtime worker
"$HOME/.local/share/parang/runtime/worker/current/bin/bun" run \
  --cwd "$HOME/.local/share/parang/runtime/worker/current/app" src/cli/bin.ts review-worker
```

두 프로세스는 계속 실행해 둡니다. Worker는 **DB를 열기 전에** staged inventory 전체와 SDK patch를 검증합니다. staging하지 않은 소스 checkout은 운영 worker bundle이 아닙니다. 검증한 release의 실제 경로를 유지하고 이후에 복사하거나 이름을 바꾸지 마세요. 시스템 서비스 staging과 rollback은 [운영 가이드](docs/rollout-runbook.md#verified-worker-bundle)를 참고하세요.

위 주소는 Parang이 실행되는 호스트의 로컬 주소입니다. 다른 기기에서 접속하려면 인증된 HTTPS reverse proxy나 접근이 제한된 사설 네트워크 구성을 사용하세요. 관리 화면을 보호 없이 공개하지 마세요. 자세한 내용은 [운영](#운영)을 참고하세요.

### 5. 브라우저에서 저장소 등록과 리뷰 관리

1. **Repositories → Add repository**를 엽니다. GitHub 저장소가 `YOUR_ORG/YOUR_REPO`라면 다음과 같이 입력합니다.

   | 입력 항목 | 예시 |
   | :--- | :--- |
   | **ID** | `my-repository` — 중복되지 않는 로컬 식별자 |
   | **External ID** | `YOUR_ORG/YOUR_REPO` |
   | **Owner** | `YOUR_ORG` |
   | **Name** | `YOUR_REPO` |
   | **Default branch** | `main` 또는 실제 기본 브랜치 |

   **Enable pull request reviews**는 체크해 둡니다. **Require passed CI**와 **Comment on self review**는 기본으로 켜져 있으므로 원하는 정책을 확인한 뒤 **Add repository**를 누릅니다.

2. 직접 리뷰를 요청하려면 **Reviews → Manual review request**에서 전체 PR URL을 붙여 넣고 **Queue review**를 누릅니다. 추가한 enabled 저장소에 속한 PR이어야 합니다.
3. **Overview**에서 **Queued**, **In progress**, **Completed**, **Inactive** 카드를 확인합니다. 카드 상태에 따라 중단·재시도, 대기 작업 우선순위 조정, 완료·중단 카드 숨기기를 사용할 수 있습니다. 동시 실행 목표값도 여기서 조정합니다.

**카드 정렬:** **Updated** 줄 오른쪽 버튼으로 상태별 열 안의 **Newest first**(최신순, 기본값)와 **Oldest first**(오래된순)를 전환합니다. 화면 갱신 시각이 아닌 기록된 카드 활동 시각을 기준으로 정렬합니다. 자동 갱신과 탭 전환 중에는 선택을 유지하며 페이지를 다시 열면 최신순으로 시작합니다. 기록된 시각이 없는 카드는 항상 마지막에 표시합니다. 화면 순서만 바꾸며 워커 우선순위나 실행 순서는 변경하지 않습니다.

**Reviews → Review executions**는 이전 controller session ID 대신 실제 워커 실행 이력을 최대 200개 표시하며, 실행 중인 작업이 먼저 나옵니다. 탭이 보이는 동안 5초마다 갱신되고, 각 행에서 해당 시도의 상태·안전하게 분류된 실패 사유·워커 시작 및 종료 시각(브라우저 현지 시간대)과 GitHub에서 확인된 리뷰 링크를 볼 수 있습니다. **Comment review**는 승인이 아니며, 검증된 결과가 없는 **Completed**도 게시 성공을 뜻하지 않습니다. 재시도 이력은 별도 행으로 유지합니다. 에이전트·lane별 세부 진행률과 원본 로그는 이 목록에 제공하지 않습니다. **Stop**은 표시된 실행 시도에만 적용되며, 대기 요청은 Overview에서 확인합니다.

이 흐름에서는 CLI 리뷰 명령이 필요하지 않습니다. enabled 저장소에 들어오는 유효한 GitHub 리뷰 요청도 자동으로 관찰·처리합니다.

**Stop 보호:** 두 탭 모두 화면에 표시된 실행 시도만 중단합니다. Overview의 대기 요청 취소는 해당 대기 상태가 그대로인 경우에만 적용되며, 확인 전에 실행이 시작되거나 재시도되면 새 작업을 중단하는 대신 거부합니다. 충돌 시 새로고침 후 현재 카드를 확인하세요.

**신규 리뷰 일시정지:** Overview의 동시 실행 목표값을 **0**으로 저장합니다. 수동 요청과 Retry를 포함한 유효한 PR은 큐에서 대기하고, 이미 실행이 승인된 리뷰는 정상적으로 완료됩니다. **1–32**로 올리면 워커 재시작 없이 기존 폴링으로 재개됩니다. PR 탐색·CI 관측·웹훅·대시보드는 계속 동작합니다.

대시보드에 저장한 목표값은 재시작 후에도 유지되며 설정 파일의 `maxConcurrentReviews`(기본값 **3**)보다 우선합니다. 설정 파일의 **0**은 저장된 대시보드 목표값이 없을 때만 시작 시 일시정지하며, 저장값을 덮어쓰지 않습니다. 파일 수정은 동시성에 실시간 반영되지 않으므로 실행 중인 워커는 대시보드에서 제어합니다.

> **실제 동작 주의:** enabled 저장소를 추가하면 실행 중인 worker가 기존의 유효한 리뷰 요청을 처리할 수 있습니다. **Queue review**는 미리보기가 아니라 실제 수동 요청이며, 대시보드 수동 접수는 CI·draft 접수 제한을 우회할 수 있습니다. head·정책 검증과 운영자 Stop은 유지됩니다.

<details>
<summary><strong>선택 사항: 스크립트·터미널용 CLI</strong></summary>

일상적인 운영에는 대시보드를 권장합니다. 스크립트나 터미널 접근이 필요한 경우 CLI를 사용할 수 있습니다. 아래 명령에는 동일한 실행 환경을 적용하세요.

```bash
bun run cli -- repo list
bun run cli -- review status
bun run cli -- review https://github.com/YOUR_ORG/YOUR_REPO/pull/123
```

CLI 수동 접수는 `requirePassedCi`를 확인하므로 대시보드의 수동 접수 경로와 완전히 같지는 않습니다. 별도 큐가 아니라 동일한 DB 상태를 사용합니다.

</details>

## 운영

**Metrics:** 위 로컬 기본 설정 기준으로 control plane은 `http://127.0.0.1:8787/metrics`, worker는 `http://127.0.0.1:8788/metrics`에서 제공합니다.

### 기억할 네 가지

**1. Stop과 Hide는 다릅니다.**\
Stop은 해당 PR의 자동 실행을 막는 durable 상태입니다. 재시작·새 커밋·CI 변경으로 풀리지 않습니다. Hide는 카드만 치우며, 중단 상태와 리뷰 이력은 보존합니다. 명시적 Retry만 새 증거를 확인하고 Stop을 해제합니다.

`runtime_failure`로 실패한 실행도 더 새로운 실행이나 게시 기록이 막고 있지 않으면 **Retry**를 제공합니다. GitHub의 현재 head·정책·CI와 기존 게시 여부를 다시 확인한 뒤 새 수동 실행을 큐에 넣으며, 이전 실패 이력은 보존합니다. 이미 게시됐거나 게시 결과가 불확실한 경우에는 재시도하지 않고, 실패를 자동 반복 실행하지 않습니다.

**2. 모델 설정 변경에 worker 재시작은 필요 없습니다.**\
`gjc.preset`은 실행 시작 때 다시 읽습니다. 대기 작업은 새 값을, 이미 실행 중인 작업은 시작 당시 값을 사용합니다. 설정 파일은 원자적으로 교체하세요. 이 동작은 프리셋에 한정되며, 다른 설정 전체를 hot-reload하는 것은 아닙니다.

**3. Heartbeat는 진행률이 아닙니다.**\
분석 제한은 **최초 claim부터 60분**이며 준비, native 복구, 전체 실행에 걸쳐 최대 두 번의 의미 보존 형식 수정, 정리를 포함합니다. Native revision은 추가 전용이며 deadline이나 수정 예산을 초기화하지 않습니다. 제한시간 초과와 worker shutdown은 분석을 자동 재실행하지 않습니다. 이후 조건을 충족하는 운영자 Retry는 별도 시도입니다. 게시 전용 복구는 이미 봉인된 본문을 유지하고, 불확실한 게시는 읽기 전용 대조만 허용합니다.

비공개 분석·운영 admission·최종 결과·비교 보고서에는 **30일 보존 기간**을 적용하며 checkout 정리와 독립적으로 만료됩니다. 공개 상태에는 안전한 식별자와 결과만 노출하고 원본 분석·증거·모델 설정·자격 증명을 노출하지 않습니다.

**4. Dashboard는 관리 인터페이스입니다.**\
공개 노출 시 HTTPS와 인증을 사용하세요. `PARANG_DASHBOARD_TRUST_TAILNET=true`는 Basic 인증을 제거합니다. 이 모드를 사용할 때는 **리스너 바인딩과 네트워크 접근 제어를 직접 제한**해야 합니다. 리뷰 대상 코드와 모델 실행은 신뢰할 수 없는 입력을 다루므로, 호스트와 계정도 그에 맞게 분리하세요.

<details>
<summary><strong>systemd 사용자 서비스로 운영하기</strong></summary>

설정·인증을 마친 뒤, 위 환경값을 `~/.config/parang/parang.env`에 `KEY=value` 형식으로 저장합니다. 이 파일에는 `export`, 명령 치환, `~` 대신 **실제 값과 절대 경로**를 사용하고 권한을 `0600`으로 제한하세요.

Stager의 기본 소스 경로는 `~/coding/parang`입니다. 다른 위치에 clone했다면 환경 파일에 `PARANG_SOURCE_ROOT`를 지정합니다. Bun이 `~/.bun/bin/bun` 외부에 있다면 `PARANG_BUN_SOURCE`도 지정합니다.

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

직접 띄운 foreground 프로세스와 서비스를 중복 실행하지 마세요. Control과 worker는 별도 runtime 디렉터리로 staging됩니다. Worker staging은 `stageReviewWorkerRuntime`과 `verifyReviewWorkerRuntime`으로 inventory·patch 증거를 기록하고, 검증된 고정 release를 가리키도록 `current`를 원자적으로 갱신하며 이전 release는 rollback용으로 보존합니다. 소스 checkout에는 의존성을 설치하지 않습니다. 서비스 재시작은 실행 중 분석을 중단하며 분석 재시도 명령이 아닙니다.

```bash
systemctl --user restart parang.service               # 웹·관찰만 재시작
systemctl --user stop parang-review-worker.service    # 실행 중 리뷰도 중단됨
systemctl --user start parang-review-worker.service   # 실행 가능한 큐 처리
journalctl --user -u parang.service -u parang-review-worker.service -f
```

DB 백업, 역할별 배포, 복구 절차는 [운영 가이드](docs/rollout-runbook.md)를 참고하세요.

</details>

## 개발

```bash
bun run check   # Biome lint + TypeScript
bun test        # 전체 테스트
bun run cli -- config validate config/parang.example.toml
```

CI는 PR의 실제 head SHA를 checkout해 검증합니다. 테스트를 추가할 때는 출력 문구보다 **관찰 가능한 동작, 실패 경로, 상태·권한 유지**를 우선합니다.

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
