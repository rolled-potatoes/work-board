import type { PluginServerContext } from "@getpaseo/plugin/server";

const interval = 10_000;

export function watchQuestions(read: () => Promise<string[]>,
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
      const ids = new Set(await read());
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
