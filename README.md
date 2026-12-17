# Workboard

프로젝트를 만들고 카드에 목적·지시·명세·결정·인수조건을 기록한다. 파일과 자료는 경로나 링크로 연결한다. 독립 웹, CLI, MCP, Paseo 사이드바는 한 SQLite DB를 사용한다. 새 작업부터 이 보드를 쓰며 기존 목표는 기존 도구에서 마무리한다.

## 설치와 열기

Python 3.9 이상이 필요하다. 이 저장소의 루트에서 실행한다.

| 명령 | 설치 범위 |
|---|---|
| `./install.sh` | Python 표준 라이브러리로 동작하는 CLI, 웹, stdio MCP 설치 또는 갱신 |
| `./install.sh --paseo` | 기본 보드와 Paseo 실행기·사이드바 설치 또는 갱신 |
| `./install.sh --verify-only` | 설치된 CLI 확인 |
| `./install.sh --paseo --verify-only` | 설치된 CLI와 로컬 데몬의 플러그인 등록 경로·실행 상태 확인 |

Paseo 연동에는 실행 중인 로컬 데몬 0.18.2 이상, 신뢰 플러그인 활성화, 사용 가능한 프로바이더, Node.js 22 이상과 npm이 필요하다. 설치기는 사용자 홈의 `~/.local/share/workboard`에 복사하고 `~/.local/bin/workboard` 명령을 연결한다. 명령 검색 경로에 `~/.local/bin`을 포함하거나 이 절대 경로를 쓴다.

```sh
workboard serve
```

