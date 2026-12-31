# ADR 0042: 리뷰 독립 동등성 판정 — 사후 교차 축 통합

- 상태: 승인된 설계 결정(구현 범위). 구현 완료·테스트 통과·정식 자격 통과·운영 활성화 승인이 아니다.
- 날짜: 2026-12-31
- 정책 모드: `v4/off`(기본), `v4/equivalence-v1`(선택)
- 번호: 작성 시점에 `docs/adr/`와 git 이력에 기존 ADR이 없어 `0042`는 중복 없는 최초 번호다.

## 맥락

서로 다른 리뷰 축이 같은 결함을 표현만 다르게 보고하면, 기존 정규화 기반 병합은 다른 원인을 합치거나 고유 주장·증거를 잃을 수 있다. 반대로 모든 것을 분리하면 같은 결함이 여러 finding으로 중복 게시된다. 이 ADR은 기존 승인·귀속·복원·독립 검증·mixed/sameTitle fail-closed·평가기 계산을 완화하지 않고, 표현이 다른 동일 결함을 사후에 독립 확인해 통합하는 경계를 정한다.

핵심 불변식은 세 가지다: (1) 근거가 완전히 같지 않으면 합치지 않는다. (2) 호스트 검증과 fresh 독립 확인을 모두 통과한 경우에만 치환한다. (3) 선택 동등성 작업은 원본 수락·기존 기한·비용 상한을 훼손하지 않는다.

## 결정

### 결정 1 — 소유권과 확인 시점

- **귀속 전(a–c)**: 기존 필수 ledger의 후보가 서로 다른 축에서 보고될 때, 원문 `title`/`explanation`/`action`이 코드포인트 단위로 완전 일치(대소문자·공백 정규화 금지), 완전한 제출 witness(evidence revision/path/range/quote+attribution/anchor)가 완전 일치, `severity`·`blocking`이 일치, 서로 다른 축이며 원본 제출과 소유자의 대응이 유일·무모호할 때만 **귀속 전에** 하나의 잠정 합집합 소유자를 정한다. 이 단계에서 `hostConfirmation` 유무는 요구하지 않는다.
- 잠정 소유자는 각 축 원본 키→단일 잠정 owner·witness digest의 원본 매핑을 보존한다. 별도 second ledger, 축별 추가 증명 작업, 두 번째 귀속 판정을 만들지 않는다. 같은 축 중복, 완전 witness 누락, 정규화로만 같은 제출, 모호한 대응, witness/처분 불일치는 합치지 않고 기존 게이트로 fail-closed다.
- **귀속 후(d)**: 기존 귀속 분류는 멤버/축별이 아니라 단일 잠정 합집합 소유자·witness digest 단위로 한 번 수행한다.
  - 독립 확인이 필요 없는 분류에서는 양쪽 `hostConfirmation` 부재를 정상으로 허용하며 단일 축 합집합 finding이 추가 확인 작업 0회로 통과한다. 확인이 붙는 경우에도 같은 owner/witness에 결합된 검증만 인정한다.
  - 독립 확인이 필요한 분류에서는 단일 합집합 owner/witness에 결합된 검증된 `hostConfirmation`이 있어야 확정한다. 확인 누락·미완료·불일치·검증 실패는 기존 attribution gate의 fail-closed로 거절하며, 합집합을 무단 확정하거나 별도 원본으로 fallback하지 않는다.
- `hostConfirmation`은 모델 입력이 아니며 호스트만 첨부한다. 최종 확인 비교는 호스트 확정 후에만 성립한다.
- 정규화된 root는 병합 근거가 아니다. 기존 logical citation 교정·downgrade·복원은 별도 경로로 유지한다. 복원은 기존 confirmed site/root·severity·blocking·축 superset 불변식으로만 동작하며 동등성 그룹으로 복원하지 않는다.
- 분리 후보는 최종 finding의 유일 exact owner가 될 수 있어야 한다. P2/P3는 필수 반증 ledger에 넣지 않는다(필수 과제 수 불변).

### 결정 2 — 사후 통합(표현이 다른 동일 결함)

