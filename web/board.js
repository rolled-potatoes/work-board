"use strict";
const $ = (id) => document.getElementById(id);
const states = {
  todo: "할 일",
  planning: "기획 중",
  ready: "실행 대기",
  running: "진행 중",
  review: "검토",
  awaiting: "사용자 판단 대기",
  done: "완료",
};
const modes = {
  plan: "기획",
  manual: "직접 수행",
  delegate: "개별 위임",
  batch: "일괄 위임",
  aggregate: "결과 취합",
};
const owners = {
  human: "사람 담당",
  individual: "개별 위임",
  batch: "일괄 위임",
};
const runStates = {
  queued: "연결 대기",
  working: "진행 중",
  review: "검토 대기",
  accepted: "검증 완료",
  rejected: "반려",
  handed_off: "일괄 위임으로 인계",
  scope_changed: "하위 카드 삭제로 종료",
};
const fields = [
  "title",
  "why",
  "what",
  "spec",
  "decisions",
  "instruction",
  "acceptance",
  "links",
];
let archived = false;
let cleanupPreview = null;
let projects = [],
  cards = [],
  projectId = new URLSearchParams(location.search).get("project") || "",
  opened = null,
  draftRevision = 0,
  parentForNew = null;
let editingProject = "",
  creatingInProject = "",
  pending = false,
  reviewKey = "",
  depsKey = "",
  renderGeneration = 0;
let waitingChat = null;
const expandedCompleted = new Set();

function completedToggle(scope, label, count, render) {
  const expanded = expandedCompleted.has(scope);
  const button = action(
    label + " " + count + "개 " + (expanded ? "접기" : "펼치기"),
    () => {
      if (expanded) expandedCompleted.delete(scope);
      else expandedCompleted.add(scope);
      render();
    },
  );
  button.setAttribute("aria-expanded", String(expanded));
  return button;
}
const status = (msg) => {
  const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
  document.querySelectorAll(".notice").forEach((n) => n.remove());
  $("status").textContent = dialog ? "" : msg;
  if (dialog && msg)
    dialog.querySelector(".dialog-heading").after(el("div", msg, "notice"));
};
function el(tag, value, cls) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (cls) node.className = cls;
  return node;
}
function action(label, fn, disabled = false) {
  const b = el("button", label);
  b.type = "button";
  b.disabled = disabled;
  b.onclick = () => guarded(fn);
  return b;
}
async function guarded(fn) {
  if (pending) return;
  pending = true;
  try {
    await fn();
  } catch (e) {
    status(e.message);
  } finally {
    pending = false;
  }
}
class BoardRefusal extends Error {}

