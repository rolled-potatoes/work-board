# Workboard 프로젝트 작업 지침

## 책임과 경계

- 보드는 카드, 상태, 리포트, 결정을 보관하고 사용자의 답변을 세션에 전달한다. 세션을 시작하거나 다시 실행하지 않고, 작업을 배정하거나 검수하지 않는다.
- 데이터의 원본은 SQLite DB다. 규칙은 `board/api.py`의 공통 명령과 해당 모듈에 둔다. CLI, MCP, Paseo에서 같은 명령을 호출하면 같은 규칙이 적용되어야 한다.
- 명령·인자·설명을 추가하거나 바꾸면 `board/api.py`, `board/mcp.py`, `paseo/shared/board.ts` 세 곳을 함께 확인한다.
- Paseo 플러그인은 화면과 세션 열기, 세션 상태 조회를 맡는다. 보드 데이터는 플러그인 서버(`paseo/index.server.ts`)가 설치된 `~/.local/bin/workboard rpc --stream`으로 읽고, 블로킹·원격 대기 명령(`folder.pick`, `board.modelCatalog`, `board.editModels` 등)은 `ONE_SHOT_OPS` 단건 호출로 분리한다.
- 답변 전달은 워커(`board/worker.py`)가 `runner/paseo.mjs`로 한 번 보낸다. 실패하면 이유를 남기고 사용자의 재전달이나 세션 교체를 기다린다. `runner/`는 `runner/package.json`의 `@getpaseo/client` 버전(`0.18.2`)과 호환되는 API만 사용한다.
- 실행 관련 표는 이전 기록을 읽는 용도다(`board/history.py`). 새로 쓰지 않는다.

## 데이터·화면·설치 규칙

- 이전 판본이 같은 DB를 열 수 있도록 기존 표를 바꾸지 않고 `board/schema.py`의 `VERSION = 8`을 유지한다. 새 테이블·인덱스가 필요하면 `board/sessions.py`의 `ensure_tables`에 `IF NOT EXISTS`와 누락 감지 조건으로 추가한다.
- 카드·프로젝트를 삭제해도 `decisions` 행은 삭제하지 않고 닫힘 사유만 기록해 보존한다.
- 기간 필터(`24h`, `7d`)에 영향을 주는 상태·세션·보류·결정 변경을 추가하면 `tasks.changed_at` 트리거만 믿지 말고 `board/activity.py`의 이벤트 소스도 함께 점검한다.
- `<DB>.worker.log`에는 상태·식별자·오류 요약만 남기고 질문·답변·프롬프트 본문과 인증 정보는 기록하지 않는다.
- `paseo/client/`는 조율부(`board.tsx`), 칸반(`board-kanban.tsx`), 상세(`board-detail.tsx`), 공통 프리미티브(`board-shared.tsx`) 책임을 지킨다. DOM·브라우저 전역 접근은 `paseo/client/web.ts`에만 둔다.
- 4초 주기 폴링은 매번 새 응답 객체를 만들므로, 편집 중인 입력 상태(`BodyEditor`, `DependencyEditor` 등)는 카드 전환이나 명시적 재동기화 시점에만 초기화한다.
- `install.sh`에서 실행 중인 프로세스를 종료·감지할 때는 `$dst/workboard`와 심볼릭 링크 `$bin`을 모두 매칭하고, `--paseo` 설치 시 `runner/` 교체 뒤에 워커를 재기동한다.

## 변경 확인과 반영

- 새 워크트리에서 테스트할 때는 `paseo/node_modules`가 없으면 `npm ci --prefix paseo --legacy-peer-deps --ignore-scripts`를 먼저 실행한다.
- 변경 뒤 아래 검사를 모두 실행해 확인한다(코드·문구만 고친 경우에도 관련 검사와 `typecheck`는 생략하지 않는다).

```sh
python3 -m unittest discover -s tests -v
node --test tests/*.test.mjs
npm run --prefix paseo typecheck
```

- `paseo/client/`를 수정했으면 `client/web.ts` 외에 `document.`, `window.`, `localStorage`, `navigator.`, HTML 태그·`className=`·`onClick=` 사용이 없는지 점검한다.
- 로컬 Paseo 반영을 요청받으면 `./install.sh --paseo`로 갱신하고 `./install.sh --paseo --verify-only`로 확인한다. 변경한 기능은 설치본에서 검증한다.
- 기준·운영 브랜치는 `main`, 작업 브랜치는 `feature/<작업>`을 사용하며 PR은 `main`으로 일반 머지한다.
