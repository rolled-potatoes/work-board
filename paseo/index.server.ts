import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { watchQuestions } from "./server/question-watcher";
import { folderResult, pickFolder, rpc, userDecision } from "./shared/board";

// Only the installed command receives board data, as JSON on stdin.
async function call(input: RpcInput<typeof rpc> | { op: "folder.pick"; args: RpcInput<typeof pickFolder> }) {
  const child = spawn(join(homedir(), ".local", "bin", "workboard"), ["rpc"], {
    stdio: ["pipe", "pipe", "pipe"],
    timeout: (input.op === "folder.pick" || input.op === "task.cleanup") ? 0 : 30000,
  });
  let out = "",
    err = "";
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      err += chunk;
    });
    child.stdin.on("error", reject);
    child.once("close", (code) => {
      if (code === 0) return resolve();
      let message = err || "workboard 명령을 확인하세요.";
      try {
        message = JSON.parse(out).error.message;
      } catch {
        /* command startup failed */
      }
      reject(new Error(message));
    });
    child.stdin.end(JSON.stringify(input));
  });
  return JSON.parse(out);
}

export default function contribute(server: PluginServerContext) {
  server.handle(rpc, call);
  // The system panel can stay open longer than one Paseo RPC.
  type Selection = { paths?: string[]; error?: string };
  const selections = new Map<string, Selection>();
  server.handle(pickFolder, async (args) => {
    const id = randomUUID();
    const state: Selection = {};
    selections.set(id, state);
    void call({ op: "folder.pick", args })
      .then((paths) => { state.paths = paths; })
      .catch((error) => { state.error = String(error); })
      .finally(() => setTimeout(() => selections.delete(id), 60000).unref());
    return id;
  });
  server.handle(folderResult, async ({ id }) => {
    const state = selections.get(id);
    if (!state) throw new Error("폴더 선택이 만료되었습니다. 다시 선택하세요.");
    if (state.error) throw new Error(state.error);
    return state.paths ?? null;
  });
  const stop = watchQuestions(async () => {
    const items = userDecision.pick({ id: true, answer: true }).array().parse(await call({ op: "decision.list", args: {} }));
    return items.filter(item => item.answer === null).map(item => item.id);
  }, server.notifications);
  return () => { stop(); selections.clear(); };
}
