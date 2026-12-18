# Workboard

개인 프로젝트의 카드, 진행 상황, 결정을 사람과 에이전트가 함께 보는 로컬 보드다. 대화 하나가 카드를 맡아 끝까지 수행하면서 리포트와 질문을 남기고, 사용자는 답하고 완료한다. CLI, MCP, Paseo 화면이 한 SQLite DB를 사용한다.

보드는 세션을 만들거나 지휘하지 않는다. 보드가 멈춰도 세션의 작업은 계속된다.

## 설치와 열기

macOS와 Python 3.9 이상이 필요하다. 이 저장소의 루트에서 실행한다.

| 명령 | 설치 범위 |
|---|---|
| `./install.sh` | CLI와 stdio MCP 설치 또는 갱신 |
| `./install.sh --paseo` | 위 항목과 Paseo 사이드바·답변 전달 설치 또는 갱신 |
| `./install.sh --verify-only` | 설치된 CLI 확인 |
| `./install.sh --paseo --verify-only` | 설치된 CLI와 플러그인 등록 경로·실행 상태 확인 |

Paseo 연동에는 실행 중인 로컬 데몬 0.18.2 이상, 신뢰 플러그인 활성화, Node.js 22 이상과 npm이 필요하다. 설치기는 `~/.local/share/workboard`에 복사하고 `~/.local/bin/workboard`를 연결한다. Paseo에서는 사이드바의 **작업 보드**와 **내 결정**을 연다.

Paseo를 쓰고 있으면 `--paseo`로 설치한다. CLI만 바꾸면 화면이 이전 명령을 호출해 맞지 않는다. 열려 있던 세션의 보드 도구는 그 세션이 끝날 때까지 이전 판본으로 동작하므로 새 세션을 쓴다.

이전 판본에서 올릴 때 기존 방식으로 진행 중인 카드가 있으면 설치하지 않고 목록을 알린다. 완료하거나 삭제한 뒤 다시 실행한다.

## 카드의 흐름

| 상태 | 뜻 | 바뀌는 때 |
|---|---|---|
| **할 일** | 맡은 세션이 없음 | 카드를 만들 때 |
| **진행 중** | 메인 세션이 작업 중 | 세션이 카드를 맡거나 모든 질문에 답했을 때 |
| **내 확인 필요** | 사용자의 답을 기다림 | 세션이 질문을 올렸을 때 |
| **완료** | 사용자가 결과를 확인함 | 사용자가 완료했을 때 |

보류는 상태와 별도로 카드에 표시한다.

| 할 일 | 명령 | 쓰는 주체 |
|---|---|---|
| 카드를 맡는다 | `workboard task attach CARD 세션주소` | 메인 세션 또는 비서 |
| 단계가 끝나거나 막혔을 때 보고한다 | `workboard task report CARD 세션주소 PLAYBOOK 단계 한일 다음행동 --evidence 근거 --remaining 남은문제` | 메인 세션 |
| 결정을 요청한다 | `workboard decision register 고유키 CARD 질문 영향 추천과이유 세션주소 선택1 선택2` | 메인 세션 |
| 채팅에서 답을 받은 질문을 보내지 않고 닫는다 | `workboard decision close DECISION 사유 --answer 답변` | 사용자, 비서 또는 메인 세션 |
| 멈춘 세션을 바꾼다 | `workboard task handoff CARD 이전주소 새주소` | 비서 또는 사용자 |
| 보류·재개·완료한다 | 카드 상세의 버튼 또는 `task hold`, `task resume`, `task finish` | 사용자 |

- 세션 주소는 `paseo://h/호스트ID/agent/에이전트ID` 형식이다. 한 카드에는 활성 세션이 하나만 있고, 그 세션만 보고하고 질문할 수 있다.
- 교체하기 전에 이전 세션이 멈췄는지 확인한다. 답하지 않은 질문과 전달되지 않은 답변은 새 세션으로 옮겨진다. 전송 중에 교체하면 두 세션이 같은 답변을 받을 수 있다.
- 세션 없이 사용자가 직접 끝낸 카드도 완료할 수 있다. 하위 카드가 있으면 모두 완료한 뒤 상위 카드를 완료한다.
- 선행 카드가 완료돼야 세션이 카드를 맡을 수 있다. 선행 조건은 할 일 상태에서만 바꾼다.
- `task hold`, `task resume`, `task finish`는 MCP 도구로 제공하지 않는다. 보류는 세션에 자동으로 전달되지 않으며, 세션은 다음 보고의 응답이나 전달된 답변에서 보류를 확인한다.

