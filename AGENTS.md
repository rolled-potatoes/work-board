# Workboard 프로젝트 작업 지침

## 책임

- 보드는 카드, 상태, 리포트, 결정을 보관하고 사용자의 답변을 세션에 전달한다. 세션을 시작하거나 다시 실행하지 않고, 작업을 배정하거나 검수하지 않는다.
- 데이터의 원본은 SQLite DB다. 규칙은 `board/api.py`의 공통 명령과 해당 모듈에 둔다. CLI, MCP, Paseo에서 같은 명령을 호출하면 같은 규칙이 적용되어야 한다.
- Paseo 플러그인은 화면과 세션 열기, 세션 상태 조회를 맡는다. 보드 데이터는 플러그인 서버(`paseo/index.server.ts`)가 설치된 `~/.local/bin/workboard rpc`로 읽는다.
- 답변 전달은 워커(`board/worker.py`)가 `runner/paseo.mjs`로 한 번 보낸다. 실패하면 이유를 남기고 사용자의 재전달이나 세션 교체를 기다린다.
- 실행 관련 표는 이전 기록을 읽는 용도다(`board/history.py`). 새로 쓰지 않는다. 이전 판본이 같은 DB를 열 수 있도록 표를 바꾸지 않고 DB 판본을 유지한다.

## 변경 확인

- 보드 동작은 공통 명령으로 검증한다. Paseo에서 쓰는 명령이 바뀌면 RPC 정의(`paseo/shared/board.ts`)와 화면 호출부도 함께 확인한다.
- 로컬 Paseo 반영을 요청받으면 `./install.sh --paseo`로 갱신하고 `./install.sh --paseo --verify-only`로 확인한다. 변경한 기능은 설치본에서 검증한다.
