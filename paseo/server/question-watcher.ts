import type { PluginServerContext } from "@getpaseo/plugin/server";
import { isPendingQuestion, type Decision } from "../shared/decision-inbox.ts";

const interval = 10_000;

export function watchQuestions(read: () => Promise<Pick<Decision, "id" | "answer" | "context">[]>,
  notifications: PluginServerContext["notifications"]) {
  const seen = new Set<string>();
  let baseline = true;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let nextPoll = 0;

  async function poll() {
    try {
      // A suspended daemon resumes with a baseline, even if the database is healthy.
      const resumed = Date.now() - nextPoll > interval;
      const questions = await read();
      const ids = new Set(questions.filter(isPendingQuestion).map(item => item.id));
      if (stopped) return;
      const fresh = [];
      for (const id of ids) {
        if (!seen.has(id)) fresh.push(id);
        seen.add(id);
      }
      const announce = !baseline && !resumed && fresh.length > 0;
      baseline = false;
      if (announce) {
        try {
          const result = await notifications.send({
            title: "내 결정에 새 질문이 있습니다",
            body: "새 질문 " + fresh.length + "건",
            open: { type: "screen", screenId: "decisions" },
          });
          console.info("Workboard question notification", result.status,
            result.status === "sent" ? result.notificationId : "");
        } catch {
          console.warn("Workboard question notification: delivery status unknown");
        }
      }
    } catch {
      baseline = true;
    } finally {
      if (!stopped) {
        nextPoll = Date.now() + interval;
        timer = setTimeout(poll, interval);
      }
    }
  }
  void poll();
  return () => { stopped = true; clearTimeout(timer); };
}
