import assert from "node:assert/strict";
import { test } from "node:test";
import { fontScales, fontSizeSettings, scaledText } from "../paseo/shared/font-size.ts";

test("100%에서는 원래 글자 스타일을 바꾸지 않는다", () => {
  assert.equal(scaledText({ fontSize: 12, lineHeight: 17 }, 1), undefined);
});

test("글자와 줄 간격을 같은 비율로 키운다", () => {
  assert.deepEqual(scaledText({ fontSize: 12, lineHeight: 18 }, 1.5), { fontSize: 18, lineHeight: 27 });
});

test("크기를 지정하지 않은 글자도 기본 크기를 기준으로 키운다", () => {
  assert.deepEqual(scaledText(undefined, 1.5), { fontSize: 21 });
});

test("저장된 값이 없거나 지원하지 않는 값이면 100%를 쓴다", () => {
  for (const value of [{}, { scale: 9 }, { scale: "크게" }]) assert.deepEqual(fontSizeSettings.schema.parse(value), { scale: 1 });
  for (const scale of fontScales) assert.deepEqual(fontSizeSettings.schema.parse({ scale }), { scale });
});
