# CLI

[English](cli.md) | [한국어](cli.ko.md)

## 명령

| 명령 | 하는 일 |
| :--- | :--- |
| `parang status` | control plane 상태 |
| `parang review request <url>` | 계정이 읽을 수 있는 PR의 수동 리뷰를 대기열에 넣음 |
| `parang review status <url>` | GitHub를 다시 조회하지 않고 daemon이 마지막으로 관찰한 내용을 표시 |
| `parang review status <url> --inspect-ci` | GitHub에서 대기 중인 체크와 성공한 Actions 실행을 읽기 전용으로 대조 |
| `ciInspection.reason` | `queued_check_in_successful_actions_attempt`는 같은 시도의 상위 워크플로가 성공했지만 GitHub에서 개별 작업이 아직 대기 중임을 뜻합니다. `status: unknown`은 권한 부족이나 실행 변경 등으로 확인할 수 없다는 뜻입니다. 조회는 CI 판정을 바꾸거나 작업을 재시작하지 않습니다. |
| `parang review list` / `review show <job-id>` | 리뷰 작업 목록(최신순)과 취소 식별자를 포함한 작업 하나 |
| `parang review cancel <job-id>` / `review retry <job-id>` | 리뷰 중지, 새 시도 대기열 추가(`--unresolved-post`는 확정되지 않은 POST를 정리) |
| `parang review priority <job-id\|url> <level>` | 대기 중인 리뷰의 우선순위 변경(`critical`, `high`, `normal`, `low` 또는 -100..100) |
| `parang review attempts` | 모든 durable 리뷰 시도와 실행 환경, 시작 시각 최신순([아래](#리뷰-시도-이력)) |
| `parang review dismiss <completed\|stopped\|merged> --target <file> --confirm` | `status --json`이 보고한 정확한 식별자로 Overview 카드 하나 숨기기([아래](#overview-카드-숨기기)) |
| `parang repo list` / `show` / `add` / `update` / `remove` | 저장소 목록과 저장소별 정책 |
| `parang env list` / `show` / `add` / `update` / `remove` | Local·SSH 실행 용량, 배정 우선순위, 저장된 연결 설정([아래](#컴퓨트-환경)) |
| `parang env test` / `retry` / `approve-host-key` / `confirm-local` | 연결 검사·재연결 요청, 검증한 SSH 키 승인, 업그레이드 후 Local 용량 확인 |
| `parang update ...` | 사용자 유닛 배포의 업데이트·롤백([README](../README.ko.md#업데이트)) |
| `parang worktree list [--environment <id>]` / `worktree release <checkout-name-or-custody-id> [--environment <id>]` / `worktree release-bulk --environment <id> [--confirm <digest>]` | 운영자 해제를 기다리는 리뷰 체크아웃 목록, 확인한 뒤 하나를 지우는 해제, 미리보기 후 환경의 일괄 해제 대상 묶음에 대한 해제 요청([아래](#보류된-리뷰-체크아웃)) |
| `parang config validate <path>` | 설정 파일 검사(`PARANG_GJC_AGENT_DIR`가 있으면 프리셋도) |
| `parang version` | 버전과 소스 리비전 |
| `parang daemon` / `parang review-worker` | 두 서비스 프로세스 |

모든 옵션은 `parang help <command>`로 봅니다. `repo update`는 `--enabled`, `--auto-self-review`, `--pr-notices`, `--require-passed-ci`, `--use-webhook`(각각 정확히 소문자 `true`/`false`), `--ci-source rest_check_runs|graphql_status_check_rollup`, `--required-ci-checks '<json 배열>'`(`'[]'`이면 비움)을 받습니다. `repo add <owner/name>`은 GitHub에서 저장소와 기본 브랜치를 읽습니다(`--default-branch`는 그와 같아야 함). `--id`가 없으면 id는 `github-` 뒤에 소문자 `owner/name`의 SHA-256을 붙인 값이며, 대시보드가 붙이는 id도 같습니다. `repo list`에서 확인할 수 있습니다. `repo bind-host`, `repo recovery-list`, `repo attest-publication`은 아래에서 설명하는 오프라인 복구 명령입니다.


두 CI 소스 모두 기본 `gh pr checks`가 사용하는 API 범위인 현재 PR head의 GraphQL status-check rollup에서 체크와 기존 status context를 읽습니다. 반환된 CheckRun과 StatusContext를 모두 유지하며, CLI의 클라이언트 측 중복 제거를 실행 권한의 근거로 삼지 않습니다. 커밋에 붙은 모든 체크를 합산하거나 수동 실행이라는 이유만으로 워크플로를 제외하지 않습니다.

이름·제공자·워크플로 정보·시각·숫자 ID만으로 한 작업이 다른 작업을 대체했다고 증명할 수 없습니다. 따라서 동명 실행을 묶거나 정렬로 버리거나 하나만 선택하지 않습니다. 중복 성공이 독립적인 실패를 지우지 못하며, API가 계속 포함하는 모호한 완료 체크도 실행을 막는 근거로 남습니다. CheckRun database ID가 NULL이면 선택적 REST 진단 보강만 생략하며, 체크나 상태를 제거·변경하지 않습니다.

선택 규칙 버전도 영속 리뷰 식별자에 포함하므로, 시작 시 정책을 재조정한 뒤에는 이전 규칙으로 저장한 PASS만으로 자동 작업을 실행할 수 없으며 새 식별자에 맞는 CI 근거가 필요합니다. CI 통과가 필요한 자동 리뷰는 마이그레이션으로 남은 NULL을 포함해 저장소나 스냅샷의 정책 식별자가 없으면 실행하지 않습니다. 최신 관측의 식별자가 없을 때 이전 PASS로 되돌아가지 않고 실행을 막으며, 새 CI 조회 대상으로 유지합니다. 게시 시에는 실제 실행에 사용한 스냅샷을 검증하되 이후 같은 head의 CI 상태 변화만으로 정상 실행을 취소하지 않습니다. 명시적 수동 요청과 CI 비필수 예외는 그대로 유지합니다.

기본 `rest_check_runs` 모드는 선택된 실패 체크에 REST 진단 정보(기존 `needs-human` 감지 포함)를 보강하고, `graphql_status_check_rollup`은 그 보강 없이 rollup을 사용합니다. 기본 모드는 조회 한 번당 상세 정보와 annotation 페이지를 합쳐 REST 진단 요청을 최대 10회 수행합니다. 진단이 끝나지 않은 실패 체크는 `needs-human` 예외 없이 실패로 남습니다. 정기 polling은 진단을 끝까지 읽어 `needs-human` 표시가 없던 실패 체크를 run ID나 완료 시각이 바뀌기 전까지 다시 읽지 않습니다. `needs-human` 결과는 매번 다시 읽고, **Refresh**·webhook·리뷰 요청·retry는 항상 새로 읽습니다. 선택적 진단 조회·해석에 오류가 나면 이미 관측한 실패를 유지하고 추가 진단을 중단하되, 마지막 head/base 확인은 수행합니다. 기본 rollup 조회·선택과 최종 확인의 오류는 여전히 관측을 실패시킵니다. 갱신 결과가 확정되지 않으면 CI 통과가 필요한 대기 중 자동 작업은 같은 이전 PASS를 계속 사용할 수 없습니다. 정책에 바인딩된 조건부 `PENDING` 스냅샷으로 새 관측이 필요함을 기록하되, 실제 CI가 실행 중이라고 꾸미지 않도록 `running=false`를 사용합니다. 실패한 일괄 갱신에서 버려진 관측도 포함합니다. 이 기록은 갱신 시작 시 포착한 스냅샷·head·정책·대기 권한이 여전히 현재 상태일 때만 적용하며, 더 새로운 근거나 이미 실행 중인 작업을 덮어쓰지 않습니다. 새 호환 근거가 들어오면 정상적으로 다시 실행할 수 있습니다. 공유 rate-limit gate와 최종 ref 확인을 우회하지 않습니다.

성공한 갱신 결과에도 조회 전에 포착한 PR 전체의 최신 CI 스냅샷 ID를 함께 전달합니다. 스냅샷이 없거나 최신 상태가 PENDING인 경우도 포함합니다. CI 근거 저장·CI에 의존하는 실행 허용 트랜잭션은 그 사이 다른 스냅샷이 추가됐다면 이전 결과를 버립니다. 따라서 먼저 읽어 버퍼에 보관한 PASS가 이후의 실패 차단 기록, 동일한 PASS, 다른 head·정책 관측을 덮어쓸 수 없습니다. 이 커서는 정책 식별자를 대신하지 않으며 기존 권한 검증은 별도로 유지합니다. 이후 새 조회로 정상 복구할 수 있고, 실행 중 리뷰나 게시 소유권은 변경하지 않습니다. 명시적 수동 요청은 CI 필수 조건의 예외이므로, 오래된 CI를 저장하지 않고도 일관되게 확인한 PR 식별자를 근거로 진행할 수 있습니다.

두 모드 모두 GitHub Enterprise Server를 포함해 PR status-check rollup에 대한 GraphQL 접근이 필요합니다. 클라이언트 측 대체 실행 추정을 위해 `WorkflowRun.event`, App·워크플로 ID나 시각 필드를 요청하지 않습니다. 정확한 head/base 검증과 설정된 필수 체크 정책은 유지합니다. 조회 실패나 불완전한 응답을 통과로 간주하지 않으며 커밋 전체 체크로 자동 전환하지 않습니다.

배포 호스트에서는 CLI에 따로 설정할 것이 없습니다. 제어 명령(`status`, `review ...`, `repo list|show|add|update|remove`, `env ...`)은 `parang` 프로세스 안에서 배포 DB에 바로 실행되며, 데몬이 대시보드에 제공하는 것과 같은 동작을 씁니다. 토큰도 TLS도 데몬 연결도 없습니다. CLI는 유닛과 같은 방식으로 배포를 찾습니다. 유닛의 환경 파일(`PARANG_ENV_FILE`, 기본값은 있을 경우 `~/.config/parang/parang.env`)에서 `PARANG_DATABASE_PATH`, `PARANG_CONFIG_PATH`(기본값 `/etc/parang/config.toml`), GitHub 계정(`PARANG_GITHUB_USER_TOKEN`)을 읽고, 현재 셸에 설정한 변수가 파일 값보다 우선합니다. 시스템 유닛 호스트에서는 `PARANG_ENV_FILE=/etc/parang/parang.env`를 설정하고, 그 파일을 읽고 DB에 쓸 수 있는 계정으로 실행하세요. help는 이 중 아무것도 없어도 동작합니다.

CLI는 데몬과 워커가 DB를 함께 쓰는 방식 그대로(WAL, 5초 busy timeout, 같은 트랜잭션) DB를 열며, DB를 만들거나 마이그레이션하지 않습니다. 스키마가 이 `parang`이 읽는 버전이 아니면 명령은 `UNAVAILABLE`(종료 코드 5)로 실패합니다. user unit 호스트에서는 `parang update`가 `~/.local/bin/parang` 런처를 설치합니다. 이 런처는 실행할 때마다 `PARANG_ENV_FILE`이 선택한 파일(기본값 `~/.config/parang/parang.env`)에서 `PARANG_SOURCE_ROOT`와 `PARANG_BUN_SOURCE`를 읽어 그 트리의 CLI를 실행하며, 그 파일에 지정된 배포를 업데이트·롤백 뒤에도 따라갑니다([README](../README.ko.md#업데이트)). 런처가 설치되기 전에는(0.2.5보다 이전 CLI로 시작한 업데이트는 런처를 설치하지 않습니다) `PARANG_SOURCE_ROOT` 소스 트리에서 `bun run src/cli/bin.ts`를 실행하세요.

사용자 지정 배포 파일을 쓴다면 롤백을 포함해 런처를 실행할 때마다 `PARANG_ENV_FILE`을 그 경로로 설정하세요. `update --env-file <path>`는 해당 업데이트의 파일만 선택하며 런처의 파일 선택을 설정하거나 저장하지 않습니다. 런처는 CLI 인자를 전달하기 전에 선택한 파일을 읽으므로, `--env-file`만으로는 누락되었거나 오래된 선택을 바로잡을 수 없습니다.

제공되는 `parang.service`와 `parang-review-worker.service`는 여전히 `%h/.config/parang/parang.env`를 읽습니다. 사용자 지정 파일을 쓴다면 **설치된 두 user unit 모두**의 `EnvironmentFile` 항목을 같은 절대 경로로 교체하고(drop-in을 쓰면 기존 항목을 먼저 비움), 업데이트나 롤백 전에 `systemctl --user daemon-reload`를 실행하세요. `PARANG_ENV_FILE`은 이 유닛들을 재설정하지 않습니다.

다른 머신의 데몬을 제어하려면 `--endpoint <https-url>`을 주거나 셸에 `PARANG_CONTROL_URL`을 설정합니다(환경 파일의 값으로는 선택되지 않습니다). 원격 모드에서는 데몬 환경에 별도의 무작위 `PARANG_CONTROL_TOKEN`을 설정해 machine API를 켜고, CLI에는 그 토큰과 데몬의 HTTPS URL을 줍니다. 아래 예시는 호스트에서 그대로 실행됩니다. 원격 데몬이라면 먼저 다음을 설정하세요.

```bash
export PARANG_CONTROL_URL=https://parang.example:8787
export PARANG_CONTROL_TOKEN='<데몬과 동일한 전용 토큰>'
```

```bash
parang --help
parang repo update --help
parang repo add YOUR_ORG/YOUR_REPO --id YOUR_ORG/YOUR_REPO --json
parang repo show YOUR_ORG/YOUR_REPO --json
parang repo list --json
parang repo update YOUR_ORG/YOUR_REPO --auto-self-review false --json
parang repo update YOUR_ORG/YOUR_REPO --auto-self-review true --json
parang repo update YOUR_ORG/YOUR_REPO --require-passed-ci true --json
parang repo update YOUR_ORG/YOUR_REPO --require-passed-ci false --json
parang repo update YOUR_ORG/YOUR_REPO --use-webhook true --json
parang repo update YOUR_ORG/YOUR_REPO --use-webhook false --json
parang repo update YOUR_ORG/YOUR_REPO --enabled false --json
parang repo update YOUR_ORG/YOUR_REPO --enabled true --json
parang review request https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --json
parang review status https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --inspect-ci --json
parang review status https://github.com/YOUR_ORG/YOUR_REPO/pull/123 --limit 20 --offset 0 --json
parang review list --repo YOUR_ORG/YOUR_REPO --state RUNNING --limit 20 --offset 0 --json
parang review list --repo YOUR_ORG/YOUR_REPO --state QUEUED --limit 20 --offset 0 --json
parang review list --state BLOCKED
parang review show '<job-id>' --json
parang review priority '<job-id>' high --json
parang review priority https://github.com/YOUR_ORG/YOUR_REPO/pull/123 -20 --json
parang review attempts --repo YOUR_ORG/YOUR_REPO --limit 50 --offset 0 --json
parang review attempts --job '<job-id>' --json
parang status --json
# 먼저 status --json에서 읽은 카드 식별자를 파일로 저장합니다(Overview 카드 숨기기 참고).
parang review dismiss stopped --target stopped.json --confirm --json
parang env list --json
parang env show local --json
# 방금 읽은 revision을 사용합니다. Local만 drain합니다.
parang env update local <revision> --lanes 0 --json
```

저장소 관리 일시 중지는 CLI 옵션이 아니라 대시보드 Settings의 **Managed / Paused** 스위치로 제어합니다. 일시 중지해도 등록된 저장소와 정책, webhook 선호 및 이력은 유지됩니다. 새 검색·알림·자동 접수를 막고 아직 실행을 할당받지 않은 대기 리뷰는 claim하지 않고 보류합니다. 이미 시작된 리뷰와 게시 결과 조정은 계속될 수 있습니다. 일시 중지된 저장소에 대한 수동 `review request`와 `review retry`는 일시 중지 사유와 함께 거부되므로 Settings에서 관리를 재개한 뒤 다시 시도하세요. 재개하면 저장된 설정으로 조건에 맞는 보류 작업을 정상 예약합니다. `repo update --enabled`는 관리 일시 중지가 아니라 **Automatic reviews**를 제어합니다. 끄면 Webhook도 꺼지며 다시 켜도 Webhook은 복원되지 않습니다. Remove는 별개이며 대기 작업을 보류하지 않습니다.

용량은 전역 숫자가 아니라 컴퓨트 환경별 설정입니다. 변경 전에 [컴퓨트 환경](#컴퓨트-환경)을 확인하세요. Local을 0으로 바꿔도 SSH 리뷰는 멈추지 않습니다.

`review status`는 `github.com` PR URL(또는 등록된 엔터프라이즈 호스트·저장소와 정확히 일치하는 식별자)에 대해 데몬이 가진 증거만 읽습니다. 저장소 등록, 대기열 추가, 비공개 PR 정보 조회, GitHub 접근 권한 확인은 하지 않습니다. `remoteAccess: not_checked`는 원격 PR이 없는지, 비공개인지, 접근할 수 없는지를 실시간으로 구분할 수 없다는 뜻입니다. `never_seen`과 `registration`은 알 수 없는 PR과 등록되지 않은 저장소를 구분하고, `registered_no_review`는 관찰된 PR에 작업이 없다는 뜻입니다. `stale_head`는 이전 head의 작업만 있다는 뜻입니다. 관찰된 head에 불변 영수증으로 입증된 `BLOCKED` 작업이 있으면 `disposition: blocked`를 반환하며, 이는 분석·판정이나 리뷰 완료를 뜻하지 않습니다. `observedHead`에는 출처와 관찰 시각이 함께 나오며, **GitHub의 현재 head를 보장하지 않습니다**. `currentJob`은 그 head의 가장 최근 요청으로, 이력 페이지와 무관합니다. `latestJob`은 이전 head를 가리킬 수 있습니다. `history.hasMore`로 범위를 나눠 페이지를 조회합니다. 네이티브 시도와 게시 식별자·상태·대상·판정은 기록되어 있을 때 표시됩니다. 완료된 작업만으로는 리뷰가 게시되었다는 증거가 되지 않으며, 원본 오류나 토큰은 반환하지 않습니다. PR 링크가 기준 링크이며, 이 로컬 조회에서는 리뷰별 URL을 제공하지 않습니다.

마지막 요청 관찰과 CI 관찰의 시각이 같은데 head가 서로 다르면, `review status`는 순서를 추측하지 않고 `ambiguous_head`를 보고하며 `observedHead.sha`와 `currentJob`을 null로 둡니다. 마찬가지로 GitHub 호스트가 바인딩되지 않은 저장소의 과거 작업은 호스트를 명시적으로 바인딩할 때까지 `pullRequestUrl`이 null입니다.

게시 필드는 작업의 현재 evidence epoch만 나타냅니다. 작업을 더 새로운 요청에 재사용하면 이전 게시 기록은 보존되지만 CLI 리뷰 조회에는 표시되지 않습니다.

네이티브 리뷰 pre-POST 게시 쌍은 POST 경계 이전의 네이티브 리뷰 intent/action 쌍으로 검증될 때만 `publication`에 `publication.prePostDisposition`을 추가합니다. `LIVE`는 검증된 쌍이 활성 lease를 가진 실행 중 owner job과 run에 여전히 일치할 때입니다. `SUPERSEDED_PRE_POST`는 쌍이 검증되고 정확한 owner job은 `CANCELLED`/`head_changed`로, run은 `CANCELLED`(`claim_cancelled`/`head_changed`)로 끝났으며, 현재 증거가 같은 pull request의 다른 head를 가리키고 쌍의 head에는 활성 요청이나 살아 있는 작업이 없을 때입니다. 다른 head 증거는 정리되지 않은 리뷰 요청이거나, 그 요청이 정리(cleared)된 경우 다른 head의 살아 있는 `QUEUED`/`RUNNING` job입니다. 다른 head 요청이 정리되었고 더 새로운 살아 있는 job도 없으면 검증된 쌍은 `SUPERSEDED_PRE_POST`가 아니라 `UNKNOWN`입니다. `UNKNOWN`은 이렇게 검증된 쌍의 생존 여부나 대체 여부를 확인할 수 없을 때(예: 이전 head로 돌아온 A→B→A)에만 쓰이며, 검증에 실패한 쌍에 쓰지 않습니다. 합성·소스 다이제스트, provenance 행, 일치하지 않는 신원, 누락된 owner job/run 등 신원·출처·소유권 증거가 없거나 충돌하면 쌍을 분류할 수 없으므로 `UNKNOWN`이 아니라 `prePostDisposition`을 생략(라벨 없음)합니다. 이때 `publication.state`와 최상위 `publicationState`는 여전히 원본 `PENDING`을 표시할 수 있으며, 이렇게 라벨이 없는 것은 조치 가능한 게시 작업의 증거가 아닙니다. `publication.state`는 항상 저장된 원본 네이티브 상태를 유지합니다(예: 대체되거나 미분류인 쌍의 `PENDING`). 입증된 `SUPERSEDED_PRE_POST` 쌍만 최상위 `publicationState`를 생략하며, `LIVE`, `UNKNOWN`, 미분류 및 post-boundary 상태는 기존 최상위 projection을 유지합니다. 같은 필드와 라벨이 `review show`, `review list`, `review status`의 job 객체에서 기본 사람용 출력과 `--json`에 동일하게 나타납니다.

이 분류는 읽기 전용 증거이며 게시·재시도·claim·복구·변경 권한이 아닙니다. 기존 게시·admission·조정 보호가 계속 권위입니다. 보존된 쌍은 폐기·해제·삭제·마이그레이션되지 않으며 durable 상태 변경이나 backfill도 없습니다. CLI로만 조회하고 SQL 정리·삭제·재생·직접 상태 수정을 하지 마세요. A→B→A(이전 head로 복귀)는 현재 요청과 head 증거가 다시 이전 head를 가리키므로 오래된 보존 쌍을 `UNKNOWN`으로 분류할 수 있으며, 과거 대체 사실은 현재 행만으로 영구적으로 복구할 수 없습니다. 신원·출처·소유권 증거가 없거나 충돌하면 쌍을 미분류(라벨 없음)로 두거나 기존 post-boundary 동작으로 fallback하며 `SUPERSEDED_PRE_POST`로 추정하지 않습니다.

`review list`, `review show`, `review status`(`currentJob`, `latestJob`, `history.jobs`)의 `QUEUED` job에는 모든 적격 원격 워커의 공유 소스 준비 풀이 가득 찼을 때만(미시작 준비 네 개) `Waiting for repository source preparation.`이라는 `waitReason`이 들어갑니다. 필수 CI 실패와 CI 승인 대기를 포함한 그 밖의 대기에는 이 필드가 없습니다. 표시 전용이며 접수나 작업 권한을 주지 않습니다. [소스 준비 대기](dashboard.ko.md#소스-준비-대기)를 참고하세요.

CLI와 대시보드는 기존 명시적 수동 리뷰 접수 동작을 포함해 동일한 데몬 제어를 사용합니다. 자동 접수에는 저장소 CI 정책이 계속 적용되며 CLI에 새로운 force/bypass 옵션은 없습니다. 접수 성공은 리뷰 완료가 아닙니다. `review request`는 `{outcome, jobId, message, jobs}`를 반환합니다. `accepted`는 새 리뷰를 대기열에 넣었다는 뜻이고(이미 리뷰했거나 실패·취소·중단된 head도 마찬가지), `live`는 PR의 현재 head·base에서 이미 대기·실행 중인 리뷰 `jobId`가 요청에 답하므로 아무것도 넣지 않았다는 뜻입니다(대기 중인 자동 리뷰는 같은 job 그대로 넘겨받습니다). PR이 닫혔거나 병합된 경우(`closed`), 현재 head의 리뷰 POST 결과가 아직 확정되지 않은 경우(`publication_unresolved`), 읽는 동안 PR이 바뀐 경우(`stale`)에는 아무것도 넣지 않고 이유를 담은 메시지와 함께 `CONFLICT`(종료 코드 4)로 끝납니다. base나 설명이 바뀌어도 자동으로 다시 대기열에 넣지 않으니 리뷰를 다시 요청하세요. 반환 outcome과 작업 상태를 확인하고, 연결 실패 후 변경 명령을 자동 재전송하지 마세요.

취소에는 `review show`가 반환한 `cancellation` 식별자를 사용합니다. 실행 중에는 `review cancel <job-id> --attempt <n>`, 대기 중에는 `--queued-at <timestamp> --after-attempt <n>`이 필요합니다. 오래된 식별자는 새 작업을 중단하지 않고 충돌합니다. `review retry <job-id>`는 실패·취소·중단되었거나 체크아웃 정책으로 차단되었거나 지연 대기 중인 리뷰를 PR의 현재 head에서 새 시도로 대기열에 넣으며, 준비된 용량이 있고 admission hold가 없을 때 다음 claim 대상이 됩니다. 리뷰가 이미 대기·실행 중이거나 게시된 경우, 리뷰 POST 결과가 아직 확정되지 않은 경우, PR이 닫힌 경우에는 아무것도 넣지 않고 `CONFLICT`(종료 코드 4)로 끝납니다. 확정되지 않은 POST는 보통 조정 과정에서 정리됩니다. 정리되지 않는다면(예: 토큰을 다른 계정으로 바꾼 뒤) 먼저 GitHub에서 PR을 확인하고, 그 head에 Parang 리뷰가 게시되지 않았을 때만 `review retry <job-id> --unresolved-post`를 실행하세요. 이 명령은 PR의 가장 최근 시도 head의 POST를 게시되지 않은 것으로 기록하고 감사 기록을 남긴 뒤 재시도를 대기열에 넣습니다(리뷰가 이미 게시되어 있었다면 두 번째 리뷰가 게시됩니다). 그사이 PR에 새 head가 생겼다면 거절되고 아무것도 기록되지 않습니다. 새 head는 옵션 없는 `review retry <job-id>`로 리뷰합니다. `repo update <id> --enabled false|true`는 자동 리뷰를 끄고 켭니다. `repo remove`는 저장소를 목록에서 빼고 알려진 webhook 정리를 요청합니다. 대기·실행 중인 리뷰는 계속되고 수동 리뷰도 되며 이력은 남고, `repo add`로 다시 목록에 넣을 수 있습니다(자동 리뷰는 켜지고 webhook은 꺼진 채). `repo list`는 목록에 있는 저장소만 보여 줍니다. Webhook 변경은 조정 대기 중 `pending`을 반환할 수 있습니다.

중지한 로컬 또는 원격 실행이 실제로 종료됐지만 결과를 확인할 수 없으면(`result_unknown`), 해당 head의 일반 Retry와 자동 접수가 차단됩니다. GitHub에서 리뷰 게시 여부를 확인하고 작업 이력에서 작업 ID와 시도 번호를 확인하세요. 게시된 리뷰가 없고 같은 계산을 반복해도 될 때만 `parang review retry <job-id> --ack-unknown-result <attempt>`를 사용하세요. 새 접수에 성공할 때만 확인 기록이 남습니다. 이 옵션은 중지 확인 중인 실행이나 게시 여부가 불분명한 POST를 해제하지 않으며 `--unresolved-post`와 함께 쓸 수 없습니다.

`review priority <job-id|url> <level>`은 대기 중인 리뷰의 우선순위를 바꿉니다. 대시보드 Queued 카드의 우선순위 메뉴와 같습니다. 다만 실행 환경·SSH 저장소를 절대 앞서지 않습니다. 환경 우선순위가 적격 실행기 중에서 선택하고, SSH 호스트에서는 준비 중인 수가 적은 저장소와 최근 배정이 적은 저장소의 준비 우선순위가 리뷰 우선순위와 FIFO보다 먼저 적용됩니다. level은 대소문자와 관계없이 `critical`(100), `high`(50), `normal`(0), `low`(-50) 중 하나이거나 -100부터 100까지의 정수입니다(음수는 옵션이 아니라 값으로 읽습니다). PR URL을 주면 그 PR의 대기 중인 리뷰를 가리키며, 저장소가 목록에 있든 임의 저장소 수동 리뷰로 기록되었든 같습니다. 성공하면 `{status: updated, jobId, priority}`를 반환합니다. 작업이 없거나 PR에 대기 중인 리뷰가 없으면 `NOT_FOUND`(종료 코드 3), 리뷰가 이미 실행 중이거나 끝났으면 `CONFLICT`(종료 코드 4)로 끝납니다. `review list`와 `review show`는 각 작업의 `priority`를 보여 줍니다.

리뷰 조회는 대시보드의 제한된 활성 카드 목록이 아닌 완료 작업을 포함한 durable job을 조회합니다. `review list --limit 200 --offset 0`으로 최신 요청부터 페이지를 조회하며 limit 최댓값은 500입니다. 필터는 페이지 분할 전에 적용하고 `review show <job-id>`는 페이지 범위와 무관합니다. 대시로 시작하는 id는 옵션을 먼저 놓고 `--`로 구분하세요. 예: `parang repo show --json -- -widget`.

`review list`, `review show`, `review status`의 `latestAttempt`는 job의 현재 evidence epoch에서 가장 최근 시도이며 `{number, state, verdict, environmentId, environmentLabel}`입니다. `environmentId`와 `environmentLabel`은 그 시도가 실행된 환경으로, 같은 run 행에서 읽고 대시보드 Reviews 피드와 같은 라벨을 씁니다(예: `"environmentId": "local", "environmentLabel": "Local"`). 시도에 기록된 환경이 없으면 두 필드 모두 없습니다.

### 리뷰 시도 이력

`parang review attempts [--repo <id>] [--job <job-id>] [--limit <n>] [--offset <n>]`는 읽기 전용이며, 대시보드 **Reviews → Review executions**가 쓰는 정제된 시도별 projection으로 durable 시도를 시도당 한 행씩 보여 줍니다. 각 행에는 `jobId`, `attempt`, `repositoryId`, `repositoryLabel`(owner/name이 유효할 때), `pullRequestNumber`, `pullRequestUrl`, `headSha`, `authorLogin`(마지막으로 관찰한 PR 작성자, 메타데이터가 없으면 생략), `environmentId`와 `environmentLabel`(기록이 없으면 생략), `state`(`RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED`, `BLOCKED`), `startedAt`, `finishedAt`(종료 후), `cancellable`, 기록된 경우 `outcomeCode`와 `firstFailure` `{stage, reason}`, `summary`, 제출된 리뷰의 `result` `{reviewState, headSha, submittedAt, reviewUrl}`가 들어갑니다. 오류, 토큰, 프롬프트, 비공개 경로, 보호된 진단은 포함하지 않습니다. 한 job의 두 시도는 같은 `jobId`에 attempt `1`, `2`인 두 행입니다. job에 조치할 때는 `review show <job-id>`를 쓰세요. `review cancel`이 받는 것은 `cancellable`이 아니라 그 `cancellation` 식별자입니다.

- **범위.** `--repo`는 URL이 아닌 저장소 id(`repo list`에 표시되는 값), `--job`은 리뷰 job id이며 둘 다 정확히 일치해야 합니다. 함께 쓰면 AND로 결합하고 페이지 분할 전에 적용합니다. 일치하는 것이 없으면 `NOT_FOUND`가 아니라 `[]`를 반환합니다. 시간 범위는 없습니다. 대시보드의 선택 기간(기본 7일)과 달리 DB에 남아 있는 모든 시도에 닿습니다.
- **순서.** 정규화한 UTC `startedAt` 최신순, 같으면 `jobId` 오름차순, 그다음 `attempt` 오름차순입니다. 시작 시각을 해석할 수 없는 시도는 맨 뒤에 둡니다.
- **한도.** `--limit` 기본값은 200이고 1..500을 받으며, `--offset` 기본값은 0입니다. 한 번 호출에 한 페이지만 반환하며 무제한 덤프가 아닙니다. 범위를 벗어난 값은 CLI에서, 그리고 데몬에서 다시 `USAGE`(종료 코드 2)로 거부합니다.
- **일관성.** 매 호출이 그 시점의 DB를 읽습니다. 새 시도가 시작되면 이후 offset이 밀리므로, 고정된 집합이 필요하면 `--offset 0`부터 다시 읽거나 `--job`으로 좁히세요. 사람용 출력은 `--json`의 `data`와 같은 JSON 배열을 출력합니다.

```bash
parang review attempts --json
parang review attempts --repo widget --limit 100 --offset 100 --json
parang review attempts --job job-1 --json
# {"ok":true,"data":[{"jobId":"job-1","repositoryId":"widget","environmentId":"local","environmentLabel":"Local","attempt":2,"state":"COMPLETED",...},{"jobId":"job-1","attempt":1,"state":"FAILED",...}]}
```

### Overview 카드 숨기기

`parang review dismiss <completed|stopped|merged> --target <file> --confirm`는 Overview의 숨기기·닫기 버튼과 같은 동작을 정확히 한 카드 식별자에 대해 수행합니다. 그 카드를 숨기기만 하며 취소, Retry, 삭제, 리뷰 이력 변경, GitHub 요청은 하지 않습니다. 숨김은 데몬의 durable 상태이므로 CLI에서 숨긴 카드는 다음 대시보드 새로고침에서, 대시보드에서 숨긴 카드는 `status`에서 사라집니다. 필터, 테마, 펼침, 포커스 같은 브라우저 로컬 설정은 데몬 상태가 아니며 CLI 명령이 없습니다.

`parang status --json`(`data.cards[]`)에서 카드를 읽고, 종류별 대상 필드만 보고된 값 그대로 담은 JSON 파일(64 KiB 이하, 객체 하나)을 만드세요. `kind`를 포함한 추가 필드, 빠진 필드, 잘못된 타입은 아무것도 보내기 전에 `USAGE`(종료 코드 2)로 실패하며, 데몬도 다시 검증합니다.

| 종류 | `status --json`의 카드 | 대상 필드 |
| :--- | :--- | :--- |
| `completed` | `kind: "COMPLETED"`, `lane: "Completed"`(**Hide completed card**) | `repositoryId`, `pullRequestNumber`, `headSha`, `submittedAt`, `dismissalEpoch` |
| `stopped` | `jobId`와 `stopToken`이 있는 `kind: "INACTIVE"`, `tag: "STOPPED"`(**Hide stopped card**) | `jobId`, `stopToken` |
| `merged` | `kind: "COMPLETED"`, `mergedWithoutFix: true`, 태그 `MERGED WITHOUT FIX`(**Dismiss merged review**) | `repositoryId`, `pullRequestNumber`, `headSha`, `submittedAt` |

```bash
# status --json 카드: {"kind":"INACTIVE","tag":"STOPPED","repositoryId":"widget","pullRequestNumber":12,"jobId":"job-12","stopToken":"3f2b6c1e-8d4a-4f0e-9c1a-2b7d5e6f8a90",...}
printf '%s' '{"jobId":"job-12","stopToken":"3f2b6c1e-8d4a-4f0e-9c1a-2b7d5e6f8a90"}' > stopped.json
parang review dismiss stopped --target stopped.json --confirm --json
# {"ok":true,"data":{"status":"dismissed","kind":"stopped","target":{"jobId":"job-12","stopToken":"3f2b6c1e-8d4a-4f0e-9c1a-2b7d5e6f8a90"}}}

# status --json 카드: {"kind":"COMPLETED","lane":"Completed","repositoryId":"widget","pullRequestNumber":11,"headSha":"1111111111111111111111111111111111111111","submittedAt":"2026-12-15T09:30:00.000Z","dismissalEpoch":"2026-12-15T09:00:00.000Z",...}
printf '%s' '{"repositoryId":"widget","pullRequestNumber":11,"headSha":"1111111111111111111111111111111111111111","submittedAt":"2026-12-15T09:30:00.000Z","dismissalEpoch":"2026-12-15T09:00:00.000Z"}' > completed.json
parang review dismiss completed --target completed.json --confirm --json

# status --json 카드: {"kind":"COMPLETED","tag":"MERGED WITHOUT FIX","mergedWithoutFix":true,"repositoryId":"widget","pullRequestNumber":8,"headSha":"8888888888888888888888888888888888888888","submittedAt":"2026-12-14T12:00:00.000Z",...}
printf '%s' '{"repositoryId":"widget","pullRequestNumber":8,"headSha":"8888888888888888888888888888888888888888","submittedAt":"2026-12-14T12:00:00.000Z"}' > merged.json
parang review dismiss merged --target merged.json --confirm --endpoint https://parang.example.test --json
```

결과:

- `{status: "dismissed", kind, target}`(종료 코드 0)는 카드를 숨겼으며 제출한 식별자를 그대로 돌려줍니다.
- `{status: "already_dismissed", kind, target}`(종료 코드 0): CLI든 대시보드든 그 정확한 식별자가 이미 숨겨져 있었으며 새로 기록하지 않습니다. 사람용 출력도 `--json`의 `data`와 같은 객체를 출력합니다.
- `CONFLICT`(종료 코드 4): 식별자가 더 이상 카드와 맞지 않으며 아무것도 숨기지 않습니다. stopped는 `stopToken`이 job의 현재 중지가 아니거나 그 PR의 리뷰가 다시 대기·실행 중인 경우, completed는 현재 작업이나 완료 카드의 `headSha`가 다르거나, `submittedAt`이나 `dismissalEpoch`가 현재 카드와 다르거나(더 새로운 요청이나 리뷰) 그 head가 이후 수정 없이 머지된 경우, merged는 그 PR의 최신 완료 리뷰가 `headSha`와 `submittedAt`이 모두 일치하는 수정 없이 머지된 리뷰가 아닌 경우입니다. `parang status --json`을 다시 읽고 지금 보고되는 식별자를 쓰세요. 이 명령은 최신 카드를 대신 골라 주지 않습니다.
- `NOT_FOUND`(종료 코드 3): job(stopped)이나 저장소를 모르거나, PR에 숨길 완료 리뷰가 없습니다.
- `USAGE`(종료 코드 2): `--confirm`이나 `--target`이 없거나, JSON 파일을 읽을 수 없거나 유효하지 않거나, 대상이 종류별 필드와 정확히 같지 않거나, `merged`의 `submittedAt`을 시각으로 해석할 수 없습니다(대시보드 dismiss와 같은 규칙이며 값은 정규화하지 않고 받은 그대로 비교합니다). 이 경우 데몬의 숨기기까지 가지 않습니다.
- `UNAVAILABLE`(종료 코드 5): 데몬에 completed 또는 stopped 숨기기 어댑터가 없습니다.

completed 카드를 숨겨도 같은 head에 나중에 생기는 **MERGED WITHOUT FIX** 카드는 숨겨지지 않습니다. 그 카드는 별도 식별자를 가지며, 그 카드에 `completed`로 보내면 충돌합니다. `merged`로 닫으세요.

### 체크아웃 정책 차단

`parang review list --state BLOCKED`는 체크아웃의 `.gjc` 디렉터리 바로 아래에 알려진 금지 항목이 있어 차단된 리뷰를 선택합니다. `--state`가 받는 공개 상태는 `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED`, `BLOCKED`이며, `review show <job-id>`도 같은 공개 상태를 반환합니다. 차단 요약은 **Review blocked by checkout policy; no analysis or verdict was produced.**입니다. 런타임 실패나 취소가 아니라 리뷰 SDK를 시작하지 않고 분석 전에 차단된 결과이므로 분석이나 판정을 만들지 않습니다. 대시보드의 기본 카드는 **Inactive / BLOCKED** 하나이며, Retry가 job을 재사용해도 실행 이력의 원래 시도는 **BLOCKED**로 유지됩니다.

`.gjc` 직접 항목 정책은 `agents`만 허용합니다. 실제 금지 입력을 해결하고 `parang review retry <job-id>`를 실행하거나, 새 head가 정상 접수 절차를 따르게 하세요. polling과 리뷰 요청·CI·설명 변경만으로 같은 차단 head를 자동 재분석하지 않습니다. 명시적인 수동 Retry는 CI 면제일 뿐 허용 목록 우회가 아니며, 나머지 권한·보안·체크아웃 정책·실제 리뷰 게시 보호는 모두 유지합니다.

선택적인 호스트 작성 알림은 정확한 커밋에 묶인 네이티브 PR `COMMENT` 리뷰이며, 마지막으로 보이는 줄은 **Reported by parang**입니다. LLM을 사용하지 않고 이슈 댓글로 대체 게시하지 않으며, 분석·승인·판정이나 일반 리뷰 수행의 근거가 아닙니다. 보조 알림 상태인 대기(pending)·지연(deferred)·미확정(unconfirmed)·보고됨(reported)·관찰되지 않음(not observed)·중단(stopped)은 **BLOCKED**를 바꾸지 않습니다. 대시보드의 **View notice** 링크는 확인된 알림에만 나옵니다. 제한된 중복 방지·복구는 자동 재전송이나 전달 성공을 보장하지 않으며, 알림이 분석 완료를 뜻하지도 않습니다. 일반 리뷰의 **Reviewed with parang**은 그대로이며, 이미 봉인된 알림·리뷰의 과거 본문 바이트도 유지합니다.

### 컴퓨트 환경

호스트 로컬 환경 제어에는 배포 DB가 필요하며 GitHub 자격 증명이나 실행 중인 daemon은 필요 없습니다. 원격 호스트를 설치하지 않으며 list/show는 연결도 하지 않습니다.

레인 하나는 critic 하나가 아닌 PR 리뷰 전체 하나를 실행합니다. 컨트롤러는 claim 시점에 설정된 실행 레인 하나를 예약해 최초 준비 예약부터 전체 실행이 끝날 때까지 점유하며, 검증된 물리적 종료나 미전송이 입증된 해제가 있을 때만 반환합니다. 따라서 예약된 작업도 available 레인에서 차감됩니다. 별도로 SSH 호스트는 아직 실행을 시작하지 않은 준비를 저장소별 고정 상한 없이 공유 풀에서 호스트당 최대 네 개까지 허용합니다. 경쟁이 없으면 한 저장소가 네 개를 모두 쓸 수 있고, 경쟁이 있으면 준비 중인 수가 적은 저장소, 최근 배정이 적은 저장소, 기존 리뷰 우선순위와 FIFO 순서로 스케줄합니다. 워커의 resident 실행 저널은 실행 레인을 하드 상한 32개로 제한하며, 컨트롤러 자체의 증거 가져오기와 그래프 검증은 워커 실행 레인·준비 permit과 별개인 controller evidence 슬롯 두 개를 사용합니다. Local(`id: local`)은 기본 제공 환경입니다. 새 DB는 **3레인**으로 설정되지만 워커가 준비 상태를 검증하기 전에는 online 용량이 없습니다. Local도 자체 enabled·레인 한도·배정 우선순위를 가지며, 제거하거나 SSH 설정을 줄 수 없습니다. 로컬 프로바이더·프리셋·샌드박스 준비 문제는 Local만 막고 정상 SSH 환경은 막지 않습니다.

스키마 106+의 원격 전용 배포에서는 Local을 비활성화하거나 원하는 레인 수를 0으로 설정하세요. 이때 `parang update`는 컨트롤러 설정 검증은 유지하되 로컬 프로바이더 디렉터리·프리셋 검사는 생략하며, `PARANG_GJC_AGENT_DIR`가 사용할 수 없는 디렉터리를 가리켜도 같습니다. Local이 활성 상태이고 원하는 레인 수가 양수이면 해당 디렉터리와 유효한 프리셋이 여전히 필요합니다. 일시적인 hold나 blocked/offline 준비 상태는 이 검사를 면제하지 않습니다. 전환 이전 출발 버전은 정확히 스키마 105의 v0.4.0 또는 v0.4.1이어야 하며, 다른 0.4.x 버전은 허용하지 않습니다. 두 버전 모두 로컬 프로비저닝 요건을 유지합니다. 새 소스 트리의 새 프로세스에서 전환을 시작하고 admission hold를 보존해야 하며, `--now`와 전환 경계를 넘는 rollback은 계속 거부합니다. 원격 프리셋은 이 컨트롤러 사전 검사가 아니라 각 실행 호스트에서 검증합니다.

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

`env list`나 `env show`에서 고정 ID와 현재 설정 revision을 읽습니다. 변경은 오래된 revision을 `CONFLICT`로 거부하므로 매 변경 후 다시 조회하세요. Add 기본값은 **1레인**, 우선순위 **0**입니다. Add/update는 `--lanes 0..32`, `--priority -100..100`(또는 `critical`, `high`, `normal`, `low`: 100, 50, 0, -50), `--enabled true|false`, SSH 전용 `--user`, `--port 1..65535`, `--mode auto|native|wsl`, `--distro`, `--entrypoint`, `--runtime-path`, `--workspace-root`, `--cache-root`를 받습니다. Update는 `--label`, `--host`도 받으며 한 가지 이상 변경해야 합니다. 일부 SSH 필드만 수정해도 생략한 필드는 기존 값을 유지합니다. 환경을 다시 만들지 않고 저장된 SSH/WSL 재정의 값을 지우려면 update에 `--clear-user`, `--clear-port`, `--clear-distro`, `--clear-entrypoint`, `--clear-runtime-path`, `--clear-workspace-root`, `--clear-cache-root`를 사용합니다. 각 플래그는 대시보드에서 필드를 비울 때와 똑같이 해당 선택 연결 필드 하나를 같은 revision 기준 patch 안에서 삭제합니다. 빈 문자열은 초기화가 아닙니다. 같은 필드의 값 지정과 지우기는 함께 쓸 수 없고, host는 지울 수 없으며, 실행 모드 초기화는 `--mode auto`입니다. SSH 연결이 없는 Local은 연결 지우기를 `USAGE`로 거부합니다. 결과 연결은 다른 수정과 같이 검증되며 새 호스트 검증과 준비 상태 확인이 필요합니다. `--runtime-path`는 **Bun 실행 파일이 아닌** 실행 호스트의 비공개 런타임·상태 디렉터리입니다. 명시적인 entrypoint와 디렉터리는 WSL에서도 절대 Linux 경로여야 합니다.

```bash
parang env add "Linux reviews" review-host --lanes 2 --priority high --mode native --json
parang env add "WSL reviews" windows-review-host --lanes 1 --mode wsl --distro Ubuntu --json
parang env show '<id>' --json
# 각 동작마다 최신 revision을 사용합니다.
parang env test '<id>' <revision> --json
parang env show '<id>' --json
# 관측된 SHA256 지문을 별도의 신뢰 경로로 먼저 검증하세요.
parang env approve-host-key '<id>' <revision> 'SHA256:<verified-fingerprint>' --json
parang env show '<id>' --json
parang env retry '<id>' <revision> --json
parang env show '<id>' --json
# host·user·mode 등 생략한 연결 설정은 유지합니다.
parang env update '<id>' <revision> --port 2222 --json
# 명시한 WSL 배포판에서 벗어나기: native 모드로 바꾸고 저장된 배포판을 한 revision에서 삭제합니다.
parang env update '<id>' <revision> --mode native --clear-distro --json
```

등록은 실행 호스트를 설치하거나 준비 완료로 인증하지 않습니다. `test`는 제한된 검사, `retry`는 재연결을 요청하며 `requested`는 연결 성공이 아닙니다. 키 승인은 해당 revision에 저장된 후보와 일치해야 합니다. 키가 바뀌면 실행을 차단하며, 인증하려는 그 연결만 믿고 승인하지 마세요. 연결 변경은 pin을 무효화해 새 검증이 필요하고, 남은 체크아웃 custody가 있으면 연결 변경·제거가 거부될 수 있습니다. `remove`는 미해결 예약이나 보존 custody가 없는 유휴 SSH 환경에만 가능합니다.

SSH 계정의 비대화형 실행 환경은 독립적으로 준비합니다. PATH의 설치된 `parang`(또는 `--entrypoint /absolute/path/to/parang`), 등록 ID와 같은 `PARANG_REVIEW_ENVIRONMENT_ID`, 계정 소유의 비공개 프로바이더 디렉터리를 가리키는 `PARANG_GJC_AGENT_DIR`, 기본 `/etc/parang/config.toml`이 아닐 때의 `PARANG_CONFIG_PATH`가 필요합니다. coordinator가 선택한 `gjc.preset`을 실행 호스트에서도 준비하고 그곳에서 `parang review-agent probe`로 검사하세요. 실행 호스트는 리뷰할 커밋을 GitHub에서 직접 가져오므로 `gh`와 `git`을 설치하고 상주 프로세스 계정으로 `gh auth login`(GitHub Enterprise Server는 `--hostname <host>` 추가)을 마쳐야 합니다. 이 계정에는 리뷰 대상 저장소의 읽기 권한이 필요합니다. `parang review-agent probe`는 이 로그인도 확인합니다. 컨트롤러의 배포 환경이나 토큰은 복사하지 마세요. host·user·port·identity SSH 별칭은 지원하지만 `Include`, `Match`, `ProxyJump`, `ProxyCommand`는 거부하고 agent forwarding은 끕니다. 네이티브 실행에는 Linux x86-64/ARM64 glibc, Bubblewrap namespace와 네이티브 subreaper가 필요합니다. WSL2 Linux로 직접 SSH하면 native를 사용하고, Windows OpenSSH는 검증한 WSL2 배포판(`--mode wsl`, 필요하면 `--distro`)이 필요합니다. 런타임·체크아웃·캐시는 Linux 파일시스템에 두세요. 자세한 준비 조건은 [README](../README.ko.md)를 참고하세요.

**Drain과 hold:** `env update local <revision> --lanes 0`은 **Local만** drain합니다. 전체 새 실행을 멈추려면 기존 설정을 기록하고 모든 환경을 0레인으로 바꾸거나 각각 비활성화하세요. 이미 claim한 실행은 취소하지 않으며, 연결이 끊겼거나 미해결인 실행도 재조정할 때까지 예약을 유지합니다. 탐색·CI·webhook·정리·게시 복구는 계속되므로 게시 차단 스위치가 아닙니다. 재개할 때는 각 환경의 최신 revision으로 enabled와 원하는 레인 수(1–32)를 복원합니다. 현재 `runtime concurrency` 명령이나 `/dashboard/api/concurrency` 편집기는 없습니다.

`env list`는 전체 `admissionHold` 사유도 반환합니다. `update` hold는 저장 한도를 바꾸지 않고 모든 새 실행을 막습니다. 업그레이드한 DB는 Local 0레인과 `local_confirmation`을 유지하며, `env confirm-local <revision> <lanes>`로 명시적으로 용량을 확인해야 합니다. 이는 confirmation hold만 해제하고 `update`나 이전 `operator_pause`는 해제하지 않습니다. 후자도 명시적으로 해제할 때만 `--resume-admission`을 추가하세요. 일반 레인 수정은 hold를 해제하지 않으며, 확인은 준비 완료의 증명도 아닙니다. 스키마 경계를 넘는 업그레이드는 [새 프로세스 updater](rollout-runbook.md#compute-environment-cutover)를 사용하세요.

**대시보드와 동일한 제어:** Overview의 **Manage workers**는 Settings → **Review compute environments**로 이동합니다. 같은 enabled·레인·우선순위·SSH 수정(선택 SSH 필드 비우기는 `env update --clear-<field>`), 검사·재연결·검증 키 승인·유휴 환경 제거·Local 확인을 제공합니다. Configured는 저장한 목표 용량이고, online은 현재 호환되고 재조정된 준비 상태(SSH는 pin도)를 요구하며, available은 실행·예약·미해결 수를 빼고 admission hold 중에는 0입니다. 합계에 offline 한도가 있다고 실행 가능한 용량은 아닙니다. 환경 우선순위는 실행 호스트를 선택하고, 리뷰 우선순위는 대기 PR 순서를 정합니다. 어느 쪽도 용량을 만들거나 실행 중 리뷰를 선점하지 않습니다.

### 보류된 리뷰 체크아웃

리뷰 worker는 리뷰가 끝나고 그 리뷰가 띄운 프로세스가 모두 종료되면 체크아웃을 스스로 회수합니다. 일부 체크아웃은 운영자의 해제 승인이 필요합니다. 마커나 경로가 custody 기록과 맞지 않았거나 시작 시 중단된 체크아웃을 남겨 `PRESERVED`가 된 것, 체크아웃이 실패해 부분 트리가 `QUARANTINED`로 남았고 그 리뷰 claim이 더 이상 실행 중이 아닌 것(`reason: materialization_failed`), 그리고 실행 drain 영수증이 생기기 전에 기록되어(`reason: no_drain_proof`) 프로세스가 종료되었음을 어떤 자동 경로도 증명할 수 없는 것입니다. worker는 시작할 때마다 목록에 남은 체크아웃 이름을 `controller worktrees await operator release`로 기록합니다. 매시간 실행되는 경과 시간 기준 정리는 이 체크아웃을 건너뜁니다. 다만 worker가 해당 작업의 프로세스 종료를 별도로 확인할 수 있으면 이미 승인된 해제를 마칠 수 있습니다.

기존 컨트롤러 로컬 custody는 `parang worktree list`가 작업, 상태, 사유와 함께 보여 줍니다. `PARANG_WORKSPACE_ROOT` 아래 디렉터리를 확인한 뒤 `parang worktree release <checkout-name>`으로 지웁니다. 그 체크아웃을 소유한 리뷰 claim이 더 이상 실행 중이 아니고 확정되지 않은 게시가 없으며, custody 마커가 기록과 일치할 때만 지웁니다. 일치하지 않으면 `CONFLICT`(종료 코드 4)로 거부하고 체크아웃은 `PRESERVED`로 남습니다. 모르는 이름은 `NOT_FOUND`(종료 코드 3)입니다. 비공개 리뷰 진단 자료는 마무리해 보존하고 custody 기록은 `RECLAIMED`가 됩니다. 실패한 체크아웃(`materialization_failed`)은 재시작 없이 목록에 나오고, worker가 `controller worktree kept after a failed checkout`으로 한 번 기록합니다. 정확한 마커가 없으므로 해제는 거부되고 트리는 남습니다. 디렉터리를 직접 지운 뒤 다시 해제하면 기록이 정리됩니다.

파일시스템 오류로 승인된 로컬 해제가 중단되면, 해제 권한이 열려 있는 동안 `parang worktree list`에 `REAPING`과 `reason: release_retry`가 표시됩니다. 오류를 해결한 뒤 worker를 기다리지 말고, 격리 디렉터리 이름이 아닌 목록의 원래 체크아웃 이름으로 `parang worktree release <checkout-name>`을 다시 실행하세요. 같은 격리 위치에서 소유권·미확정 게시·마커를 다시 확인합니다. 마커나 경로가 일치하지 않으면 `PRESERVED`로 남깁니다. 자동 정리용 권한이나 업그레이드 전에 이미 `REAPING`이었던 기록에는 운영자 해제 이력이 소급해 붙지 않습니다.

두 명령 모두 제어 명령처럼 배포의 환경 파일에서 DB와 `PARANG_WORKSPACE_ROOT`를 읽고, DB를 만들거나 마이그레이션하지 않으며, worker를 재시작하지 않아도 적용됩니다. worker는 상대 경로인 `PARANG_DATABASE_PATH`와 `PARANG_WORKSPACE_ROOT`를 자기 작업 디렉터리 기준으로 해석하므로, 두 명령은 상대 경로를 사용 오류(종료 코드 2)로 거부합니다. 두 명령은 리뷰 worker를 실행하는 계정으로 실행하고(시스템 유닛 호스트라면 `sudo -u parang env PARANG_ENV_FILE=/etc/parang/parang.env parang worktree list`), root로는 실행하지 마세요. 체크아웃의 비공개 진단 자료는 worker가 소유하므로, `PARANG_WORKSPACE_ROOT`의 소유자가 아닌 계정은 아무것도 바꾸기 전에 사용 오류(종료 코드 2)로 거부됩니다.

환경별 custody는 환경 ID가 `local`이어도 다른 해제 계약을 사용합니다.

```bash
parang worktree list --environment '<environment-id>' --json
# 소유 실행 호스트에서 검사한 뒤, 경로가 아닌 목록의 custody ID를 사용합니다.
parang worktree release '<custody-id>' --environment '<environment-id>' --json
parang worktree list --environment '<environment-id>' --json
```

필터 없는 목록에는 기존 로컬 기록과 환경별 보존 기록이 함께 나옵니다. `--environment`는 기존 컨트롤러 로컬 이름이 아닌 환경 custody를 선택합니다. 해제는 `outcome: requested`와 요청 ID를 반환하는 멱등적인 영속 요청이며, **삭제 완료의 증명이 아닙니다**. 소유 실행 호스트가 drain·마커 일치를 확인하고 fencing된 확인 응답을 보내야 `RECLAIMED`가 됩니다. 호스트가 offline이거나 마커가 안전하지 않으면 pending·held로 남습니다. 컨트롤러 경로를 지우지 않으며 원격이 보고한 경로가 로컬 삭제 권한을 주지도 않습니다. 기존 로컬 기록의 수동 디렉터리 삭제 우회 절차를 환경 custody에 적용하지 마세요. 필터 명령은 절대 `PARANG_DATABASE_PATH`와 배포 DB 소유 계정을 요구하지만 원격 경로나 컨트롤러 workspace root 접근은 필요 없습니다. 모든 worktree 명령은 **배포 호스트 전용**이며 원격 HTTPS 제어 동작이 아닙니다.

`worktree list`의 환경 custody 행(필터 여부와 무관)은 정책과 별도로 보류 사유도 보여 줍니다. `custodyDisposition`은 호스트가 등록한 정책일 뿐(`normal_success`가 기본값) 결과가 아닙니다. `attemptState`는 작업의 최종 상태가 아니라 바로 그 시도(`attempt_id`)의 `review_runs` 상태이므로, 나중에 성공한 작업의 이전 실패 시도가 성공으로 보이지 않습니다. 시도 행이 없으면 `null`입니다. `resultAccepted`는 소유 예약에 시작·수락·봉인된 결과가 있고 그 digest가 custody와 일치할 때만 true입니다. `holdReason`은 빠진 해제 전제 조건 중 첫 번째를 다음 순서로 나타냅니다: `release_requested`, `attempt_live`, `attempt_missing`, `publication_unresolved`, `disposition_conflict`, `operator_hold`, `manual`, `not_drained`, `drain_unverified`, `owner_unverified`, `release_refused`, `result_accepted`, `acceptance_unverified`, `result_not_accepted`. 수락 증거가 불완전하거나 서로 맞지 않으면 `acceptance_unverified`로 표시하고 일괄 해제에서 제외합니다. custody에 남은 결과 digest는 컨트롤러가 바로 그 결과를 영속적으로 거부했을 때만 미수락으로 봅니다. 즉 같은 시도·작업·환경·소유자·원 incarnation·descriptor·결과 digest에 대한 `controller_rejected_analysis` 영수증이 있고, 시작되었으며 수락 시각·봉인·수락 digest가 없고 완료되지 않은 시도여야 합니다. 그 밖의 남은 digest는 영수증이 불일치하거나 부분적이어도 `acceptance_unverified`입니다. 거부는 자동 해제 권한을 주지 않습니다. 자동 해제는 여전히 정확히 수락된 결과와 검증된 drain을 요구하며, drain만으로는 삭제 권한이 생기지 않습니다. `bulkEligible`은 `result_not_accepted`일 때만 true입니다. 즉 소유자가 확인되고 drain이 검증되었지만 수락된 결과 없이 끝난(예: 실패·취소) 시도입니다.

이 행들은 배포 호스트에서 두 단계로 함께 해제할 수 있습니다.

```bash
# 읽기 전용 미리보기: 정렬된 일괄 해제 대상 custody ID와 바로 그 묶음에 대한 불투명 확인값.
parang worktree release-bulk --environment '<environment-id>' --json
# 미리보기한 묶음만 정확히 해제 요청합니다.
parang worktree release-bulk --environment '<environment-id>' --confirm '<confirmation>' --json
```

미리보기는 아무것도 바꾸지 않으며, 변화가 없으면 같은 결과를 반복합니다. `--environment`는 필수입니다(사용 오류, 종료 코드 2). 확인은 `outcome: requested`와 미리보기한 행마다 `{custodyId, requestId}`를 반환합니다. 각 행은 한 트랜잭션에서 운영자 해제 요청이 되며, 단건 해제와 같이 호스트 검증과 fencing된 확인 응답으로만 완료됩니다. 미리보기 이후 행이 추가·해제·수락·변경되었거나, 확인값이 잘못되었거나 다른 환경의 것이거나 이미 사용되었다면 아무것도 요청하지 않고 `CONFLICT`(종료 코드 4)로 실패합니다. 다시 미리보기하세요. 재연결이나 reconcile에서 호스트가 바뀌지 않은 custody를 다시 보내도 아무것도 바뀌지 않으며 확인값도 유효합니다. 첫 drain이나 새로 남은 결과 digest 같은 새 증거만 확인값을 만료시킵니다. 다른 사유로 보류된 행, 기존 자동 요청, 다른 환경의 행은 건드리지 않으니 하나씩 확인해 해제하세요. 어떤 경로도 체크아웃을 스스로 지우지 않습니다. worker는 로컬 workspace 유무와 관계없이 시작할 때 `environment worktree custody awaits release`로 개수, 일괄 해제 대상 개수, 보류 사유별·환경별 개수, 최대 20개의 custody ID(호스트 경로는 제외)를 기록하며, 아무것도 요청하지 않습니다.

저장소 정책의 소유자는 DB이며 TOML로 설정하지 않습니다. 변경은 SQLite에 영속적으로 저장되며 재시작해도 바뀌지 않습니다. `repo list`와 `repo show`는 일반 출력과 `--json` 출력 모두에서 `autoSelfReview` 스케줄링 설정을 반환합니다. `repo update`는 지정한 필드만 바꾸고, 생략한 설정은 저장된 값을 유지합니다. `repo add`는 위의 등록 옵션만 받으며 정책 플래그는 받지 않습니다. 등록 후 `repo update`로 변경하세요.

**자동 자기 리뷰는 신규 등록에서 기본 ON**입니다. 이 설정을 처음 도입한 마이그레이션은 비활성화되었거나 목록에서 제거된 행을 포함한 모든 기존 저장소를 ON으로 초기화했지만, 이후 업그레이드는 OFF를 포함한 저장값을 유지합니다. 마이그레이션 자체는 작업을 대기열에 넣지 않습니다. 자동 자기 리뷰가 ON인 상태에서 첫 탐색이 성공하면, 인증된 GitHub 계정이 작성한 기존 OPEN·비초안 PR도 리뷰 요청 없이 일반 CI·리뷰 경로에 들어갈 수 있어 대기열과 GitHub API 부하가 늘어날 수 있습니다. 목록 등록·enabled·CI 조건은 계속 적용됩니다. 자기 리뷰는 항상 일반 이슈 댓글이 아닌, 커밋에 묶인 네이티브 `COMMENT` 리뷰와 본문의 검토 결과를 사용합니다.

`repo update <id> --auto-self-review false`는 **새로운** 자동 자기 리뷰 접수만 막습니다. 이미 접수된 대기·실행 중 리뷰와 정상 재시도는 리뷰 식별자 조정 과정에서도 계속됩니다. 이 스케줄링 설정을 바꿔도 리뷰 식별자는 바뀌지 않고, 작업을 취소하거나 무관한 리뷰를 다시 대기열에 넣지 않습니다. 실제 계정·호스트 식별, 리뷰 요청, head·base·설명 및 CI 안전 검사는 그대로 적용됩니다. 자동 자기 리뷰가 OFF여도 내 PR을 명시적으로 수동 요청할 수 있으며, 실제 GitHub 리뷰 요청도 이 스케줄링 스위치와 독립적입니다. `--enabled`를 바꿔도 저장된 자동 자기 리뷰 선호값은 바뀌지 않습니다. 저장소를 제거했다가 다시 추가해도 등록 기본값으로 되돌리지 않고, 운영자가 나중에 선택한 자동 자기 리뷰 OFF를 포함한 저장 정책을 유지합니다.

`repo update <id> --pr-notices false`는 그 저장소의 PR에 Parang이 남기는 CI 실패 댓글과 병합 충돌 댓글을 끕니다([PR 알림](architecture.ko.md#pr-알림) 참고). 기본값은 ON입니다. OFF로 바꾸면 열려 있는 알림의 추적을 멈추고 이미 단 댓글은 고치지 않습니다. 다시 ON으로 바꾸면 그때 CI 실패나 충돌로 기다리는 PR에 댓글을 달지만, 이미 알린 실패나 충돌을 다시 알리지는 않습니다. 리뷰, 스케줄링, 리뷰 식별자는 바꾸지 않습니다.

호스트에서 명령이 만든 변경은 영속 행이고, 데몬과 리뷰 워커는 대시보드의 변경과 똑같이 이를 읽습니다(두 프로세스는 원래 SQLite로만 서로 조율합니다). 그래서 재시작이나 신호 없이 반영됩니다.

| 명령 | 반영 시점 |
| :--- | :--- |
| `status`, `review list/show/status/attempts`, `repo list/show`, `env list/show` | DB를 바로 읽음. 환경 조회는 실행 호스트에 연결하지 않음 |
| `review dismiss` | 카드를 바로 숨김. `status`와 다음 대시보드 새로고침에 반영되며 리뷰·워커·GitHub 상태는 바꾸지 않음 |
| `env add/update/remove/confirm-local` | revision을 확인해 즉시 저장. 새 claim에는 현재 준비 상태·용량과 admission hold 해제가 필요하며, 한도 감소·비활성화는 취소 없이 drain |
| `env test/retry/approve-host-key` | 검사·재연결 요청 또는 검증한 키 승인을 저장. 접수 성공을 준비 완료로 해석하지 말고 이후 관측을 확인 |
| `review priority` | 준비된 용량과 admission hold 조건을 충족한 다음 claim |
| `review cancel`(대기) | 즉시. 워커가 claim하기 전에 작업이 취소됨 |
| `review cancel`(실행 중) | claim이 즉시 회수되고, 워커 heartbeat(10초마다)가 이를 보고 실행을 중단함. 아무것도 게시하지 않음 |
| `review request`, `review retry` | 데몬 계정으로 GitHub를 읽고(데몬이 대시보드 요청에 하듯) 리뷰를 대기열에 넣음. 실행은 준비된 용량과 admission hold 해제를 기다림 |
| `repo add`, `repo update`, `repo remove` | 행은 즉시 바뀜. 새로 추가하거나 다시 켠 저장소의 리뷰 요청·조건에 맞는 자동 자기 리뷰 탐색은 데몬의 다음 reconciliation(`PARANG_POLL_INTERVAL_MS`, 기본 2분)부터 시작됨. webhook 변경은 명령이 직접 적용하거나, `pending`이면 그 reconciliation에서 적용됨 |

웹훅을 변경하려면 저장소에 기록된 GitHub 호스트가 설정된 호스트와 일치해야 합니다. 바인딩이 없거나 호스트가 다르면 웹훅 요청을 보내지 않습니다. 생성 요청이나 추적되지 않은 웹훅의 변경 요청이 GitHub에 전달됐을 가능성이 있지만 응답을 검증하지 못했다면, 웹훅을 꺼도 상태는 `pending`으로 남습니다. Parang은 삭제 완료로 표시하거나 URL만 보고 웹훅을 삭제하지 않습니다.

오프라인 복구 명령 `repo bind-host`, `repo recovery-list`, `repo attest-publication`도 로컬 DB를 열지만, 현재 셸의 `PARANG_DATABASE_PATH`가 가리키는 DB만 엽니다(환경 파일은 읽지 않음). 설정 파일은 `PARANG_CONFIG_PATH`로 지정합니다(기본값 `/etc/parang/config.toml`). 사용하기 전에 운영자 복구 절차를 따르세요. 제어 명령과 달리 이 명령들은 DB를 열 때 스키마를 생성하거나 마이그레이션할 수 있습니다. 호스트 바인딩과 게시자 증명은 감사 기록이 남는 영속 증거를 쓰므로, 문서화된 운영자 절차에 따라서만 사용하세요.

원격 모드(`--endpoint` 또는 `PARANG_CONTROL_URL`)의 CLI는 SQLite를 열지 않고 GitHub 자격 증명도 필요 없습니다. **모든 원격 CLI 연결은 루프백을 포함해 인증된 HTTPS가 필요합니다.** 데몬이 멈춘 사이 다른 로컬 UID가 비특권 HTTP 포트를 차지해 bearer 토큰을 가로챌 수 있기 때문입니다. 평문 HTTP는 자격 증명을 보내기 전에 거부합니다. 직접 TLS 연결은 상속된 프록시 설정을 무시하고, 인증서 체인과 호스트 이름을 검증하며, 검증을 건너뛰는 옵션이 없습니다. `--endpoint <URL>`은 `PARANG_CONTROL_URL`보다 우선합니다. 대시보드 Basic 인증과 trusted-tailnet 모드는 `/control/v1`을 인증하지 않습니다.

원격 모드에서는 신뢰할 수 있는 인증서를 쓰는 기존 HTTPS reverse proxy를 사용하거나, 하나뿐인 데몬을 시작하기 **전에** `PARANG_TLS_CERT_FILE`과 `PARANG_TLS_KEY_FILE`을 모두 설정해 기존 리스너에서 TLS를 켭니다(그러면 대시보드·webhook·제어 URL이 모두 HTTPS가 됩니다). 개인 키는 데몬 소유자만 읽을 수 있게 제한하세요. 사설 CA를 쓴다면 CLI에는 `PARANG_CONTROL_CA_FILE`로 공개 PEM 인증서만 주고, 서버 키는 절대 배포하지 마세요. 로컬 개발 환경에서는 관리자 권한 없이 사설 인증서를 만들 수 있습니다.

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

polling과 대시보드만 쓰는 HTTP 데몬이거나, CLI를 호스트에서 로컬로 실행하거나, 신뢰하는 HTTPS proxy가 TLS를 종료한다면 TLS 파일은 선택 사항입니다. 다만 원격 CLI는 HTTP를 절대 허용하지 않습니다. SSH 터널을 쓸 때도 터널 안에서 검증된 TLS를 유지해야 합니다. 이는 네이티브 리뷰가 다른 UID의 포트 탈취 가능성을 찾아낸 뒤, #34의 원래 신뢰 루프백 HTTP 예외를 의도적으로 강화한 것입니다.

`--json`은 stdout에 `{ok:true,data}`, 오류 시 stderr에 `{ok:false,error:{code,message,diagnosticId?}}`를 반환합니다. 원격 모드에서 데몬이 실패를 로그로 남길 수 있을 때는 요청별 임의 `diagnosticId`가 추가되며, 이 값은 데몬 진단 로그 줄의 `[diagnostic …]`과 일치합니다. 텍스트 모드는 같은 접미사를 덧붙이고, 로그가 남지 않은 실패에는 이 필드가 없습니다. 호스트에서는 예상 밖 실패의 원인을 그대로 출력합니다(`<operation> failed: …`, 알려진 비밀 형식은 가림). 종료 코드는 성공 `0`, 사용법 `2`(`PARANG_DATABASE_PATH` 누락이나 설정 오류 포함), 미발견 `3`, 충돌 `4`, 연결·인증 불가 또는 이 `parang`이 열 수 없는 DB `5`, 예상 밖 오류 `1`입니다. RPC가 성공해도 `data`의 도메인 결과가 `live`나 `pending`일 수 있으므로 확인하세요. 자격증명은 명령 인자가 아닌 환경변수로 전달합니다. MCP, wait/watch, 통신 요청 중복 제거, Unix socket은 구현 범위에 포함하지 않습니다.
