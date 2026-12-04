// Run against a disposable database with WORKBOARD_PLAYWRIGHT pointing to Playwright.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const { chromium } = await import(process.env.WORKBOARD_PLAYWRIGHT || "playwright");
const bin = new URL("../workboard", import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), "workboard-card-project-"));
const env = { ...process.env, WORKBOARD_DB: join(dir, "test.db") };
delete env.WORKBOARD_RUN_ID;
const cli = (...args) => JSON.parse(execFileSync(bin, args, { env, encoding: "utf8" }));
let server, browser;
try {
  const a = cli("project", "create", "프로젝트 A");
  const b = cli("project", "create", "프로젝트 B");
  server = spawn(bin, ["serve", "--port", "0"], { env, stdio: ["ignore", "pipe", "inherit"] });
  const [url] = await once(createInterface({ input: server.stdout }), "line");
  browser = await chromium.launch({ channel: process.env.WORKBOARD_BROWSER_CHANNEL });
  const page = await browser.newPage();
  await page.goto(url);
  const form = page.locator("#new-form");
  const selector = form.getByLabel("소속 프로젝트");
  for (const [filter, target] of [["", b], [a.id, a]]) {
    await page.locator("#project").selectOption(filter);
    await page.locator("#new-task").click();
    assert.equal(await selector.inputValue(), filter);
    if (!filter) {
      assert.equal(await selector.evaluate((s) => s.validity.valueMissing), true);
      await selector.selectOption(target.id);
    }
    const title = target.title + " 카드";
    await form.getByLabel("카드 제목").fill(title);
    await form.getByRole("button", { name: "카드 추가" }).click();
    const detail = page.locator("#detail");
    await detail.getByRole("heading", { name: title, exact: true }).waitFor();
    const id = await detail.locator("#card-id").innerText();
    assert.equal(cli("task", "show", id).project_id, target.id);
    await detail.getByRole("button", { name: "닫기", exact: true }).click();
    const row = page.getByRole("row").filter({ has: page.getByRole("rowheader", { name: target.title }) });
    await row.getByText(title, { exact: true }).waitFor();
    assert.equal(await page.locator("#project").inputValue(), filter);
    console.log(title + " 저장 및 행 표시 확인");
  }
} finally {
  await browser?.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    const stopped = once(server, "exit");
    server.kill();
    await stopped;
  }
  await rm(dir, { recursive: true, force: true });
}
