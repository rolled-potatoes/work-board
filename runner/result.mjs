const text = (s) => typeof s === "string" && s.trim().length > 0;

// Workers often list evidence per acceptance condition. Keep the items in order.
function joined(value) {
  if (text(value)) return value;
  if (Array.isArray(value) && value.length > 0 && value.every(text)) return value.join("\n");
  return null;
}

function problems(value, mode) {
  if (mode === "batch") {
    return [
      !["accept", "reject"].includes(value.decision) && "decision은 accept 또는 reject여야 합니다.",
      !text(value.note) && "note는 비어 있지 않은 문자열이어야 합니다.",
    ].filter(Boolean);
  }
  return [
    !text(value.result) && "result는 비어 있지 않은 문자열이어야 합니다.",
    joined(value.evidence) === null && "evidence는 비어 있지 않은 문자열이어야 합니다.",
    !(Array.isArray(value.links) && value.links.every(text)) && "links는 문자열 배열이어야 합니다.",
  ].filter(Boolean);
}

// Paseo can append its structured final after a Markdown separator.
// Returns null when the message holds no final for this run, so the worker keeps waiting.
// Returns { problem } when the final names this run but its fields are invalid.
export function inspectResult(message, mode, subjectId) {
  if (typeof message !== "string") return null;
  const parts = message.replaceAll("\r\n", "\n").split(/^---[ \t]*$/m);
  let json = parts.at(-1).trim();
  const fence = /^```(?:json)?[ \t]*\n([\s\S]+?)\n```$/i.exec(json);
  if (fence) json = fence[1].trim();
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || value.run_id !== subjectId) return null;
  const found = problems(value, mode);
  if (found.length) return { problem: found.join(" ") };
  return { value: mode === "batch" ? value : { ...value, evidence: joined(value.evidence) } };
}

export function readResult(message, mode, subjectId) {
  return inspectResult(message, mode, subjectId)?.value ?? null;
}