- 필수 반증 ledger는 확장하지 않는다. 각 축의 **최종 수락된 살아 있는 제출** 전체(비차단 P2/P3 포함)에서 동등성 전용 `equivalenceOrigins`를 프로세스 메모리에 보관한다. 교체 전·retired·stale·failed·미수락 제출은 넣지 않는다.
- 귀속/필터 후 생존 finding은 parser 정규화 내용(witness 포함, 호스트가 붙인 `hostConfirmation` 제외)으로 origin과 exact 대응한다. 각 생존 finding은 최소 하나의 최종 수락 origin과 유일 대응해야 하고, 한 origin이 두 생존 finding에 대응하면 모호로 제외한다. 한 finding이 여러 origin에 대응하는 것은 결정 1의 잠정 합집합 조건을 정확히 만족할 때만 허용한다. unmapped·조작·stale 내용은 대상이 아니다.
- 원본 게이트와 최종 귀속·확인을 모두 통과한 생존 finding만 그룹 후보다. 그룹은 서로 다른 2개 이상 finding(각자 유일 origin 대응), 최소 2개 이상의 서로 다른 축, **최종 `hostConfirmation`을 포함한 witness 완전 동일**(확인 불필요로 양쪽 부재인 경우 포함), 동일 `severity`·`blocking`, 서로 다른 `title`/`explanation`/`action` 중 하나 이상을 만족해야 한다.
- 호스트는 모든 서로 다른 멤버 원문 문자열을 결정론적 순서로 합성안에 넣는다. 완전 동일한 문자열만 중복 제거하고, 고유 주장을 요약·삭제·치환하지 않는다. parser 허용 구분자만 사용하며 `title` 256·`explanation` 2,000·`action` 512 상한에서 잘림·제어문자·정규화 변형이 생기면 통합 불가다. 합성 finding은 동일 witness/attribution/hostConfirmation 한 번, 동일 `severity`/`blocking`, 축 합집합을 쓴다.
- 동등성 요청은 원본 전건 게이트 통과 후에만 한다. 고정 critic(`inheritContext: "none"`, top-level context 없음)으로 대표–나머지 쌍마다 1과제, 한 배치, 리뷰당 총 2개 추가 과제 상한, 필수 작업 우선, 재시도 0이다. 후보 재호출·연쇄 증명·`confirmed`/preview 재사용은 없다. 4멤버 이상·여러 그룹 예산 초과는 부분 통합 없이 건너뛴다.
- 각 fresh critic은 지정 쌍 두 원본·합성안·증거를 받아 같은 root cause·impact·fix인지, 합성안이 두 주장을 누락·모순 없이 보존하는지 고정 필드로 답한다. 호스트는 snapshot·쌍·digest·필드 형식·placeholder 여부와 인용을 pinned checkout evidence 검증으로 확인한다. 모든 필드 참+인용 유효 `confirmed`만 증명이며 한 그룹은 같은 `F_host` snapshot의 모든 필수 쌍이 확인되어야 한다.
- 원본 게이트 통과 + `F_model` 일치 + 같은 snapshot의 모든 필수 쌍 확인 + 합성 상한 통과일 때만 호스트가 그룹 멤버를 가장 앞선 위치의 합성 finding으로 치환하고 나머지 순서를 보존한다. 내부 원본 후보/멤버 키→출력 finding index 매핑은 남기되 게시하지 않는다. summary·전체/개별 axis verdict·coverage는 합성된 생존 finding에서 기존 호스트 narrative 재생성 규칙으로 다시 계산하고 기존 귀속 제외 limitation·검증 출처를 보존한다.
- 치환 전 `F_host` 원본 findings 전부가 정확히 한 번씩(합성 그룹 또는 불변 finding) 결과에 나타나는지, 누락·추가·중복·멤버 외 변경이 없는지 확인한다. 결과를 `parseNativeReviewAnalysis`로 왕복해 잘림(… 재작성)·64KiB 초과·정규화 불일치·evidence 실패가 없어야 하고, 승인된 witness digest·attribution 결정에 결합된 멤버 witness와 동일함을 기존 공유 validator로 재검증한다. 하나라도 실패하면 치환을 버리고 동결한 `F_host`를 그대로 낸다.
- 한 쌍이라도 거부·불확정·검증 실패·미실행이거나 합성 상한·예산·그룹 크기 초과면 부분 통합 없이 `F_host`를 낸다. 선택 child 실패는 원본 수락을 무효화하지 않는다.
- 정상 귀속 4개 완료 반환점(재생성 rebuilt, hostConfirmation 없음, hostConfirmed, 필터 final)은 단일 terminal finalizer를 지나며, `F_host`/치환 결과는 stdout과 terminal handoff socket에 동일 v2 문자열로 보낸다.

### 결정 3 — 거절 유형·동결·시간

