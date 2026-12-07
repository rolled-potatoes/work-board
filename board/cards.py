from pathlib import Path

from .db import BoardError, dump, now, require, uid

TEXT_FIELDS = ("title", "instruction", "why", "what", "spec", "decisions", "acceptance")
GRADES = ("", "A", "B", "C", "D")
FIELDS = (*TEXT_FIELDS, "links", "grade", "completion_kind")


def text(value, name):
    require(isinstance(value, str) and value.strip(), f"{name} 값이 필요합니다.", "invalid")
    return value.strip()


def links(value):
    require(isinstance(value, list) and all(isinstance(s, str) and s.strip() for s in value),
            "링크는 주소나 파일 경로의 목록이어야 합니다.", "invalid")
    return [s.strip() for s in value]


def directory(value):
    if not value:
        return None
    path = Path(text(value, "실행 경로")).expanduser()
    require(path.is_absolute() and path.is_dir(), "존재하는 절대 디렉터리 경로를 입력하세요.", "invalid")
    return str(path.resolve())


def replace_work_paths(s, id, values):
    paths = list(dict.fromkeys(directory(text(value, "작업 폴더")) for value in values))
    s.db.execute("DELETE FROM project_folders WHERE project_id=?", (id,))
    s.db.executemany("INSERT INTO project_folders(project_id,path) VALUES(?,?)", ((id, p) for p in paths))


def project_create(s, title, cwd=None, work_paths=None):
    id = uid()
    s.db.execute("INSERT INTO projects(id,title,cwd,created_at) VALUES(?,?,?,?)",
                 (id, text(title, "프로젝트 이름"), directory(cwd), now()))
    if work_paths:
        replace_work_paths(s, id, work_paths)
    return s.project(id)


def project_edit(s, id, title=None, cwd=None, work_paths=None):
    project = s.project(id)
    s.db.execute("UPDATE projects SET title=?,cwd=? WHERE id=?",
                 (project["title"] if title is None else text(title, "프로젝트 이름"),
                  project["cwd"] if cwd is None else directory(cwd), id))
    if work_paths is not None:
        replace_work_paths(s, id, work_paths)
    return s.project(id)


def body(fields, original=None):
    unknown = set(fields) - set(FIELDS)
    if unknown:
        raise BoardError("알 수 없는 카드 필드: " + ", ".join(sorted(unknown)))
    data = {k: original[k] if original else "" for k in TEXT_FIELDS}
    data["links"] = original["links"] if original else []
    data["grade"] = original["grade"] if original else ""
    data["completion_kind"] = original.get("completion_kind", "") if original else ""
    for k, v in fields.items():
        if k == "links":
            data[k] = links(v)
        elif k == "completion_kind":
            require(v in ("", "result", "development"), "완료 기준을 확인하세요.")
            data[k] = v
        elif k == "grade":
            require(v in GRADES, "작업 등급은 A, B, C, D 또는 미지정이어야 합니다.", "invalid")
            data[k] = v
        else:
            require(isinstance(v, str), f"{k} 필드는 문자열이어야 합니다.", "invalid")
            data[k] = v.strip()
    text(data["title"], "카드 제목")
    return data


def mutable_structure(s, task):
    require(task["status"] not in ("done", "awaiting"), "검수를 마친 카드의 구성을 변경할 수 없습니다.")
    root = task["parent_id"] or task["id"]
    require(not s.active(root), "상위 카드 실행 중에는 분할이나 선후 관계를 변경할 수 없습니다.")


def task_create(s, project_id, title, parent_id=None, **fields):
    s.project(project_id)
    if parent_id is not None:
        parent = s.task(parent_id)
        require(parent["project_id"] == project_id and not parent["parent_id"],
                "같은 프로젝트의 상위 카드를 선택하세요.")
        mutable_structure(s, parent)
    id = uid()
    data = body(dict(title=title, **fields))
    s.db.execute("INSERT INTO tasks(id, project_id, parent_id, body, created_at) VALUES(?,?,?,?,?)",
                 (id, project_id, parent_id, dump(data), now()))
    return s.task(id)


def check_revision(task, expected):
    if expected is not None:
        require(task["revision"] == expected, "카드가 변경됐습니다. 새 내용을 확인하고 다시 저장하세요.",
                "stale_revision")


def task_edit(s, id, expected_revision=None, **fields):
    task = s.task(id)
    check_revision(task, expected_revision)
    require(task["status"] not in ("done", "awaiting"), "검수를 마친 카드는 편집할 수 없습니다.")
    updated = body(fields, task)
    if any(updated[k] != task[k] for k in FIELDS):
        s.db.execute("UPDATE tasks SET body=?,revision=revision+1 WHERE id=?", (dump(updated), id))
    return s.task(id)


def task_depend(s, id, after, expected_revision=None):
    task = s.task(id)
    check_revision(task, expected_revision)
    mutable_structure(s, task)
    require(not s.active(id), "이미 시작한 카드의 선행 조건은 변경할 수 없습니다.")
    require(not s.one("""SELECT 1 FROM runs r JOIN tasks t ON t.id=r.task_id
                         WHERE t.parent_id=? AND r.mode!='plan' LIMIT 1""", id),
            "하위 실행이 시작된 상위 카드의 선행 조건은 변경할 수 없습니다.")
    require(isinstance(after, list) and all(isinstance(k, str) for k in after),
            "선행 카드는 ID 목록이어야 합니다.", "invalid")
    for key in set(after):
        pred = s.task(key)
        require(key != id and pred["project_id"] == task["project_id"]
                and pred["parent_id"] == task["parent_id"], "같은 단계의 다른 카드를 선택하세요.")
        cycle = s.one("""WITH RECURSIVE deps(id) AS (
                         SELECT predecessor FROM dependencies WHERE task_id=?
                         UNION SELECT d.predecessor FROM dependencies d JOIN deps ON d.task_id=deps.id
                         ) SELECT id FROM deps WHERE id=?""", key, id)
        require(not cycle, "순환하는 선후 관계입니다.")
    if sorted(set(after)) != task["after"]:
        s.db.execute("DELETE FROM dependencies WHERE task_id=?", (id,))
        s.db.executemany("INSERT INTO dependencies VALUES(?,?)", [(id, k) for k in sorted(set(after))])
        s.db.execute("UPDATE tasks SET revision=revision+1 WHERE id=?", (id,))
    return s.task(id)


def executable(task):
    require(task["instruction"] and task["acceptance"],
            f"‘{task['title']}’에 실행 지시와 인수조건을 입력하세요.")


def task_ready(s, id):
    task = s.task(id)
    require(task["status"] in ("todo", "planning", "ready"), "진행 중이거나 완료한 카드입니다.")
    for item in s.children(id) or [task]:
        executable(item)
    s.status(id, "ready")
    return s.task(id)


def task_assign(s, id, owner):
    task = s.task(id)
    require(owner in ("human", "unassigned"), "담당은 human 또는 unassigned여야 합니다.", "invalid")
    require(task["status"] in ("todo", "planning", "ready") and not s.active(id),
            "시작한 카드의 담당은 변경할 수 없습니다.")
    if task["parent_id"]:
        require(not s.active(task["parent_id"]), "상위 실행에 포함된 배정입니다.")
    s.db.execute("UPDATE tasks SET owner=? WHERE id=?", (None if owner == "unassigned" else owner, id))
    return s.task(id)
