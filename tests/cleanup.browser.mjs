// Optional UI acceptance test. It owns its temporary DB and loopback server.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const { chromium } = await import(
  process.env.WORKBOARD_PLAYWRIGHT || "playwright"
);
const bin = new URL("../workboard", import.meta.url).pathname;
const dir = await realpath(await mkdtemp(join(tmpdir(), "workboard-browser-")));
const env = { ...process.env, WORKBOARD_DB: join(dir, "ui.db") };
delete env.WORKBOARD_RUN_ID;
function cli(...args) {
  return JSON.parse(execFileSync(bin, args, { env, encoding: "utf8" }));
}
function card(project, title, parent) {
  return cli(
    "task",
    "create",
    project,
    title,
    "--instruction",
    title,
    "--acceptance",
    "확인",
    ...(parent ? ["--parent-id", parent] : []),
  );
}
function finish(task, links = []) {
  const run = cli("run", "start", task.id, "manual");
  cli("run", "submit", run.id, "내용 작성", "직접 확인", ...(links.length ? ["--result-links", ...links] : []));
  cli("run", "review", run.id, "accept", "내용 일치");
  if (!task.parent_id) {
    const decision = cli("run", "requestCompletion", run.id, "result");
    cli("decision", "answer", decision.id, "--choice", "결과 확인·완료");
  }
}

async function checkProjectGrid(page, url, project, parent, sentinel) {
  await page.goto(url);
  const rows = page.locator("#columns tbody tr");
  const rowFor = (title) => rows.filter({ has: page.getByRole("rowheader", { name: title, exact: true }) });
  const other = rowFor(sentinel.title);
  await other.locator("td").nth(2).getByRole("button", { name: "배치 검증 카드" }).waitFor();
  assert.deepEqual(await page.getByRole("columnheader").allTextContents().then(
    (labels) => labels.map((label) => label.replace(/\d+$/, "")),
  ), ["프로젝트", "할 일", "기획 중", "실행 대기", "진행 중", "검토", "사용자 판단 대기", "완료"]);
  assert.equal(cli("task", "show", parent.id).status, "running");
  await rowFor(project.title).locator("td").nth(3).getByText(parent.title, { exact: true }).waitFor();
  assert.equal(await rows.count(), 2);
  await page.locator("#project").selectOption(project.id);
  await other.waitFor({ state: "detached" });
  assert.equal(await rows.count(), 1);
  await page.locator("#project").selectOption("");
  await other.locator("td").nth(2).getByRole("button", { name: "배치 검증 카드" }).waitFor();
  assert.equal(await rows.count(), 2);
}