- **실제 multi-finding mixed/sameTitle**: 2건 이상의 충돌 finding이 후보 키 소유권과 겹치면 기존 `conflicted` fail-closed를 유지한다. preview는 판정 변경 없이 unresolved 키별 0기반 초안 위치와 보유자만 표시하며 4KiB·2회·원문 대조 제한을 유지한다.
- **단일 synthetic union**: 서로 다른 원인 후보를 하나의 union finding으로 미리 합쳐 제출하면 exact/logical 소유자가 없어 기존 무소유/dismiss·필수 반증 경로로 거부된다. 이를 mixed라 부르지 않는다. origin 유일 대응과 exact ownership이 없으므로 동등성 자격도 없고 사후 단계로 도달하지 않는다. 두 거부 경로를 서로 대체하거나 완화하지 않는다.
- **`F_model`/`F_host` 이중 동결**:
  - `F_model`은 현재 수락된 coordinator 최종 응답 원문이다(정규화·호스트 변형 없음).
  - `F_host`는 원본 게이트를 통과해 치환/fallback에 쓰는 검증된 호스트 v2 출력(귀속 필터·재생성·`hostConfirmation` 반영)과 원본 분석·origins·그룹·합성안·쌍 assignment digest다.
  - 재제출 모델 원문이 설명·순서만 달라도 `F_model` 불일치로 증명을 무효화하고 `F_host`를 반환한다. 기존 게이트 위반은 기존 실패다. 선택 작업은 원본 수락 상태와 분리되어 선택 child의 진행/실패/미완료가 원본 수락을 소급 무효화하지 않는다. 단, cutoff 이전의 외부 abort/PR 종료/송신 실패와 필수 작업 실패는 기존 실패다.
- **로컬 cutoff**: 기존 전체 실행 deadline을 늘리거나 우회하지 않는다. 호스트는 기존 남은 실행 예산을 process에 전달하고 terminal handoff·socket·stdout·session dispose 여유를 뺀 `optionalCutoffAt`을 계산한다. 남은 시간이 여유+최소 배치 기동 창보다 작으면 배치를 시작하지 않고 `F_host`를 낸다. 시작 시 로컬 타이머를 둔다.
  - cutoff 시 등록 선택 child만 취소하고 늦은 yield/증명을 폐기하며, coordinator 후속 응답을 더 기다리지 않고 확정한 `F_host`를 기존 terminal socket·stdout으로 outer deadline 전에 전달한 뒤 정상 종료한다. 전역 review abort를 호출하지 않는다. cutoff 이전의 외부 abort/PR 종료/송신 실패는 기존 실패다.

### 결정 4 — 고정 빌드별 정책 모드·자격·운영 전환

