import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { rpc } from "./shared/board";

// Only the installed command receives board data, as JSON on stdin.
async function call(input: RpcInput<typeof rpc>) {
  const child = spawn(join(homedir(), ".local", "bin", "workboard"), ["rpc"], {
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 30000,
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
  return () => {};
}
