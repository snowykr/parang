# CLI

[English](cli.md) | [한국어](cli.ko.md)

## 명령

| 명령 | 하는 일 |
| :--- | :--- |
| `parang status` | control plane 상태 |
| `parang review request <url>` | 계정이 읽을 수 있는 PR의 수동 리뷰를 대기열에 넣음 |
| `parang review status <url>` | 아무것도 요청하지 않고, daemon이 그 PR에서 마지막으로 관찰한 내용 |
| `parang review list` / `review show <job-id>` | 리뷰 작업 목록(최신순)과 취소 식별자를 포함한 작업 하나 |
| `parang review cancel <job-id>` / `review retry <job-id>` | 리뷰 중지, 새 시도 대기열 추가(`--unresolved-post`는 확정되지 않은 POST를 정리) |
| `parang review priority <job-id\|url> <level>` | 대기 중인 리뷰의 우선순위 변경(`critical`, `high`, `normal`, `low` 또는 -100..100) |
| `parang repo list` / `show` / `add` / `update` / `remove` | 저장소 목록과 저장소별 정책 |
| `parang runtime concurrency get` / `set <0-32>` | 동시에 실행할 리뷰 수(0이면 새 시작을 멈춤) |
| `parang update ...` | 사용자 유닛 배포의 업데이트·롤백([README](../README.ko.md#업데이트)) |
| `parang config validate <path>` | 설정 파일 검사(`PARANG_GJC_AGENT_DIR`가 있으면 프리셋도) |
| `parang version` | 버전과 소스 리비전 |
| `parang daemon` / `parang review-worker` | 두 서비스 프로세스 |

모든 옵션은 `parang help <command>`로 봅니다. `repo update`는 `--enabled`, `--require-passed-ci`, `--use-webhook`, `--comment-on-self-review`(각각 `true`/`false`), `--ci-source rest_check_runs|graphql_status_check_rollup`, `--required-ci-checks '<json 배열>'`(`'[]'`이면 비움)을 받습니다. `repo add <owner/name>`은 GitHub에서 저장소와 기본 브랜치를 읽습니다(`--default-branch`는 그와 같아야 함). `--id`가 없으면 id는 `github-` 뒤에 소문자 `owner/name`의 SHA-256을 붙인 값이며, 대시보드가 붙이는 id도 같습니다. `repo list`에서 확인할 수 있습니다. `repo bind-host`, `repo recovery-list`, `repo attest-publication`은 아래에서 설명하는 오프라인 복구 명령입니다.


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
parang review priority '<job-id>' high --json
parang review priority https://github.com/YOUR_ORG/YOUR_REPO/pull/123 -20 --json
parang runtime concurrency get --json
parang runtime concurrency set 3 --json
parang runtime concurrency set 0 --json
```

동시 실행 수는 **0부터 32까지**의 영속적인 동시 PR 한도이며, 리뷰 하나 안의 하위 에이전트 수가 아닙니다. 0이면 새 리뷰를 시작하지 않고, 값을 줄이면 진행 중인 리뷰는 취소되지 않고 끝까지 실행됩니다.

`review status`는 `github.com` PR URL(또는 등록된 엔터프라이즈 호스트·저장소와 정확히 일치하는 식별자)에 대해 데몬이 가진 증거만 읽습니다. 저장소 등록, 대기열 추가, 비공개 PR 정보 조회, GitHub 접근 권한 확인은 하지 않습니다. `remoteAccess: not_checked`는 원격 PR이 없는지, 비공개인지, 접근할 수 없는지를 실시간으로 구분할 수 없다는 뜻입니다. `never_seen`과 `registration`은 알 수 없는 PR과 등록되지 않은 저장소를 구분하고, `registered_no_review`는 관찰된 PR에 작업이 없다는 뜻입니다. `stale_head`는 이전 head의 작업만 있다는 뜻입니다. `observedHead`에는 출처와 관찰 시각이 함께 나오며, **GitHub의 현재 head를 보장하지 않습니다**. `currentJob`은 그 head의 가장 최근 요청으로, 이력 페이지와 무관합니다. `latestJob`은 이전 head를 가리킬 수 있습니다. `history.hasMore`로 범위를 나눠 페이지를 조회합니다. 네이티브 시도와 게시 식별자·상태·대상·판정은 기록되어 있을 때 표시됩니다. 완료된 작업만으로는 리뷰가 게시되었다는 증거가 되지 않으며, 원본 오류나 토큰은 반환하지 않습니다. PR 링크가 기준 링크이며, 이 로컬 조회에서는 리뷰별 URL을 제공하지 않습니다.

마지막 요청 관찰과 CI 관찰의 시각이 같은데 head가 서로 다르면, `review status`는 순서를 추측하지 않고 `ambiguous_head`를 보고하며 `observedHead.sha`와 `currentJob`을 null로 둡니다. 마찬가지로 GitHub 호스트가 바인딩되지 않은 저장소의 과거 작업은 호스트를 명시적으로 바인딩할 때까지 `pullRequestUrl`이 null입니다.

게시 필드는 작업의 현재 evidence epoch만 나타냅니다. 작업을 더 새로운 요청에 재사용하면 이전 게시 기록은 보존되지만 CLI 리뷰 조회에는 표시되지 않습니다.

CLI와 대시보드는 기존 명시적 수동 리뷰 접수 동작을 포함해 동일한 데몬 제어를 사용합니다. 자동 접수에는 저장소 CI 정책이 계속 적용되며 CLI에 새로운 force/bypass 옵션은 없습니다. 접수 성공은 리뷰 완료가 아닙니다. `review request`는 `{outcome, jobId, message, jobs}`를 반환합니다. `accepted`는 새 리뷰를 대기열에 넣었다는 뜻이고(이미 리뷰했거나 실패·취소·중단된 head도 마찬가지), `live`는 PR의 현재 head·base에서 이미 대기·실행 중인 리뷰 `jobId`가 요청에 답하므로 아무것도 넣지 않았다는 뜻입니다(대기 중인 자동 리뷰는 같은 job 그대로 넘겨받습니다). PR이 닫혔거나 병합된 경우(`closed`), 현재 head의 리뷰 POST 결과가 아직 확정되지 않은 경우(`publication_unresolved`), 읽는 동안 PR이 바뀐 경우(`stale`)에는 아무것도 넣지 않고 이유를 담은 메시지와 함께 `CONFLICT`(종료 코드 4)로 끝납니다. base나 설명이 바뀌어도 자동으로 다시 대기열에 넣지 않으니 리뷰를 다시 요청하세요. 반환 outcome과 작업 상태를 확인하고, 연결 실패 후 변경 명령을 자동 재전송하지 마세요.

취소에는 `review show`가 반환한 `cancellation` 식별자를 사용합니다. 실행 중에는 `review cancel <job-id> --attempt <n>`, 대기 중에는 `--queued-at <timestamp> --after-attempt <n>`이 필요합니다. 오래된 식별자는 새 작업을 중단하지 않고 충돌합니다. `review retry <job-id>`는 실패·취소·중단되었거나 지연 대기 중인 리뷰를 PR의 현재 head에서 새 시도로 대기열에 넣고, 워커가 곧바로 가져갑니다. 리뷰가 이미 대기·실행 중이거나 게시된 경우, 리뷰 POST 결과가 아직 확정되지 않은 경우, PR이 닫힌 경우에는 아무것도 넣지 않고 `CONFLICT`(종료 코드 4)로 끝납니다. 확정되지 않은 POST는 보통 조정 과정에서 정리됩니다. 정리되지 않는다면(예: 토큰을 다른 계정으로 바꾼 뒤) 먼저 GitHub에서 PR을 확인하고, 그 head에 Parang 리뷰가 게시되지 않았을 때만 `review retry <job-id> --unresolved-post`를 실행하세요. 이 명령은 PR의 가장 최근 시도 head의 POST를 게시되지 않은 것으로 기록하고 감사 기록을 남긴 뒤 재시도를 대기열에 넣습니다(리뷰가 이미 게시되어 있었다면 두 번째 리뷰가 게시됩니다). 그사이 PR에 새 head가 생겼다면 거절되고 아무것도 기록되지 않습니다. 새 head는 옵션 없는 `review retry <job-id>`로 리뷰합니다. `repo update <id> --enabled false|true`는 자동 리뷰를 끄고 켭니다. `repo remove`는 저장소를 목록에서 빼고 알려진 webhook 정리를 요청합니다. 대기·실행 중인 리뷰는 계속되고 수동 리뷰도 되며 이력은 남고, `repo add`로 다시 목록에 넣을 수 있습니다(자동 리뷰는 켜지고 webhook은 꺼진 채). `repo list`는 목록에 있는 저장소만 보여 줍니다. Webhook 변경은 조정 대기 중 `pending`을 반환할 수 있습니다.

`review priority <job-id|url> <level>`은 대기 중인 리뷰의 우선순위를 바꿉니다. 대시보드 Queued 카드의 우선순위 메뉴와 같으며, 우선순위가 높은 리뷰를 먼저 가져갑니다. level은 대소문자와 관계없이 `critical`(100), `high`(50), `normal`(0), `low`(-50) 중 하나이거나 -100부터 100까지의 정수입니다(음수는 옵션이 아니라 값으로 읽습니다). PR URL을 주면 그 PR의 대기 중인 리뷰를 가리키며, 저장소가 목록에 있든 임의 저장소 수동 리뷰로 기록되었든 같습니다. 성공하면 `{status: updated, jobId, priority}`를 반환합니다. 작업이 없거나 PR에 대기 중인 리뷰가 없으면 `NOT_FOUND`(종료 코드 3), 리뷰가 이미 실행 중이거나 끝났으면 `CONFLICT`(종료 코드 4)로 끝납니다. `review list`와 `review show`는 각 작업의 `priority`를 보여 줍니다.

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