- 정책 모드는 `v4/off`(기본)와 `v4/equivalence-v1`(명시 선택) 두 개다. 구 `v3`는 과거 릴리스/golden 비교 전용이며 현재 코드에서 선택할 수 없다. 환경변수·저장소별·요청별 숨은 토글은 두지 않는다.
- `gjcReviewPolicyBinding()`은 protocol, `candidateMergePolicy`(원문 코드포인트 완전 일치·완전 witness·severity/blocking·정규화 금지·교차 축 전용·유일 대응·귀속 전 잠정 owner·owner/witness당 1회 확인), preview 정책(키별 0기반 위치), 프롬프트/과제 digest, `equivalencePolicy`(off는 선택 호출 0, v1은 `maxExtraTasks: 2`·`maxBatches: 1`·`retries: 0`·fresh·쌍별 1과제·`F_host` fallback·cutoff 계약)를 포함한다. 후보 병합·preview·프롬프트·과제의 모든 동작 변경이 여기에 묶인다.
- 세 정책 식별자는 서로 다르다: 과거 v3, `v4/off`, `v4/equivalence-v1`. `v4/off`도 동작·prompt·preview·과제가 바뀌었으므로 새 digest를 가지며 기본 배포조차 자체 정식 자격을 통과해야 한다. `v4/equivalence-v1`은 별도 정식 자격·별도 활성화 승인·전환 preflight 없이 켜지 않는다.
- **정식 자격**: 모드별로 평가한 정확한 커밋/트리, 평가 시점 런타임 `gjcReviewPolicyDigest()`/모드, 고정 Luna 모델, 필수 fixture/repeat 조합을 보고서에 기록한다. 기존 `scoreEvaluation` 기준을 변경 없이 통과해야 한다(필수 fixture·최소 반복·policy check, qualification failure code 없음, 대조군 오탐 없음). `off`는 불일치 비병합의 disposition/unexpected blocking 회귀가 없어야 하고, `equivalence-v1`은 `sole_route` 단일 root/무중복, 3축·비차단 P2·다른 원인 음성 대조·premerge 거부를 통과해야 한다. runner Git tree digest와 런타임 binding digest는 서로 다른 값이며 둘 다 별도로 기록한다. 구현 코드 자체는 정책 digest에 들어가지 않으므로 자격·활성화 기록이 평가 트리와 런타임 digest를 결속한다.
- **운영 전환 preflight**: `docs/rollout-runbook.md` 업그레이드 절차의 기존 step 1(백업) 바로 앞에 "Pre-switch activation check"를 단일 필수 진입점으로 둔다. 수동 SSH/WSL resident 교체, controller/worker 수동 전환, `parang update --to` 예약 모두 이 단계를 먼저 통과해야 한다.
  - `scripts/release/activation.ts`는 `QualificationActivationRecord`(`kind`, `schemaVersion: 1`, `mode`, `commit`, `tree`, `runtimeDigest`, `reportSha256`, `activationApprovalId`), 합격 보고서(`kind`, `schemaVersion: 1`, `mode`, `commit`, `tree`, `runtimeDigest`, `model: "review-luna"`, `qualified: true`), 별도 활성화 승인(`kind`, `schemaVersion: 1`, `approvalId`, `decision: "approved"`, `mode`, `commit`, `tree`, `runtimeDigest`, `reportSha256`)을 서로 대조하고 대상 빌드 인자(`mode`, `commit`, `tree`, `runtimeDigest`)와 일치할 때만 0으로 영수증을 출력한다.
  - 기록·보고서·승인 중 하나라도 없거나, 보고서 SHA·승인 ID·모드·커밋·트리·digest 중 하나라도 불일치하면 exit 1로 거절하며 백업·lane drain·파일 교체·update 예약을 시작하지 않는다. **같은 runtime digest를 제시해도 보고서/승인 누락은 거절**된다. 이 스크립트는 입력을 읽어 검증만 하며 무엇도 전환하거나 변경하지 않는다.
  - 공통 릴리스 gate(`scripts/release/promotion.ts`)와 `parang update` 메커니즘은 재설계·자동화하지 않는다. preflight 통과 영수증 없이 전환하지 않는 운영 절차가 집행 지점이다.
- **게시 fence**: 기존 publication/controller fence는 현재 빌드·저장소·job의 `policyDigest` 동등성만 검사하며 자격·활성화를 증명하지 않는다. 미승인 동일 digest 후보는 게시 fence가 아니라 전환 preflight가 차단한다. 게시는 호스트 수락 v2(통합 또는 미통합 `F_host`)만 사용하며 증명·assignment·원본 키를 넣지 않는다.
- **역병합·운영**: `scripts/release/backmerge.ts`는 활성화를 전파하지 않는다. 배포 기본은 자격 통과 `v4/off`이고, `v4/equivalence-v1`은 자격 통과+별도 승인+preflight 후 같은 빌드/정책으로 drain 상태에서만 켠다. controller·worker·resident가 같은 빌드/정책 digest/SDK로 일치해야 하며 구 digest job은 redispatch/drain 없이 처리하지 않는다. 롤백은 자격 통과한 최신 disabled 정책 회전이며 DB migration이 없고, 구 v3 운영 롤백은 하지 않는다. WSL 검증은 직후 정리한다.

### 결정 5 — 불변 계약

- schema v2(단일 finding 목록), `scripts/review-eval/scoring.ts`, fixture 라벨, worker terminal 검증(`validateNativeReviewEvidence`·`validateTerminalAttributions` 호출 계약 `production.ts:4424–4451`과 평가 worker), 게시 v2 identity·프로토콜, `backmerge.ts` 로직은 바꾸지 않는다. `src/review/analysis.ts:22–48`이 schema v2 계약 위치다.
- 기존 승인·귀속·복원·독립 검증·mixed/sameTitle fail-closed·`assertAdjudicated`·평가 중복 계산은 완화하지 않는다. 새 공개 필드·schema v3를 추가하지 않는다.
- 증명·assignment·원본 키는 프로세스 메모리에만 있으며 게시하지 않는다. 결과는 일반 v2다.

## 비용·권한·기한·귀속 보존

