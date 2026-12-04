// Paseo can append its structured final after a Markdown separator.
export function readResult(message, mode, subjectId) {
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
  if (value?.run_id !== subjectId) return null;
  const text = (s) => typeof s === "string" && s.trim().length > 0;
  if (mode === "batch") {
    return ["accept", "reject"].includes(value.decision) && text(value.note)
      ? value
      : null;
  }
  return text(value.result) &&
    text(value.evidence) &&
    Array.isArray(value.links) &&
    value.links.every(text)
    ? value
    : null;
}
