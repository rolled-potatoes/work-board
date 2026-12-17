# Workboard 프로젝트 작업 지침

## Workboard와 Paseo의 책임

- 프로젝트·카드·실행 기록의 원본은 Workboard의 SQLite DB다. 데이터 변경과 실행 가능 여부는 Workboard에서 판단한다. 실행 대기열, 작업 전달, 결과 수집은 Workboard 워커가 관리한다.
- 보드 기능을 추가하거나 변경할 때는 `board/api.py`의 공통 명령과 해당 구현을 먼저 확인한다. CLI, 웹 보드, MCP, Paseo에서 같은 명령을 호출하면 같은 규칙이 적용되어야 한다.
- Paseo 플러그인은 보드 화면과 앱 내 대화 열기를 담당한다. 화면에서 보드 데이터가 필요하면 플러그인 서버(`paseo/index.server.ts`)가 호스트에 설치된 `~/.local/bin/workboard rpc`를 호출한다. 예를 들어 프로젝트 보관 버튼은 `project.archive`를 요청하고, 대기 중인 작업의 전달을 멈출지는 Workboard 워커가 보관 상태를 읽어 판단한다.
- 에이전트 위임은 반대 방향으로 연결된다. Workboard 워커(`board/worker.py`)가 Paseo 실행기(`runner/paseo.mjs`)를 통해 작업을 보내고, 응답을 받아 실행 기록에 반영한다.
- 메인 세션이 맡는 카드(`board/sessions.py`)에는 실행 기록을 만들지 않는다. 보드는 세션을 시작하거나 다시 실행하지 않고, 상태·리포트·결정을 보관하고 답변만 전달한다.

## 변경 확인

- 보드 동작은 공통 명령으로 검증한다. Paseo 화면에서 사용하는 명령이 바뀌면 플러그인의 RPC 정의(`paseo/shared/board.ts`)와 화면 호출부도 함께 확인한다.
- 로컬 Paseo 앱 반영을 요청받으면 `./install.sh --paseo`로 호스트의 Workboard와 플러그인을 갱신한다. `./install.sh --paseo --verify-only`로 설치 경로와 플러그인의 실행 상태를 확인하고, 변경한 기능은 설치본에서 검증한다.
