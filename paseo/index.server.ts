import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { watchQuestions } from "./server/question-watcher";
import { folderResult, pickFolder, rpc, userDecision } from "./shared/board";

type CallInput = RpcInput<typeof rpc> | { op: "folder.pick"; args: RpcInput<typeof pickFolder> };
const WORKBOARD_BIN = join(homedir(), ".local", "bin", "workboard");
// Slow host or interactive commands stay on one-shot processes so they never block fast DB reads.
const ONE_SHOT_OPS = new Set(["folder.pick", "board.modelCatalog", "board.editModels"]);

// Only the installed command receives board data, as JSON on stdin.
async function callOnce(input: CallInput) {
  const child = spawn(WORKBOARD_BIN, ["rpc"], {
    stdio: ["pipe", "pipe", "pipe"],
    timeout: input.op === "folder.pick" ? 0 : 30000,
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

function createRpcStream() {
  let child: ChildProcessWithoutNullStreams | null = null;
  let buffer = "";
  let stderr = "";
  let startupError = "";
  let seq = 0;
  let closed = false;
  const pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  function reset(error?: Error) {
    const active = child;
    child = null;
    buffer = "";
    const reason = error ?? new Error(startupError || stderr.trim() || "workboard 명령을 확인하세요.");
    stderr = "";
    startupError = "";
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    if (active && active.exitCode === null && !active.killed) active.kill();
  }

  function ensureChild() {
    if (child) return child;
    const proc = spawn(WORKBOARD_BIN, ["rpc", "--stream"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    stderr = "";
    startupError = "";
    buffer = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          try {
            const msg = JSON.parse(line) as { id?: number | null; result?: unknown; error?: { message?: string } };
            if (typeof msg.id === "number") {
              const entry = pending.get(msg.id);
              if (entry) {
                pending.delete(msg.id);
                clearTimeout(entry.timer);
                if (msg.error) entry.reject(new Error(msg.error.message || "workboard 명령을 확인하세요."));
                else entry.resolve(msg.result);
              }
            } else if (msg.error?.message) {
              startupError = msg.error.message;
            }
          } catch (parseError) {
            reset(parseError instanceof Error ? parseError : new Error(String(parseError)));
            return;
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    proc.stdin.on("error", (err) => {
      if (child === proc) reset(err);
    });
    proc.once("error", (err) => {
      if (child === proc) reset(err);
    });
    proc.once("close", (code) => {
      if (child === proc) {
        const message = startupError || stderr.trim() || `workboard 명령 종료 (${code ?? "unknown"})`;
        reset(new Error(message));
      }
    });
    return proc;
  }

  return {
    call(input: RpcInput<typeof rpc>) {
      if (closed) return Promise.reject(new Error("플러그인 서버가 종료되었습니다."));
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const proc = ensureChild();
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("workboard 응답 시간이 초과되었습니다."));
          if (child === proc) reset(new Error("workboard 응답 시간이 초과되었습니다."));
        }, 30000);
        pending.set(id, { resolve, reject, timer });
        try {
          proc.stdin.write(JSON.stringify({ id, ...input }) + "\n");
        } catch (writeError) {
          pending.delete(id);
          clearTimeout(timer);
          const error = writeError instanceof Error ? writeError : new Error(String(writeError));
          reject(error);
          if (child === proc) reset(error);
        }
      });
    },
    dispose() {
      closed = true;
      reset(new Error("플러그인 서버가 종료되었습니다."));
    },
  };
}

export default function contribute(server: PluginServerContext) {
  const stream = createRpcStream();
  const call = (input: CallInput) =>
    ONE_SHOT_OPS.has(input.op) ? callOnce(input) : stream.call(input as RpcInput<typeof rpc>);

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
    const rows = await call({ op: "decision.list", args: {} });
    return userDecision.pick({ id: true, answer: true, context: true }).array().parse(rows);
  }, server.notifications);
  return () => { stop(); selections.clear(); stream.dispose(); };
}