## 멈춘 작업 확인

Paseo 화면은 아래 경우를 카드에 표시한다. 세션을 다시 실행하지는 않는다.

- 메인 세션이 보관됐거나 오류로 멈춤
- 질문이나 보고 없이 쉬고 있음
- 30분 동안 기록이 없음
- 사용자의 답변을 세션에 전달하지 못함

## 내 결정

여러 프로젝트의 질문과 답변을 모아 본다. 선택지를 고르거나 직접 입력해 답하면 질문한 세션에 한 번 전달된다. 실패하면 이유가 표시되고 답변은 남는다. **다시 전달**하거나 세션을 교체한다.

채팅에서 이미 답했거나 작업을 폐기해 답할 필요가 없는 질문은 **답하지 않고 닫기**로 정리한다. 닫을 때는 세션에 아무것도 보내지 않고 사유와 시각만 남는다. 채팅에서 한 답을 함께 기록할 수 있고, 전달에 실패한 답변도 보내지 않고 닫을 수 있다. 이미 전달된 답변은 닫지 않는다. 전송이 이미 시작된 답변은 닫아도 세션에 도착할 수 있다.

```sh
workboard decision close DECISION "채팅에서 답함" --answer "채팅에서 한 답"
```

카드를 완료하거나 삭제하면 그 카드의 열린 질문은 같은 방식으로 닫히고(사유 `카드 완료`, `카드 삭제`), 아직 전달되지 않은 답변도 보내지 않는다.

질문에는 `--detail`로 맥락을 덧붙일 수 있다. 같은 질문의 등록을 재시도할 때는 같은 고유 키와 입력을 쓴다.

## 프로젝트와 카드 관리

```sh
workboard project create "웹 개편" --cwd /absolute/path --work-paths /repos/server /repos/site
workboard task create PROJECT "소개문" --instruction "소개 한 문단 작성" --acceptance "대상 독자와 목적을 밝힌다"
workboard task create PROJECT "하위 작업" --parent-id CARD
workboard task depend CARD PREDECESSOR
workboard task show CARD
```

- 편집할 때 `--expected-revision`을 보내면 다른 변경과의 충돌을 확인한다.
- 프로젝트 보관은 기본 목록에서 숨긴다. 프로젝트와 카드 삭제는 되돌릴 수 없다. 연결한 파일과 Paseo 대화는 남는다.
- 작업 등급은 구조를 정하면 A, 업무·기술 설계가 필요하면 B, 범위가 정해진 수정이면 C, 단순 조사·정리면 D다.
- **추천 모델 설정**에서 등급별 모델 후보를 정한다. 세션을 시작하는 쪽이 참고하는 값이며 강제하지 않는다. `workboard board modelPolicy`로 조회한다.

성공 결과는 JSON 하나다. 오류는 `{"error":{"code":"…","message":"…"}}`와 종료 상태 1을 반환한다. 전체 명령은 `workboard --help`에서 확인한다.

MCP 클라이언트에는 설치한 명령의 실제 절대 경로와 인자 `["mcp"]`를 등록한다.

```json
{"mcpServers":{"workboard":{"command":"/Users/yourname/.local/bin/workboard","args":["mcp"]}}}
```

## 저장과 이전 기록

기본 DB는 `~/.local/state/workboard/board.db`다. `XDG_STATE_HOME` 또는 `WORKBOARD_DB`로 바꿀 수 있다. 답변 전달 기록은 `<DB>.worker.log`에서 확인한다.

이전 판본의 PO·작업자 실행 결과와 결정은 카드의 **이전 방식의 기록**에서 읽을 수 있다. 이전 판본이 만든 대화를 다시 열면 보드를 조회할 수만 있다.

DB 판본은 올리지 않았으므로 커밋 `57333af`를 다시 설치하면 같은 DB를 열 수 있다. 이때 끝내지 못하고 남아 있던 이전 방식의 전달은 다시 시도된다. 이 기능 이전 판본은 닫은 질문을 알지 못해, 답하지 않고 닫은 질문이 다시 대기로 보이고, 거기서 답하면 세션에 전달된다.

## 개발 검증

```sh
python3 -m unittest discover -s tests -v
node --test tests/*.test.mjs
npm ci --prefix paseo --legacy-peer-deps --ignore-scripts
npm run --prefix paseo typecheck
```
