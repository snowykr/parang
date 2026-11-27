# 대시보드

[English](dashboard.md) | [한국어](dashboard.ko.md)

[README](../README.ko.md)의 5단계를 자세히 설명합니다.

## 수동 리뷰 요청

추가하지 않은 저장소는 목록에 넣지 않은 채 한 번만 기록되고, 리뷰는 평소처럼 PR 카드로 보입니다. 마지막 확인 시점에 계정이 리뷰어로 요청되어 있거나 그 PR에 계정이 남긴 `COMMENT` 외 마지막 리뷰가 dismiss되지 않은 `CHANGES_REQUESTED`면 정식 리뷰를, 아니면 `COMMENT` 리뷰를 게시합니다(계정 자신의 PR에는 항상 `COMMENT`). 요청할 때마다 새 리뷰를 시작합니다. 이미 리뷰한 head여도, base나 설명이 그대로여도 마찬가지입니다. 다만 같은 head·base의 리뷰가 이미 대기·실행 중이면 두 번째 리뷰를 넣지 않고 그 리뷰의 job을 알려 줍니다. 대기 중인 자동 리뷰는 같은 job 그대로 수동 요청이 넘겨받고, 이전 head나 base의 리뷰는 새 리뷰로 대체됩니다. 요청은 Retry처럼 그 PR의 Stop도 풉니다. PR이 닫혔거나 병합된 경우, 현재 head의 리뷰 POST 결과가 아직 확정되지 않은 경우(두 번 게시될 수 있으므로)에만 아무것도 넣지 않고 이유를 알려 줍니다. 없거나 접근할 수 없는 PR은 그렇게 알려 줍니다.

**카드 정렬:** **Updated** 줄 오른쪽 버튼으로 상태별 열 안의 **Newest first**(최신순, 기본값)와 **Oldest first**(오래된순)를 전환합니다. 화면 갱신 시각이 아닌 기록된 카드 활동 시각을 기준으로 정렬합니다. 자동 갱신과 탭 전환 중에는 선택을 유지하며 페이지를 다시 열면 최신순으로 시작합니다. 기록된 시각이 없는 카드는 항상 마지막에 표시합니다. 화면 순서만 바꾸며 워커 우선순위나 실행 순서는 변경하지 않습니다.

**Reviews → Review executions**는 이전 controller session ID 대신 실제 워커 실행 이력을 최대 200개 표시하며, 실행 중인 작업이 먼저 나옵니다. 탭이 보이는 동안 5초마다 갱신되고, 각 행에서 해당 시도의 상태·안전하게 분류된 실패 사유·워커 시작 및 종료 시각(브라우저 현지 시간대)과 GitHub에서 확인된 리뷰 링크를 볼 수 있습니다. **Comment review**는 승인이 아니며, 검증된 결과가 없는 **Completed**도 게시 성공을 뜻하지 않습니다. 재시도 이력은 별도 행으로 유지합니다. 에이전트·lane별 세부 진행률과 원본 로그는 이 목록에 제공하지 않습니다. **Stop**은 표시된 실행 시도에만 적용되며, 대기 요청은 Overview에서 확인합니다.

**저장소 목록:** 목록의 저장소마다 **Automatic reviews** 스위치, **Require passed CI**, **Webhook**, **Self-review COMMENT**, **CI source**, **Required checks**(한 줄에 하나) 설정과 **Remove** 버튼이 있습니다. **Required checks**는 반드시 있어야 할 체크 이름을 더할 뿐입니다. **Require passed CI**가 켜져 있으면 자동 리뷰는 그 head의 모든 체크가 통과하거나 건너뛰어질 때까지 기다리며, 목록의 체크는 그중에 정확히 한 번씩 있어야 합니다. 조건을 목록의 체크로 좁히는 것이 아니며, 체크가 하나도 없는 head는 통과하지 못합니다. 따로 빼 주는 체크가 없으므로, 리뷰가 게시되어야 통과하는 체크가 있는 저장소의 자동 리뷰는 계속 기다립니다. 그런 저장소에서는 **Queue review**를 쓰거나 Require passed CI를 끄세요. 설정과 관계없이 자동 리뷰는 head의 체크가 실행 중인 동안 기다리고, 수동 리뷰는 어느 쪽도 기다리지 않습니다. Require passed CI, Self-review COMMENT, CI source, required checks를 바꾸면 `repo update`와 마찬가지로 이전 설정으로 대기·실행 중이던 리뷰가 새 설정으로 다시 대기열에 들어갑니다(실행 중이던 리뷰는 중단된 뒤 다시 실행됩니다). 리뷰 POST가 이미 펜스된 리뷰는 재조정이 마무리합니다. 자동 리뷰를 끄면 저장소와 나머지 설정은 목록에 그대로 두고 새 자동 리뷰를 멈추며 webhook도 끕니다. 자동 리뷰를 다시 켜도 webhook은 다시 켜지지 않으니 **Webhook** 설정이나 `repo update <id> --use-webhook true`로 켭니다. 자동 리뷰가 꺼진 저장소에서는 webhook을 켤 수 없으며 두 방법 모두 거절합니다. webhook을 설정하지 못하면(예: `PARANG_GITHUB_WEBHOOK_URL` 미설정) 그 이유가 **Webhook** 설정 아래와 `repo show`(`runtime.repositories[].webhookLastError`)에 표시됩니다. **Remove**는 저장소를 목록에서 뺍니다. 어느 쪽도 이미 대기·실행 중인 리뷰를 취소하지 않으며(취소는 리뷰별 Stop으로 합니다. PR을 닫으면 그 리뷰는 끝납니다), 수동 리뷰도 계속 됩니다. 대기·실행 중인 리뷰 없이 CI나 접수를 기다리던 리뷰 요청은 자동 리뷰가 꺼져 있거나 저장소를 뺀 동안 보드에서 사라지고, 다시 켜면 돌아옵니다. 뺀 저장소를 **Add repository**나 `repo add`로 다시 추가하면 같은 id·설정·이력을 가진 저장소가 목록에 돌아오며, 자동 리뷰는 입력란의 **Automatic reviews** 체크 상태를 따릅니다. webhook은 다시 켜기 전까지 꺼져 있습니다. 자동 리뷰가 켜진 저장소의 GitHub 조회가 실패하면(예: 저장소가 삭제됐거나 계정이 접근 권한을 잃어 *repository not found or not accessible*로 표시) 목록의 저장소 이름 아래에 어떤 조회가 실패하는지와 마지막 성공 시각이 나오고, `parang repo show <id> --json`의 `runtime.repositories[0].discoveryErrors`에도 같은 내용이 나옵니다. 다른 저장소는 매 주기 그대로 조회합니다.

**Stop 보호:** 두 탭 모두 화면에 표시된 실행 시도만 중단합니다. Overview의 대기 요청 취소는 해당 대기 상태가 그대로인 경우에만 적용되며, 확인 전에 실행이 시작되거나 재시도되면 새 작업을 중단하는 대신 거부합니다. 충돌 시 새로고침 후 현재 카드를 확인하세요.