async function api(op, args = {}) {
  const res = await fetch("/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op, args }),
  });
  const value = await res.json();
  if (!res.ok) {
    const message = value.error?.message || res.statusText;
    if (res.status < 500 && value.error?.code) throw new BoardRefusal(message);
    throw new Error(message);
  }
  return value;
}
function lines(value) {
  return value
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);
}
function resource(url) {
  const a = el("a", url, "resource");
  if (/^https?:\/\//i.test(url)) {
    a.href = url;
    a.target = "_blank";
    a.rel = "noreferrer";
  } else {
    const box = el("span", undefined, "actions");
    box.append(
      el("code", url),
      action("경로 복사", async () => {
        await navigator.clipboard.writeText(url);
        status("경로를 복사했습니다.");
      }),
    );
    return box;
  }
  return a;
}
function chat(run) {
  if (!/^paseo:\/\/h\/[^/]+\/agent\/[\w-]+$/.test(run.chat_url || ""))
    return null;
  const a = el("a", modes[run.mode] + " 대화 열기");
  a.href = run.chat_url;
  return a;
}
async function refresh() {
  const gen = ++renderGeneration;
  const options = await api("project.list", { status: archived ? "archived" : "active" });
  if (gen !== renderGeneration) return;
  const id = options.some((p) => p.id === projectId) ? projectId : "";
  const visible = id ? options.filter((p) => p.id === id) : options;
  const taskId = opened?.id;
  const items = (await Promise.all(
    visible.map((p) => api("task.list", { project_id: p.id })),
  )).flat();
  const detail = items.some((task) => task.id === taskId)
    ? await api("task.show", { id: taskId })
    : null;
  if (gen !== renderGeneration || taskId !== opened?.id)
    return;
  projects = options;
  if (projectId !== id) selectProject(id);
  cards = items;
  if (taskId && !detail) {
    opened = null;
    $("detail").close();
  }
  if ($("project-dialog").open && editingProject && editingProject !== id)
    $("project-dialog").close();
  if (
    $("new-dialog").open &&
    (parentForNew ? !detail : creatingInProject !== id)
  )
    $("new-dialog").close();
  $("project").replaceChildren(
    new Option("전체 프로젝트", ""),
    ...projects.map((p) => new Option(p.title, p.id)),
  );
  $("archive-list").setAttribute("aria-pressed", String(archived));
  $("archive-list").textContent = archived ? "활성 프로젝트 보기" : "보관된 프로젝트";
  $("new-project").hidden = archived;
  $("project").value = projectId;
  const p = projects.find((x) => x.id === projectId);
  $("project-title").textContent = p?.title || "전체 프로젝트";
  $("project-path").textContent =
    p ? ["프로젝트 폴더 · " + (p.cwd || "전용 작업 폴더"),
      ...p.work_paths.map((path) => "작업 폴더 · " + path)].join("\n")
      : projects.length ? "" : archived ? "보관된 프로젝트가 없습니다." : "프로젝트를 만들어 첫 카드를 추가하세요.";
  $("edit-project").disabled = !p;
  $("new-task").disabled = !projects.length;
  renderColumns();
  if (detail) {
    opened = detail;
    renderDetail();
  }
}
function stageLabel(card) {
  return card.parent_id && card.status === "done" ? "하위 작업 인수" : states[card.status];
}
function renderColumns() {
  const table = el("table");
  table.setAttribute("aria-label", "프로젝트와 상태별 카드");
  const header = table.createTHead().insertRow();
  const visible = projects.filter((p) => !projectId || p.id === projectId);
  const roots = cards.filter((t) => !t.parent_id);
  for (const [key, label] of [["", "프로젝트"], ...Object.entries(states)]) {
    const th = el("th", label);
    th.scope = "col";
    if (key) th.append(el("span", String(roots.filter((t) => t.status === key).length), "count"));
    header.append(th);
  }
  const body = table.createTBody();
  for (const project of visible) {
    const row = body.insertRow();
    const name = el("th", project.title);
    name.scope = "row";
    row.append(name);
    const rowCards = roots.filter((t) => t.project_id === project.id);
    for (const key of Object.keys(states)) {
      const col = row.insertCell();
      col.className = "column";
      const group = rowCards.filter((t) => t.status === key);
      if (key === "done" && group.length) {
        col.append(
          completedToggle(project.id, "완료 카드", group.length, renderColumns),
        );
        if (!expandedCompleted.has(project.id)) continue;
      }
      for (const t of group) {
        const b = action("", () => openCard(t.id));
        b.className = "card";
        b.append(el("strong", t.title));
        const children = cards.filter((c) => c.parent_id === t.id);
        if (children.length)
          b.append(
            el(
              "small",
              "하위 카드 " +
                children.filter((c) => c.status === "done").length +
                " / " +
                children.length +
                " 인수",
            ),
          );
        for (const child of children) {
          const label = stageLabel(child) + " " + child.title;
          const line = el("small", label, "child-task");
          line.title = label;
          b.append(line);
        }
        if (t.owner) b.append(el("small", owners[t.owner]));
        col.append(b);
      }
      if (!group.length) col.append(el("p", "카드 없음", "empty"));
    }
  }
  $("columns").replaceChildren(table);
}
let draftFolder, draftWorkPaths;
function renderFolders() {
  $("project-folder").replaceChildren(
    el("p", draftFolder || "프로젝트 전용 폴더 자동 생성"),
    action("프로젝트 폴더 선택", () => pickFolder("project", draftFolder)),
  );
  if (draftFolder) $("project-folder").append(action("선택 해제", () => {
    draftFolder = "";
    renderFolders();
  }));
  $("work-folders").replaceChildren(...draftWorkPaths.map((path) => {
    const item = el("div");
    item.append(el("span", path), action("제거", () => {
      draftWorkPaths = draftWorkPaths.filter((p) => p !== path);
      renderFolders();
    }));
    return item;
  }), action("작업 폴더 추가", () => pickFolder("work", draftWorkPaths.at(-1) || draftFolder)));
}
async function pickFolder(kind, initial) {
  const draft = draftWorkPaths;
  const paths = await api("folder.pick", { kind, path: initial || "" });
  if (!paths.length || draft !== draftWorkPaths || !$("project-dialog").open) return;
  if (kind === "project") draftFolder = paths[0];
  else draftWorkPaths = [...new Set([...draftWorkPaths, ...paths])];
  renderFolders();
}
function projectDialog(edit) {
  editingProject = edit ? projectId : "";
  $("archive-project").hidden = !edit;
  $("archive-project").textContent = archived ? "프로젝트 복원" : "프로젝트 보관";
  $("delete-project").hidden = !edit;
  const p = edit ? projects.find((p) => p.id === projectId) : {};
  const f = $("project-form");
  f.elements.title.value = p.title || "";
  draftFolder = p.cwd || "";
  draftWorkPaths = [...(p.work_paths || [])];
  renderFolders();
  $("project-heading").textContent = edit ? "프로젝트 편집" : "프로젝트 만들기";
  $("project-dialog").showModal();
}
function newDialog(parent) {
  creatingInProject = parent ? opened.project_id : projectId;
  parentForNew = parent;
  $("new-form").reset();
  const selector = $("new-form").elements.project_id;
  selector.replaceChildren(
    new Option("프로젝트 선택", ""),
    ...projects.map((p) => new Option(p.title, p.id)),
  );
  selector.value = creatingInProject;
  selector.disabled = Boolean(parent);
  $("new-heading").textContent = parent ? "하위 카드 만들기" : "카드 만들기";
  $("new-dialog").showModal();
}
async function openCard(id) {
  const t = await api("task.show", { id });
  opened = t;
  cleanupPreview = null;
  reviewKey = depsKey = "";
  for (const k of fields)
    $("body-form").elements[k].value =
      k === "links" ? t.links.join("\n") : t[k];
  draftRevision = t.revision;
  renderDetail();
  if (!$("detail").open) $("detail").showModal();
}
async function doAction(op, args, msg) {
  await api(op, args);
  await refresh();
  status(msg || "저장했습니다.");
}
async function start(mode) {
  const task = opened,
    key = "workboard.request." + task.id + "." + mode;
  const request_id = sessionStorage.getItem(key) || crypto.randomUUID();
  sessionStorage.setItem(key, request_id);
  let run;
  try {
    run = await api("run.start", {
      task_id: task.id,
      mode,
      expected_revision: draftRevision,
      request_id,
    });
  } catch (e) {
    // A confirmed application refusal can be corrected. Keep the key on transport failure.
    if (e instanceof BoardRefusal) sessionStorage.removeItem(key);
    throw e;
  }
  if (run.pending_choice) {
    await refresh();
    status(run.message);
    return;
  }
  sessionStorage.removeItem(key);
  if (mode === "plan") waitingChat = run.id;
  await refresh();
  status(
    mode === "plan"
      ? "기획 대화를 연결하고 있습니다. 연결 후 실행 기록에서 다시 열 수 있습니다."
      : "실행 기록에 배정했습니다.",
  );
}
function renderCleanup(acts, id) {
  const preview = cleanupPreview;
  if (preview?.id !== id) {
    acts.append(action("세션·워크트리 정리", async () => {
      const trees = await api("task.cleanupPreview", { id });
      if (opened?.id !== id) return;
      cleanupPreview = { id, trees, selected: new Set() };
      renderDetail();
    }));
    return;
  }
  const panel = el("fieldset");
  panel.append(el("legend", "세션 보관 및 워크트리 정리"));
  if (!preview.trees.length) panel.append(el("p", "결과 파일에서 찾은 워크트리가 없습니다."));
  for (const tree of preview.trees) {
    const label = el("label");
    const input = el("input");
    input.type = "checkbox";
    input.checked = preview.selected.has(tree.path);
    input.onchange = () => {
      if (input.checked) preview.selected.add(tree.path);
      else preview.selected.delete(tree.path);
      renderDetail();
    };
    label.append(input, tree.path);
    panel.append(label, el("p", "함께 참조한 카드 · " +
      (tree.shared.map((card) => card.title + " (" + card.id + ")").join(", ") || "없음")));
  }
  panel.append(action(preview.selected.size ? "세션 보관 및 선택한 워크트리 정리" : "세션만 보관", async () => {
    try {
      await doAction("task.cleanup", { id, worktrees: [...preview.selected] }, "정리를 마쳤습니다.");
    } finally {
      cleanupPreview = null;
      if (opened?.id === id) renderDetail();
    }
  }), action("취소", () => { cleanupPreview = null; renderDetail(); }));
  acts.append(panel);
}

