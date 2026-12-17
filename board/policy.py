"""Recommended models per grade. A reference for whoever starts a session, not a constraint."""
import json
import re
import subprocess

from .db import BoardError, dump, require

DEFAULTS = {
    "A": "codex/gpt-6.2-astra@xhigh", "B": "codex/gpt-6.2-astra@high",
    "C": "codex/gpt-6.2-sol@high", "D": "codex/gpt-6.2-sol@medium",
}
# Earlier builds read the same row and also expect the cells below.
UNUSED = {"A.worker": "codex/gpt-6.2-astra@high", "B.worker": "codex/gpt-6.2-sol@medium",
          "C.worker": "codex/gpt-6.2-sol@medium", "D.worker": "codex/gpt-6-luna@max",
          "initial.po": "codex/gpt-6.2-astra@high"}


def stored(s):
    row = s.one("SELECT revision,cells FROM board_model_policy WHERE singleton=1")
    if row:
        return row["revision"], json.loads(row["cells"])
    return 1, {**{grade + ".po": [value] for grade, value in DEFAULTS.items()},
               **{cell: [value] for cell, value in UNUSED.items()}}


def policy(s):
    revision, cells = stored(s)
    return {"revision": revision, "grades": {grade: cells.get(grade + ".po", []) for grade in DEFAULTS}}


def host_catalog(s, providers=None):
    from .worker import exchange
    cwd = str(s.path.parent)
    request = {"op": "catalog", "cwd": cwd, "agent_id": None}
    if providers:
        request["providers"] = providers
    try:
        data = exchange(request)["catalog"]
    except (OSError, ValueError, subprocess.SubprocessError, KeyError) as error:
        raise BoardError(f"호스트 모델 목록을 조회할 수 없습니다. 연결 후 다시 조회하세요. {error}") from error
    return {"cwd": cwd, **data}


def edit(s, grade, candidates, expected_revision):
    require(grade in DEFAULTS, "등급을 확인하세요.")
    require(candidates and len(set(candidates)) == len(candidates) and all(
        re.fullmatch(r"[\w.-]+/[\w./:-]+@[\w.-]+", value) for value in candidates),
        "후보는 중복 없는 공급자/모델@effort 목록입니다. 첫 후보를 기본값으로 사용합니다.")
    catalog = host_catalog(s, providers=sorted({value.split("/", 1)[0] for value in candidates}))
    for error in catalog["errors"]:
        raise BoardError(f'{error["provider"]} 모델 목록 조회 실패. 연결 후 다시 저장하세요. {error["message"]}')
    supported = {f'{m["provider"]}/{m["model"]}@{effort}' for m in catalog["models"] for effort in m["efforts"]}
    for value in candidates:
        require(value in supported, f"현재 호스트가 지원하지 않는 조합입니다. 목록에서 다시 선택하세요. {value}")
    with s.transaction():
        revision, cells = stored(s)
        require(revision == expected_revision, "모델 설정이 변경됐습니다. 다시 조회하세요.")
        if cells.get(grade + ".po") != candidates:
            cells[grade + ".po"] = candidates
            s.db.execute("""INSERT INTO board_model_policy VALUES(1,?,?,'{}') ON CONFLICT(singleton)
                            DO UPDATE SET revision=excluded.revision,cells=excluded.cells""",
                         (revision + 1, dump(cells)))
        return policy(s)