async function exercise(page, url, layout, sentinel) {
  const project = cli("project", "create", "화면 검증 " + layout);
  const done = card(project.id, "완료한 카드");
  finish(done);
  const parent = card(project.id, "작업 묶음");
  const child = card(project.id, "마친 하위", parent.id);
  const remaining = card(project.id, "남은 하위", parent.id);
  const repo = join(dir, layout + "-repo");
  const tree = join(dir, layout + "-worktree");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "base"]);
  execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "child", tree]);
  finish(child, [join(tree, "proof")]);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(9000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  async function confirmDeletion(label, itemTitle, accept) {
    const prompt = page.waitForEvent("dialog").then(async (dialog) => {
      const message = dialog.message();
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      assert(message.includes(itemTitle), message);
    });
    await Promise.all([prompt, button(label).click()]);
  }
  await checkProjectGrid(page, url, project, parent, sentinel);
  const parentCard = page.locator("#columns .card").filter({ hasText: parent.title });
  assert.deepEqual(await parentCard.locator(".child-task").allTextContents(), [
    "하위 작업 인수 " + child.title,
    "할 일 " + remaining.title,
  ]);
  assert.equal(await page.locator("#columns .card strong").allTextContents().then(
    (titles) => titles.some((title) => title === child.title || title === remaining.title),
  ), false);
  await page.locator("#project").selectOption(project.id);
  await page.getByRole("heading", { name: project.title }).waitFor();
  cli("project", "edit", project.id, "--cwd", dir);
  await page.reload();
  await button("프로젝트 편집").click();
  const selections = [
    { kind: "project", paths: [join(dir, "specs")] },
    { kind: "work", paths: ["server", "site"].map((name) => join(dir, name)) },
    { kind: "work", paths: [] },
  ];
  await page.route("**/api", async (route) => {
    const req = route.request().postDataJSON();
    if (req.op !== "folder.pick") return route.continue();
    const next = selections.shift();
    assert.equal(next.kind, req.args.kind);
    await route.fulfill({ json: next.paths });
  });
  await button("프로젝트 폴더 선택").click();
  await page.locator("#project-folder").getByText(join(dir, "specs"), { exact: true }).waitFor();
  await button("작업 폴더 추가").click();
  await page.locator("#work-folders").getByText(join(dir, "site"), { exact: true }).waitFor();
  await button("작업 폴더 추가").click();
  await button("프로젝트 저장").click();
  await page.locator("#project-dialog").waitFor({ state: "hidden" });
  const saved = cli("project", "show", project.id);
  assert.equal(saved.cwd, join(dir, "specs"));
  assert.deepEqual(saved.work_paths, ["server", "site"].map((name) => join(dir, name)));
  const completedColumn = page.locator(".column").last();
  assert.equal(await completedColumn.locator(".card").count(), 0);
  await button("완료 카드 1개 펼치기").click();
  await completedColumn.getByText(done.title).waitFor();
  // A server poll must preserve the user's choice.
  await page.waitForResponse(
    (r) =>
      r.url().endsWith("/api") && r.request().postDataJSON().op === "task.list",
  );
  await button("완료 카드 1개 접기").click();
  assert.equal(await completedColumn.locator(".card").count(), 0);

  await page
    .locator("#columns .card")
    .filter({ hasText: parent.title })
    .click();
  const children = page.locator("#children");
  await children.getByText(remaining.title, { exact: false }).waitFor();
  assert.equal(
    await children.getByText(child.title, { exact: false }).count(),
    0,
  );
  await button("인수된 하위 카드 1개 펼치기").click();
  await button(child.title + " · 하위 작업 인수").click();
  assert.equal(await button("세션·워크트리 정리").count(), 0);
  finish(remaining);
  const aggregate = cli("run", "list", parent.id)[0];
  cli("run", "review", aggregate.id, "accept", "취합 결과 확인");
  await button("상위 카드 열기").click();
  await button("비개발 결과 확인 요청").click();
  await button("보류").click();
  await button("판단 재개").click();
  await button("결과 확인·완료").click();
  await page.getByRole("heading", { name: "완료 근거" }).waitFor();
  await button(child.title + " · 하위 작업 인수").click();
  await button("세션·워크트리 정리").click();
  const candidate = page.getByRole("checkbox", { name: tree, exact: true });
  assert.equal(await candidate.isChecked(), false);
  await candidate.check();
  await button("세션 보관 및 선택한 워크트리 정리").click();
  await page.getByText("정리를 마쳤습니다.", { exact: true }).first().waitFor();
  assert.deepEqual(cli("task", "cleanupPreview", child.id), []);
  await confirmDeletion("카드 삭제", child.title, false);
  assert.equal(cli("task", "show", child.id).status, "done");
  await confirmDeletion("카드 삭제", child.title, true);
  await page
    .getByRole("heading", { name: parent.title, exact: true })
    .waitFor();
  assert.deepEqual(
    cli("task", "show", parent.id).children.map((t) => t.id),
    [remaining.id],
  );
  await page.getByText("카드를 삭제했습니다.", { exact: true }).first().waitFor();
  await confirmDeletion("카드 삭제", parent.title, true);
  await page.locator("#detail").waitFor({ state: "hidden" });
  assert.deepEqual(
    cli("task", "list", project.id).map((t) => t.id),
    [done.id],
  );

  await button("프로젝트 편집").click();
  await confirmDeletion("프로젝트 삭제", project.title, false);
  assert.equal(cli("project", "show", project.id).title, project.title);
  await confirmDeletion("프로젝트 삭제", project.title, true);
  await page.getByRole("rowheader", { name: sentinel.title }).waitFor();
  assert.deepEqual(
    cli("project", "list").map((p) => p.id),
    [sentinel.id],
  );
  assert.deepEqual(errors, []);
  console.log(
    layout + " · 프로젝트·작업 폴더 선택과 저장, 완료 묶음 펼침·접힘, 카드·프로젝트 삭제 확인·취소 통과",
  );
}

let server, browser;
try {
  for (const name of ["server", "site", "specs"]) await mkdir(join(dir, name));
  const sentinel = cli("project", "create", "보존할 프로젝트");
  cli("task", "ready", card(sentinel.id, "배치 검증 카드").id);
  server = spawn(bin, ["serve", "--port", "0"], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [url] = await once(createInterface({ input: server.stdout }), "line");
  assert(url.startsWith("http://127.0.0.1:"));
  browser = await chromium.launch({
    channel: process.env.WORKBOARD_BROWSER_CHANNEL,
  });
  for (const [layout, viewport] of [
    ["desktop", { width: 1440, height: 960 }],
    ["mobile", { width: 390, height: 844 }],
  ]) {
    const page = await browser.newPage({
      viewport,
      isMobile: layout === "mobile",
      hasTouch: layout === "mobile",
      locale: "ko-KR",
    });
    await exercise(page, url, layout, sentinel);
    await page.close();
  }
  const page = await browser.newPage();
  const stale = card(sentinel.id, "다른 창에서 삭제할 카드");
  await page.goto(url);
  await page.getByRole("button", { name: stale.title }).click();
  await page.getByRole("heading", { name: stale.title }).waitFor();
  cli("task", "delete", stale.id);
  await page.locator("#detail").waitFor({ state: "hidden" });
  await page.locator("#project").selectOption(sentinel.id);
  await page.getByRole("button", { name: "프로젝트 편집" }).click();
  cli("project", "delete", sentinel.id);
  await page.locator("#project-dialog").waitFor({ state: "hidden" });
  assert.equal(await page.locator("#new-task").isDisabled(), true);
  assert.equal(await page.locator("#project option").count(), 1);
  console.log("다른 창에서 카드·마지막 프로젝트를 삭제한 뒤 빈 보드로 복귀");
} finally {
  await browser?.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    const stopped = once(server, "exit");
    server.kill();
    await stopped;
  }
  await rm(dir, { recursive: true, force: true });
}