- **비용/모델**: 고정 Luna 모델과 기존 critic 도구·pinned checkout 읽기만 사용한다. 동등성 작업은 리뷰당 총 2개 추가 과제·한 배치·재시도 0으로 제한하며 이 상한은 비용 승인이 아니다. 필수 작업 우선이며 예산 부족·미실행·실패 시 `F_host`를 유지한다.
- **권한**: 새 모델·도구·네트워크·후보 re-call 권한을 추가하지 않는다. `GJC_REVIEW_EXECUTION_POLICY`의 도구 목록과 확장/MCP/LSP 비활성 설정을 유지한다.
- **기한**: 기존 전체 review deadline은 늘리지 않는다. 로컬 cutoff와 scoped 취소로 선택 작업이 원본 수락·기존 timeout을 해치지 않게 한다.
- **귀속/증거 보존**: 원문 `title`/`explanation`/`action`, witness, `severity`, `blocking`, 축, 원본 매핑, 귀속 제외 limitation·검증 출처, 독립 원인을 보존한다. 합성은 고유 문구를 보존하며 어떤 주장도 요약·삭제하지 않는다. logical citation 교정·downgrade·복원은 기존 별도 경로를 유지한다.

## 실모델 실패와 자격의 분리

- **런타임 실모델 결과**: fresh critic의 거부·불확정·필드 형식/placeholder/인용 검증 실패·child 실패·cutoff·예산 부족은 그 그룹의 부분 통합 없이 동결 `F_host`를 내는 정상 fallback 경로다. 원본 수락 finding을 약화하지 않으며, 모델의 "확인" 응답만으로 증명하지 않고 모든 필드 참+유효 인용+pinned checkout evidence 검증이 있어야 한다. 연쇄 추론은 금지한다.
- **정식 자격과의 분리**: 단위/통합/real SDK 테스트는 동작 검증이지 정식 자격이 아니다. 정식 자격은 모드별 고정 Luna·필수 fixture/repeat·불변 scoring으로 별도 비공개 실행한 보고서만 말한다. 테스트 통과나 단일 실모델 성공은 자격 통과를 뜻하지 않는다. 반대로 런타임 `F_host` fallback은 자격 결과가 아니다.
- **결과 미주장**: 이 ADR은 정식 자격 실행 결과, 증명 산출물, 운영 전환·활성화 결정을 기록하거나 주장하지 않는다.

## 기각한 대안

| 대안 | 기각 이유 |
|---|---|
| 모델 자체 사전 통합 | 미입증 병합, 독립성 상실, 게이트 약화 |
| `confirmed`/preview 재사용 | preview는 진단이고 `confirmed`는 동등성 증명이 아님 |
| schema v3/평가기·게시 렌더러 확장 | 공개 계약·소비자·평가 영향 확대, 불필요 |
| 역병합으로 활성화 전파 | 자격·승인 경계 침범 |
| disabled 동작/digest 무회전 유지 | 병합 규칙·preview·과제 변경을 정책 식별자가 놓침 |
| 공통 릴리스 gate 재설계 | 범위 확대, 기존 promotion/update 계약 불변 원칙 위반 |

## 결과와 위험

- 같은 결함은 한 번 보고되지만 고유 주장·근거·독립 원인은 보존된다. 입증 불가·불일치·비차단 누락은 합치지 않는다.
- 남은 위험: fresh critic 거부 시 분리 유지(`F_host`), 정책 digest가 구현 코드 자체를 포함하지 않으므로 자격·활성화 기록의 트리/digest 결속이 필수다. 전환 preflight를 우회하는 운영은 이 ADR이 막지 못하므로 runbook 절차가 집행 지점이다.

## 구현·검증 상태(이 ADR이 주장하지 않는 것)

- 작성 시점 저장소에 `src/runtime/gjc-review-policy.ts`의 두 모드·정책 binding, `scripts/release/activation.ts`의 preflight 검증기, `docs/rollout-runbook.md`의 Pre-switch activation check 항목, 그리고 동등성 구현·테스트 파일이 존재함을 확인했다.
- 이 ADR 작성 과정에서는 테스트·게이트·포매터·정식 자격·운영 전환을 실행하지 않았다. 따라서 구현 동작의 정확성, 전체 테스트 통과, 모드별 정식 자격 통과, 활성화 승인·전환 완료, 증명 출력은 **검증되지 않았으며 주장하지 않는다**. 해당 주장은 지정된 테스트·자격 보고서·운영 기록으로만 성립한다.