브라우저에서 [로컬 작업 보드](http://127.0.0.1:8765)를 연다. 포트 변경은 `serve --port 8766`을 사용한다. 이 서버는 루프백에서만 요청을 받는다. Paseo에서는 사이드바 **작업 보드**를 연다.

## 카드의 생명주기

1. 제목으로 프로젝트와 카드를 만든다. 프로젝트에 기존 디렉터리의 절대 경로를 연결하면 에이전트가 그곳에서 작업한다. 비워 두면 첫 에이전트 실행 때 DB 옆의 프로젝트별 전용 폴더가 생긴다.
2. **기획 맡기기**를 누르면 카드에 연결한 기획 대화를 열고, 다시 누르면 같은 대화를 연다. 그 대화에서 질문에 답하고 합의한 결정을 카드에 저장한다. 직접 본문을 편집해도 된다. **실행 대기로**는 준비 상태만 바꾼다.
3. 실행할 카드에는 지시와 인수조건을 적는다. 하위 카드가 없으면 직접 수행하거나 개별 위임한다. 분할했다면 같은 단계의 선행 카드를 지정한다. 사람 담당 예약은 선행 검증을 기다리는 하위 카드에도 사용할 수 있다.
4. 상위 카드에서 **나머지 일괄 위임**을 누르면 그 시점의 명세와 하위 지시·인수조건을 고정한다. Paseo에서는 상위 카드 제목의 워크스페이스에 일괄 검증 대화와 하위 실행 탭이 모인다. 반려 후 새 실행도 같은 공간에서 열리고, 전체 완료 후 이 공간을 한 번에 아카이브할 수 있다. 사람 담당과 개별 배정은 유지한다. 독립 하위 카드를 병렬 배정하고, 선행 카드의 검증이 끝나면 다음 카드를 배정한다. 실행 중 본문 편집 내용은 미래의 명시적인 새 실행에 사용한다.
5. 직접 수행한 사람은 결과·근거·링크를 제출한다. 개별 위임은 사용자가, 일괄 위임한 하위 카드는 해당 오케스트레이터 대화가 검증한다. 반려 사유와 지난 실행 이력은 남는다. 일괄 위임의 반려는 사유를 포함한 새 하위 실행으로 이어진다. 개별 위임·직접 수행은 검토 후 다시 시작한다.
6. 하위 작업 인수는 같은 묶음의 후속 작업과 결과 취합을 연다. 단독·상위 카드의 **전체 검수 수락**은 카드를 **사용자 판단 대기**로 옮긴다. 외부 후속 카드와 완료 정리는 전체 완료 후 열린다.
7. 비개발 결과는 사용자가 지시·산출물·검증을 읽고 **결과 확인·완료**를 선택하면 완료된다. **수정 요청**은 보완과 재검수를 열고, **보류**는 사용자가 **판단 재개**를 선택할 때까지 유지된다.
8. 개발 결과는 담당 PO가 저장소·출발 브랜치·검수 커밋·대상 브랜치를 **내 결정**에 제시한다. 사용자가 직접 병합 또는 PR 생성을 선택하면 PO는 해당 방식을 수행하고 **대상 반영 확인**으로 증거를 남긴다. PR 생성 후에는 실제 병합을 기다린다. 대상이 여러 개면 모두 확인해야 완료된다.

## 메인 세션이 맡는 카드

PO와 작업자를 배정하지 않고, 대화 하나가 카드를 끝까지 맡는 방식이다. 보드는 세션을 만들거나 지휘하지 않는다. 상태와 리포트를 보관하고 사용자의 답변만 세션에 전달한다.

| 할 일 | 명령 | 쓰는 주체 |
|---|---|---|
| 카드를 맡는다 | `workboard task attach CARD 세션주소` | 메인 세션 또는 비서 |
| 단계가 끝나거나 막혔을 때 보고한다 | `workboard task report CARD 세션주소 PLAYBOOK 단계 한일 다음행동 --evidence 근거 --remaining 남은문제` | 메인 세션 |
| 결정을 요청한다 | `workboard decision register …`의 회신 주소에 자기 세션 주소 지정 | 메인 세션 |
| 멈춘 세션을 바꾼다 | `workboard task handoff CARD 이전주소 새주소` | 비서 또는 사용자 |
| 보류·재개·완료한다 | 카드 상세의 버튼 또는 `task hold`, `task resume`, `task finish` | 사용자 |

- 세션 주소는 `paseo://h/호스트ID/agent/에이전트ID` 형식이다. 한 카드에는 활성 세션이 하나만 있고, 그 세션만 보고하고 질문할 수 있다.
- 질문을 올리면 카드가 **사용자 판단 대기**로 바뀌고, 모두 답하면 **진행 중**으로 돌아간다.
- 교체하기 전에 이전 세션이 멈췄는지 확인한다. 답하지 않은 질문과 전달되지 않은 답변은 새 세션으로 옮겨진다.
- 답변은 한 번만 보낸다. 실패하면 카드와 **내 결정**에 이유가 표시되고 답변은 남는다. **다시 전달**하거나 세션을 교체한다.
- Paseo 화면은 세션이 끝났거나 오류로 멈춘 경우, 질문이나 보고 없이 쉬고 있는 경우, 30분 동안 기록이 없는 경우를 카드에 표시한다. 세션을 다시 실행하지는 않는다.
- 보류는 세션에 자동으로 전달되지 않는다. 세션은 다음 보고의 응답에서 보류 상태를 확인한다.
- `task hold`, `task resume`, `task finish`는 MCP 도구로 제공하지 않는다.
- 기존 실행이 있는 카드는 기존 방식으로 마무리한다. 상위 카드와 그 하위 카드 전체는 한 가지 방식만 쓴다. 하위 카드만 메인 세션이 맡았다면 상위 카드는 세션 연결 없이 완료할 수 있다. 하위 카드를 모두 완료한 뒤 상위 카드를 완료한다. 독립 웹 보드에는 아직 리포트가 표시되지 않는다.

## 작업 등급

PO는 합의한 카드의 주된 결과를 읽고 한 등급을 판정한다. 구조나 책임 경계를 결정하면 A, 구조가 정해져 있고 업무·기술 설계가 필요하면 B, 수정 범위나 완료 조건이 정해진 간단한 구현·수정이면 C, 단순 리서치·자료 정리·요약이면 D다.

기획 대화에서는 `task_show`로 현재 판본을 확인하고 `task_edit`에 `id`, `expected_revision`, `grade`를 전달한다. 다시 `task_show`로 저장값을 확인하고 판정 근거를 사용자에게 설명한다. CLI에서는 `workboard task edit CARD --expected-revision REV --grade C`와 `workboard task show CARD`를 사용한다. `--grade ""`는 미지정으로 되돌린다.

Paseo에서는 카드 상세에서 **작업 등급 선택** 후 **본문 저장**을 누른다. 카드 목록과 상세에 저장된 등급이 표시되며, 이전 카드는 기본으로 미지정이다.

## 완료 카드와 삭제

웹과 Paseo의 **완료** 열은 기본으로 접혀 있다. **완료 카드 N개 펼치기**를 누르면 카드를 다시 열어볼 수 있다. 상위 카드 상세에서도 완료된 하위 카드를 따로 접고 펼칠 수 있다.

**프로젝트 편집 → 프로젝트 보관**을 누르면 기본 목록에서 숨겨지며 카드와 실행 기록은 보존된다. 보관 중에는 새 실행을 시작할 수 없고, 대기 중인 위임과 검토 요청의 전달도 멈춘다. 이미 전달한 작업의 응답은 계속 기록한다. **보관된 프로젝트 → 프로젝트 편집 → 프로젝트 복원**을 누르면 대기 중인 요청을 자동으로 이어간다. CLI에서는 `workboard project archive PROJECT`, `workboard project list --status archived`, `workboard project restore PROJECT`를 사용한다.

**카드 상세 → 카드 삭제**는 하위 카드와 해당 실행 기록까지, **프로젝트 편집 → 프로젝트 삭제**는 소속 카드와 실행 기록 전체를 삭제한다. 확인 후에는 보드에서 되돌릴 수 없다. 연결한 파일·폴더와 Paseo 대화는 그대로 남으며, 이미 전달된 외부 작업은 해당 대화에서 관리한다.

완료 카드에서 **세션·워크트리 정리**를 열면 실행 결과의 파일 경로로 확인한 Git 워크트리와 같은 경로를 참조한 다른 카드를 볼 수 있다. **세션만 보관**하거나 경로를 선택해 해당 카드의 Paseo 세션 보관과 워크트리 정리를 함께 실행한다. 변경 파일이나 무시된 파일이 있는 워크트리는 정리할 수 없다. Git 브랜치와 카드의 실행 기록은 보존된다.

실행 중인 묶음에서 하위 카드를 삭제하면 이전 상위 실행은 당시 명세와 함께 이력에 남는다. 다른 하위 카드의 담당자와 검증자는 유지된다. 남은 결과가 모두 검증됐으면 상위 카드에서 다시 취합하며, 미배정 작업은 **나머지 일괄 위임**으로 다시 맡길 수 있다. 삭제된 선행 카드와의 연결은 함께 정리된다.

CLI에서는 `workboard task delete CARD`와 `workboard project delete PROJECT`, MCP에서는 `task_delete`와 `project_delete`를 사용한다. 이 명령은 전달한 ID를 즉시 삭제한다.

## CLI와 MCP

성공 결과는 객체 또는 배열 하나다. 업무 오류는 `{"error":{"code":"…","message":"…"}}`와 종료 상태 1을 반환한다. ID는 제목·위치에 독립적인 UUID다. 아래의 `PROJECT`, `CARD`, `RUN`에는 앞 명령의 JSON에서 받은 ID를 넣는다.

```sh
workboard project create "독서 기록"
workboard project create "웹 개편" --cwd /absolute/path/to/project --work-paths /repos/server /repos/site
workboard task create PROJECT "소개문" --instruction "소개 한 문단 작성" --acceptance "대상 독자와 목적을 밝힌다"
workboard task ready CARD
workboard run start CARD manual
workboard run submit RUN "소개문을 작성했다" "대상과 목적이 들어간 두 문장을 확인했다" --result-links /path/to/intro.md
workboard run review RUN accept "소개문과 조건을 대조했다"
workboard run requestCompletion RUN result
workboard decision answer DECISION --choice "결과 확인·완료"
workboard task show CARD
```

기획 시 `task edit CARD --completion-kind development|result`로 전체 완료 기준을 정한다. 개발 검수에서는 아래 명령으로 검수 수락과 결정 등록을 함께 할 수 있다. `--targets`는 대상별 JSON 객체를 받는다. 저장소에는 로컬 브랜치가 최종 대상이면 Git 저장소의 절대 경로, 공유 브랜치이면 대상 Git 저장소의 URL을 쓴다. GitHub HTTPS 주소의 브랜치·PR 검증에는 해당 저장소를 읽을 수 있는 GitHub CLI가 필요하다. 다른 Git 원격의 직접 병합은 임시 저장소에서 대상 브랜치를 가져와 확인한다.

```sh
workboard run review RUN accept "인수조건별 결과와 미검증 범위" --kind development \
  --targets '{"repository":"https://github.com/OWNER/REPO","source_branch":"feature/ID","commit":"FULL_SHA","branch":"main"}'
workboard run verifyCompletion DECISION --pr-urls https://github.com/OWNER/REPO/pull/NUMBER
```

직접 병합은 `--pr-urls` 없이 확인한다. PR 재조회 시 저장된 URL을 재사용한다. 결과의 `completed_at`과 `proof`에서 완료 시각과 대상 커밋을 확인하고, 대기 사유는 `error`에서 본다. 기존 결정 재사용은 같은 목적·검수 결과·대상을 명시한 요청에 적용된다. 같은 범위의 기존 질문이 여러 건이면 `--prior-decision`으로 지정한다. 일반 PO 대화는 `--po-chat-url`로 답변을 받을 주소를 지정한다.

`task create PROJECT 제목 --parent-id CARD`로 분할하고 `task depend CHILD PREDECESSOR`로 선행을 지정한다. 모든 선행을 지울 때는 `task depend CHILD`를 쓴다. `run start CARD plan|delegate|batch`로 명시적으로 실행한다. 연동 클라이언트는 `--request-id`에 같은 요청의 고유 키를 재사용하고, 편집·실행에서 `--expected-revision`을 보내 충돌을 확인할 수 있다. `run show RUN`에 당시 명세와 실제 대화 주소·결과·전달 오류가 표시된다. 전체 명령은 `workboard --help`와 각 하위 명령의 도움말에서 확인한다.

MCP 클라이언트에 stdio 서버를 등록할 때 실행 파일은 설치한 명령의 **실제 절대 경로**, 인자는 `["mcp"]`로 지정한다. 클라이언트 설정 형식에 맞춰 아래 예시의 경로를 바꾼다.

```json
{"mcpServers":{"workboard":{"command":"/Users/yourname/.local/bin/workboard","args":["mcp"]}}}
```

도구 이름은 `project_create`, `task_edit`, `run_review` 등이다. `tools/list`에서 도구와 인자 스키마를 조회한다. 기획용 MCP는 해당 카드와 하위 카드에 묶인다. 실행기와 웹 요청은 카드 본문을 셸 명령으로 실행하지 않는다.

## Paseo에서 내 결정 모아보기

담당 PO는 사용자 승인 범위를 넘는 결정이 필요할 때만 기존 PO 대화의 주소와 원래 카드 ID를 사용해 질문을 등록한다. PO가 맡은 판단은 기존 대화에서 처리한다. Paseo 대화 주소는 `paseo://h/호스트ID/agent/에이전트ID` 형식이다. 해당 대화의 링크를 복사하거나 `paseo daemon status --json`과 `paseo ls --json`에서 ID를 확인한다. 일반 PO 대화에서는 호스트의 로컬 CLI를, 카드에 연결된 Workboard PO 대화에서는 범위가 제한된 `decision_register` MCP 도구를 사용할 수 있다.

```sh
workboard decision register "문서-공개범위-1" "$CARD_ID" \
  "어디까지 공개할까요?" "문서 배포와 검토 일정" \
  "팀 내부 공개가 검토 일정에 맞습니다." "$PO_CHAT_URL" \
  "팀 내부 공개" "전사 공개" \
  --detail '다음 주 배포 전에 접근 범위를 정합니다.
현행은 작성자만 접근할 수 있습니다. 이번 결정은 배포 문서 한 건에 적용합니다.
팀 내부 공개를 선택하면 팀원이 바로 읽을 수 있습니다.
전사 공개를 선택하면 전사 검토 후 구성원 전체에 공개합니다.'
```

같은 질문의 등록을 재시도할 때는 첫 번째 인자인 등록 키와 입력을 그대로 사용한다. 선택 입력 `--detail`(MCP의 `detail`)은 질문 등록 당시의 맥락으로 저장한다. 기획 질문에는 승인·수정·보류 후 실제로 이어질 일도 선택지 순서로 적는다. 관련 Workboard 실행이 있으면 `--run-id`로 함께 기록한다.

Paseo 사이드바의 **내 결정**에는 여러 프로젝트의 질문과 저장된 답변이 표시된다. **상세 보기**에서 등록 당시 설명을 읽고, **질문을 올린 PO 대화 열기**로 해당 세션에 이동한다. 제안 하나를 고르거나 직접 입력한 후 **답변 제출**을 누른다. 저장된 답변은 기존 PO 대화에 전달된다. 전달에 실패하면 같은 화면의 **다시 전달**로 같은 답변을 재전송한다. 대화를 보낸 후 받은 접수 확인과 PO가 실제로 이어서 수행한 결과는 각각 보드 상태와 해당 대화에서 확인한다.

## 저장·복구와 실행기

기본 DB는 `~/.local/state/workboard/board.db`다. `XDG_STATE_HOME` 또는 `WORKBOARD_DB`로 위치를 선택할 수 있다. 격리된 테스트는 새 임시 디렉터리에 `WORKBOARD_DB`를 설정한 뒤 모든 진입점에 같은 환경을 전달한다. 기획 대화와 수행 대화에도 같은 DB와 실행 ID를 전달한다. 기획용 MCP의 읽기·저장은 프로바이더 설정에 따라 대화에서 도구 승인을 요청할 수 있다. 수행·검증 결과는 최종 JSON에서 워커가 회수한다. 웹과 Paseo에서 프로젝트 설정의 버튼을 누르면 보드가 실행되는 Mac에 Finder 폴더 선택 창이 열린다. 프로젝트 폴더는 하나, 작업 폴더는 여러 개를 한 번에 선택할 수 있다. 프로젝트 폴더에서 대화를 시작하고, 배정 당시 작업 폴더 목록 전체를 기획·실행·검증에 전달한다. 작업 폴더는 카드의 결과에 따라 여러 곳을 함께 사용할 수 있다. 경로 등록 자체가 프로바이더의 파일 권한을 변경하지는 않는다. 프로젝트 폴더를 생략한 경우 전용 폴더는 `<DB>.workspaces/<프로젝트 ID>/`다.

실행 요청과 전달할 작업은 한 트랜잭션에 기록된다. DB별 백그라운드 워커가 생성 영수증·메시지 ID로 전달을 재시도한다. 담당자의 실제 에이전트 ID와 실행 메타데이터를 대조하고, 결과의 실행 ID와 인수조건 검토를 확인한다. 웹 창이나 서버를 닫아도 워커와 Paseo 대화가 이어진다. 재부팅·강제 종료 뒤에는 보드 조회 때 대기열이 복구된다. 명시적으로 재개하려면 `workboard worker`, `workboard serve` 또는 `workboard run resume RUN`으로 같은 전달을 이어간다. 권한 요청은 담당 대화에서 확인한다. 전달 오류는 카드 실행 기록과 `run show`에서 본다. 워커 자체 오류 로그는 `<DB>.worker.log`다.

작업 보드의 **전역 모델 설정**에서 현재 호스트가 제공하는 모델과 effort를 골라 후보와 기본값을 지정한다. 같은 DB의 모든 프로젝트는 이 판본을 공유한다. 저장은 보드 DB의 폴더, 배정은 해당 실행 경로에서 지원 목록을 확인한다. 이전 실험 DB에서 프로젝트별 값이 서로 다른 칸은 기존 후보를 표시하며, 전역 후보를 직접 저장해야 그 칸을 배정할 수 있다. effort 목록이 없는 모델의 기본값만으로는 고정 계약을 확인할 수 없다. 새 호스트 모델은 사용자가 후보에 추가할 때 배정할 수 있다.

| 등급 | PO | 작업자 |
|---|---|---|
| A | Astra/xhigh | Astra/high |
| B | Astra/high | Sol/medium |
| C | Sol/high | Sol/medium |
| D | Sol/medium | Luna/max |

비서는 `board modelPolicy`를 조회하고 `run assignPlan`으로 작업에 맞는 PO와 이유를 지정한다. 미지정 카드의 첫 판정 기본값은 Astra/high다. 기획 대화에서 등급과 근거를 저장하고 `run continuePlan`으로 본기획을 이어간다. 담당 PO는 복수 후보가 있는 칸에 `task chooseModel`로 카드·설정 판본과 선택을 저장한다. 배치에서는 부모와 자식 중 높은 등급을 자식 검수에 적용한다. 개별 위임을 사람이 검수할 때는 `run start CARD delegate --reviewer human`을 사용한다.

실행 이력의 세션 설정과 실제 턴에는 각각 확인 시점과 대화 식별자가 있다. 로컬 Codex는 해당 배정 메시지가 들어간 공급자 턴에서 모델·effort를 확인한다. 호스트가 조합을 거절하면 담당 배정자가 설정을 확인하고 `run replaceModel`로 새 시도를 기록한다. 기존 PO의 대기열 확인에는 로컬 Paseo 0.19의 대기열과 Node.js의 읽기 전용 SQLite가 필요하다. 대기열을 읽거나 변경값을 확인할 수 없으면 전송이 대기한다.

실행기는 명시적 배정 시 고정한다. 다른 실행기는 `WORKBOARD_EXECUTOR`에 로컬 실행 파일의 절대 경로를 준다. 워커는 표준 입력 JSON으로 `op`(create, notify, observe, lookup), `run_id`, `subject_id`, `message_id`, `agent_id`, `mode`, `cwd`, `prompt` 등을 전달한다. 같은 ID의 생성과 전송은 재시도 가능해야 한다. 응답 JSON은 실제 확인한 `run_id`, `agent_id`, 생성·재연결 조회 시 `chat_url`을 포함한다. 관찰 시 `status`와 완료된 `output`을 반환한다. 담당자 출력은 `{run_id,result,evidence,links}`, 검증자 출력은 `{run_id,decision,note}`다. 사용자 소유의 한 머신에서 신뢰하는 실행기를 사용한다.

## 개발 검증

```sh
python3 -m unittest discover -s tests -v
node --test tests/*.test.mjs
npm ci --prefix paseo --legacy-peer-deps --ignore-scripts
npm run --prefix paseo typecheck
```

설치본의 삭제 확인·취소와 완료 카드 접기는 Playwright와 Chromium을 사용할 수 있는 환경에서 `node tests/cleanup.browser.mjs`로 검증한다. 모듈 경로는 `WORKBOARD_PLAYWRIGHT`, 브라우저 채널은 `WORKBOARD_BROWSER_CHANNEL`로 지정할 수 있다. 검증 스크립트는 임시 DB와 웹 서버를 만들어 데스크톱·모바일 화면을 확인한다.

실제 등록 RPC 검사는 별도 포트와 홈의 임시 로컬 Paseo 데몬에서 수행한다. 임시 데몬과 호출 셸에 같은 `WORKBOARD_DB`를 지정하고 설치된 플러그인을 등록한다. 해당 DB에서 CLI로 빈 프로젝트를 만든 뒤 아래 명령에 그 ID를 전달한다. 스크립트는 RPC로 같은 ID를 읽은 뒤에만 테스트 카드를 생성한다.

```sh
npm ci --prefix runner --ignore-scripts
node tests/live_rpc.mjs "$TEST_DAEMON_HOME" "$TEST_PROJECT_ID"
```