function renderDetail() {
  const t = opened,
    active = t.runs.find(
      (r) =>
        r.mode !== "plan" && ["queued", "working", "review"].includes(r.state),
    );
  $("breadcrumb").textContent =
    stageLabel(t) +
    (t.parent_id
      ? " / " + (cards.find((c) => c.id === t.parent_id)?.title || "하위 카드")
      : "");
  $("card-heading").textContent = t.title;
  $("card-id").textContent = t.id;
  $("revision").textContent =
    t.revision === draftRevision
      ? "본문 v" + draftRevision
      : "새 판본 v" + t.revision + " · 다시 열어 변경을 확인하세요.";
  const frozen = ["awaiting", "done"].includes(t.status);
  for (const input of $("body-form").elements) input.disabled = frozen;
  const acts = $("task-actions");
  acts.replaceChildren();
  if (t.cleanup_resources?.length) {
    const panel = el("fieldset");
    panel.append(el("legend", "완료 후 정리"));
    for (const item of t.cleanup_resources) {
      const state = { waiting: "대기", success: "성공", preserved: "보존", failed: "실패" }[item.state];
      panel.append(el("p", [state, item.resource, item.reason].filter(Boolean).join(" · ")));
      if (item.state === "failed") panel.append(action("정리 재시도", () =>
        doAction("task.cleanupRetry", { id: t.id, resource_id: item.id }, "정리를 다시 요청했습니다.")));
    }
    acts.append(panel);
  }
  if (t.can_cleanup) renderCleanup(acts, t.id);
  if (t.parent_id)
    acts.append(action("상위 카드 열기", () => openCard(t.parent_id)));
  if (
    !archived && active?.mode === "manual" &&
    active.state === "working" &&
    t.children.length
  ) {
    acts.append(action("나머지 일괄 위임", () => start("batch")));
  }
  if (!archived && !frozen && !active) {
    if (["todo", "planning", "ready"].includes(t.status)) {
      acts.append(
        action("기획 맡기기", () => start("plan")),
        action("실행 대기로", () => doAction("task.ready", { id: t.id })),
      );
    }
    if (t.can_start_manual) acts.append(action("직접 수행", () => start("manual")));
    if (t.children.length && t.can_start_manual)
      acts.append(action("나머지 일괄 위임", () => start("batch")));
    else {
      if (!t.children.length && t.can_start_manual && t.owner !== "human") acts.append(action("개별 위임", () => start("delegate")));
      if (t.parent_id && ["todo", "planning", "ready"].includes(t.status))
        acts.append(
          action(
            t.owner === "human" ? "사람 담당 해제" : "사람 담당 예약",
            () =>
              doAction("task.assign", {
                id: t.id,
                owner: t.owner === "human" ? "unassigned" : "human",
              }),
          ),
        );
    }
  }
  const childBox = $("children");
  const childButton = (child) =>
    action(child.title + " · " + stageLabel(child), () =>
      openCard(child.id),
    );
  const completed = t.children.filter((child) => child.status === "done");
  childBox.replaceChildren(
    ...t.children.filter((child) => child.status !== "done").map(childButton),
  );
  if (completed.length) {
    childBox.append(
      completedToggle(t.id, "인수된 하위 카드", completed.length, renderDetail),
    );
    if (expandedCompleted.has(t.id))
      childBox.append(...completed.map(childButton));
  }
  if (!t.parent_id && !frozen && !active)
    childBox.append(action("＋ 하위 카드로 분할", () => newDialog(t.id)));
  if (!childBox.childElementCount)
    childBox.append(el("small", "하위 카드 없음"));
  const peers = cards.filter(
    (c) => c.project_id === t.project_id && c.id !== t.id && c.parent_id === t.parent_id,
  );
  const depMode = frozen || !!active,
    signature = JSON.stringify([
      t.id,
      t.after,
      peers.map((c) => [c.id, c.title, c.status]),
      depMode,
    ]);
  if (signature !== depsKey) {
    depsKey = signature;
    const box = $("dependencies");
    box.replaceChildren();
    const completed = el("details");
    const summary = el("summary");
    completed.append(summary);
    let completedCount = 0;
    for (const c of peers) {
      const lbl = el("label"),
        tick = el("input");
      tick.type = "checkbox";
      tick.value = c.id;
      tick.disabled = depMode;
      tick.checked = t.after.includes(c.id);
      lbl.append(tick, c.title);
      if (c.status === "done" && !tick.checked) {
        completed.append(lbl);
        completedCount++;
      } else box.append(lbl);
    }
    if (completedCount) {
      summary.textContent = "완료된 선행 후보 " + completedCount + "개";
      const scope = "deps:" + t.id;
      completed.open = expandedCompleted.has(scope);
      completed.ontoggle = () => {
        if (completed.open) expandedCompleted.add(scope);
        else expandedCompleted.delete(scope);
      };
      box.append(completed);
    }
    if (!peers.length)
      box.append(el("small", "같은 단계에 연결할 다른 카드가 없습니다."));
    $("deps-form").querySelector("button").disabled = depMode || !peers.length;
  }
  renderReview(t, active);
  const runs = $("runs");
  const expanded = new Set(
    [...runs.querySelectorAll("details[open]")].map((d) => d.dataset.id),
  );
  runs.replaceChildren();
  if (!t.runs.length) runs.append(el("small", "실행 기록 없음"));
  for (const r of t.runs) {
    const box = el("article", undefined, "run");
    box.append(
      el(
        "strong",
        modes[r.mode] +
          " · " +
          runStates[r.state] +
          " · v" +
          r.snapshot.task.revision,
      ),
    );
    const link = chat(r);
    if (link) {
      box.append(" ", link);
      if (
        waitingChat === r.id &&
        r.deliveries.every((j) => j.phase === "done")
      ) {
        waitingChat = null;
        window.location.assign(link.href);
      }
    }
    for (const [name, value] of [
      ["결과", r.result],
      ["검증 근거", r.evidence],
      ["검토 기록", r.review_note],
    ])
      if (value) box.append(el("p", name + " · " + value, "prose"));
    if (!r.deliveries.length) box.append(el("p", "모델 선택 기록 없음"));
    for (const job of r.deliveries) {
      if (job.kind === "reconnect") continue;
      const selected = job.model_selection ?? (job.kind === "verify" ? r.snapshot.review_selection : r.snapshot.model_selection);
      const proof = job.model_evidence;
      for (const old of job.previous_attempts || []) box.append(el("p", "이전 배정 · " + old.selection.selected + " · " + old.selection.reason + " · " + old.error));
      box.append(el("p", selected ? selected.cell + " · 기본 " + selected.default + " · 선택 " + selected.selected +
        " · " + selected.selector + " · " + selected.reason : "모델 선택 기록 없음"));
      box.append(el("p", proof ? "요청 " + proof.requested + " · " + (proof.level === "turn" ? "실제 턴" : "세션 설정") +
        " " + (proof.confirmed ?? "미확인") + " · " + proof.observed_at + " · " + (proof.turn_id ?? proof.agent_id) : "호스트 확인 기록 없음"));
    }
    for (const url of r.links) {
      box.append(resource(url), el("br"));
    }
    for (const j of r.deliveries)
      if (j.error) {
        box.append(
          el("p", j.error, "error"),
          action("같은 실행 재연결", () =>
            doAction("run.resume", { id: r.id }),
          ),
        );
      }
    const d = el("details");
    d.dataset.id = r.id;
    d.open = expanded.has(r.id);
    d.append(
      el("summary", "실행 ID와 당시 명세"),
      el("pre", r.id + "\n" + JSON.stringify(r.snapshot, null, 2)),
    );
    box.append(d);
    runs.append(box);
  }
  for (const url of t.links) runs.append(resource(url), el("br"));
}
function renderCompletion(area, t) {
  area.hidden = false;
  const review = t.completion, decision = review.decision;
  area.append(el("h3", t.status === "done" ? "완료 근거" : "사용자 판단 대기"));
  if (!decision) {
    const label = el("label", "개발 반영 대상 (한 줄에 저장소 | 출발 브랜치 | 검수 커밋 | 대상 브랜치)");
    const targets = el("textarea");
    if (t.completion_kind !== "result") {
      label.append(targets);
      area.append(label, action("병합 방식 요청", () => doAction("run.requestCompletion", {
        id: review.run_id, kind: "development", target_lines: targets.value,
      })));
    }
    if (t.completion_kind !== "development") area.append(action("비개발 결과 확인 요청", () =>
      doAction("run.requestCompletion", { id: review.run_id, kind: "result" })));
    return;
  }
  area.append(el("p", decision.context.review_summary || decision.impact, "prose"));
  if (!decision.answer) {
    area.append(el("p", decision.question));
    const label = el("label", "결정 사유 (선택)"), reason = el("textarea");
    label.append(reason);
    area.append(label);
    for (const choice of decision.options) area.append(action(choice, () =>
      doAction("decision.answer", { id: decision.id, choice, ...(reason.value.trim() ? { reason: reason.value } : {}) })));
  } else {
    area.append(el("p", "사용자 결정 · " + decision.answer));
    if (t.status === "awaiting" && decision.answer === "보류")
      area.append(action("판단 재개", () => doAction("decision.resume", { id: decision.id })));
    if (t.status === "awaiting" && ["직접 병합", "PR 생성"].includes(decision.answer)) {
      const urls = el("textarea");
      if (decision.answer === "PR 생성") {
        const label = el("label", "대상 순서대로 PR URL (한 줄에 하나)");
        urls.value = (review.pr_urls || []).join("\n");
        label.append(urls);
        area.append(label);
      }
      area.append(action("대상 반영 확인", () => doAction("run.verifyCompletion", {
        id: decision.id, pr_urls: lines(urls.value),
      })));
    }
  }
  if (review.error) area.append(el("p", review.error, "error"));
  if (review.completed_at) area.append(el("pre", JSON.stringify(review.proof, null, 2)));
}
function renderReview(t, r) {
  const key = JSON.stringify([t.id, r?.id, r?.state, t.status, t.completion]);
  if (key === reviewKey) return;
  reviewKey = key;
  const area = $("review-area");
  area.replaceChildren();
  area.hidden = true;
  if (t.completion && ["awaiting", "done"].includes(t.status)) {
    renderCompletion(area, t);
    return;
  }
  if (!r) return;
  let submit =
    r.mode === "manual" && r.state === "working" && t.children.every((child) => child.status === "done");
  if (!submit && (r.state !== "review" || r.batch_id)) return;
  area.hidden = false;
  area.append(el("h3", submit ? "수행 결과 제출" : "결과 검토"));
  const f = el("form");
  function field(name, title, required = true) {
    const label = el("label", title),
      input = el("textarea");
    input.name = name;
    input.required = required;
    label.append(input);
    f.append(label);
  }
  if (submit) {
    field("result", "결과");
    field("evidence", "확인한 근거");
    field("urls", "결과 링크 (한 줄에 하나)", false);
  } else {
    area.append(el("p", r.result + "\n" + r.evidence, "prose"));
    field("note", "검증 근거 또는 반려 사유");
  }
  const actions = el("div", undefined, "actions");
  for (const [label, value] of submit
    ? [["검토 요청", "submit"]]
    : [
        [t.parent_id ? "하위 작업 인수" : "전체 검수 수락", "accept"],
        ["반려", "reject"],
      ]) {
    const b = el("button", label);
    b.value = value;
    actions.append(b);
  }
  f.append(actions);
  area.append(f);
  f.onsubmit = (e) => {
    e.preventDefault();
    guarded(() =>
      submit
        ? doAction("run.submit", {
            id: r.id,
            result: f.elements.result.value,
            evidence: f.elements.evidence.value,
            result_links: lines(f.elements.urls.value),
          })
        : doAction("run.review", {
            id: r.id,
            decision: e.submitter.value,
            note: f.elements.note.value,
          }),
    );
  };
}
$("new-project").onclick = () => projectDialog(false);
$("edit-project").onclick = () => projectDialog(true);
$("archive-list").onclick = () => guarded(async () => {
  archived = !archived;
  selectProject("");
  await refresh();
});
$("archive-project").onclick = () => guarded(async () => {
  await api(archived ? "project.restore" : "project.archive", { id: editingProject });
  $("project-dialog").close();
  await refresh();
  status(archived ? "프로젝트를 복원했습니다." : "프로젝트를 보관하고 대기 중인 실행을 멈췄습니다.");
});
$("delete-project").onclick = () =>
  guarded(async () => {
    const project = projects.find((item) => item.id === editingProject);
    if (
      !project ||
      !window.confirm(
        `‘${project.title}’ 프로젝트와 소속 카드, 실행 기록을 모두 삭제할까요?`,
      )
    )
      return;
    await api("project.delete", { id: project.id });
    $("project-dialog").close();
    await refresh();
    status("프로젝트를 삭제했습니다.");
  });
$("delete-task").onclick = () =>
  guarded(async () => {
    const task = opened;
    if (!task) return;
    const message = task.parent_id
      ? `‘${task.title}’ 카드와 실행 기록을 삭제할까요? 진행 중인 상위 실행이 있으면 종료됩니다. 다른 하위 카드의 담당은 유지됩니다.`
      : `‘${task.title}’ 카드와 하위 카드, 실행 기록을 삭제할까요?`;
    if (!window.confirm(message)) return;
    await api("task.delete", { id: task.id, expected_revision: draftRevision });
    if (task.parent_id) await openCard(task.parent_id);
    else {
      opened = null;
      $("detail").close();
    }
    await refresh();
    status("카드를 삭제했습니다.");
  });
$("copy-id").onclick = () =>
  guarded(async () => {
    await navigator.clipboard.writeText(opened.id);
    status("카드 ID를 복사했습니다.");
  });
$("new-task").onclick = () => newDialog(null);
$("project").onchange = () => {
  selectProject($("project").value);
  refresh().catch((error) => status(error.message));
};
$("detail").onclose = () => {
  opened = null;
  waitingChat = null;
};
for (const b of document.querySelectorAll("[data-close]"))
  b.onclick = () => b.closest("dialog").close();
$("project-form").onsubmit = (e) => {
  e.preventDefault();
  guarded(async () => {
    const f = e.target,
      args = {
        title: f.elements.title.value,
        cwd: draftFolder,
        work_paths: draftWorkPaths,
      };
    const p = await api(
      editingProject ? "project.edit" : "project.create",
      editingProject ? { ...args, id: editingProject } : args,
    );
    selectProject(p.id);
    $("project-dialog").close();
    await refresh();
  });
};
$("new-form").onsubmit = (e) => {
  e.preventDefault();
  guarded(async () => {
    const args = Object.fromEntries(new FormData(e.target));
    if (parentForNew) {
      args.parent_id = parentForNew;
      args.project_id = creatingInProject;
    }
    const t = await api("task.create", args);
    $("new-dialog").close();
    await refresh();
    await openCard(t.id);
  });
};
$("body-form").onsubmit = (e) => {
  e.preventDefault();
  guarded(async () => {
    const args = Object.fromEntries(new FormData(e.target));
    args.links = lines(args.links);
    args.id = opened.id;
    args.expected_revision = draftRevision;
    const t = await api("task.edit", args);
    draftRevision = t.revision;
    await refresh();
    status("본문을 저장했습니다.");
  });
};
$("deps-form").onsubmit = (e) => {
  e.preventDefault();
  guarded(async () => {
    const after = [...e.target.querySelectorAll(":checked")].map(
      (c) => c.value,
    );
    const t = await api("task.depend", {
      id: opened.id,
      after,
      expected_revision: draftRevision,
    });
    draftRevision = t.revision;
    await refresh();
  });
};
function selectProject(id) {
  projectId = id;
  const url = new URL(location.href);
  if (id) url.searchParams.set("project", id);
  else url.searchParams.delete("project");
  history.replaceState(null, "", url);
}
async function poll() {
  try {
    if (!pending) await refresh();
  } catch (e) {
    status(e.message);
  } finally {
    setTimeout(poll, 3500);
  }
}
poll();
