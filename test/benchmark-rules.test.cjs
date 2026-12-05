"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), Rules = require("../examples/ai-model-benchmark/app/benchmark-rules.js");
test("JSON object rules reject Markdown fences, prose, arrays and primitives rather than giving false perfect scores", () => {
  const rules = Rules.validateAssertions([{ path: "status", operator: "equals", expected: "ok", weight: 100 }], "json");
  assert.equal(Rules.scoreCustomResponse('{"status":"ok"}', "json", rules), 100);
  for (const value of ['```json\n{"status":"ok"}\n```', '答案是 {"status":"ok"}', '[{"status":"ok"}]', 'true', 'null']) assert.equal(Rules.scoreCustomResponse(value, "json", rules), 0);
});
test("numeric rules never treat missing, null, blank, booleans or containers as zero", () => {
  const rules = Rules.validateAssertions([{ path: "count", operator: "numberEquals", expected: 0, weight: 100 }], "json");
  for (const value of ['{}', '{"count":null}', '{"count":""}', '{"count":false}', '{"count":[]}', '{"count":{}}']) assert.equal(Rules.scoreCustomResponse(value, "json", rules), 0);
  assert.equal(Rules.scoreCustomResponse('{"count":0}', "json", rules), 100); assert.equal(Rules.scoreCustomResponse('{"count":"0"}', "json", rules), 100);
  for (const expected of [null, "", false, []]) assert.throws(() => Rules.validateAssertions([{ path: "count", operator: "numberEquals", expected, weight: 100 }], "json"));
});
test("nested and text assertions respect own properties, weights and supported operations without running code", () => {
  assert.equal(Rules.valueAtPath({}, "constructor", "").exists, false);
  const rules = Rules.validateAssertions([{ path: "$text", operator: "equals", expected: "OK", weight: 100 }], "text"); assert.equal(Rules.scoreCustomResponse(" OK ", "text", rules), 100);
  const nested = Rules.validateAssertions([{ path: "item.name", operator: "oneOf", expected: ["甲", "乙"], weight: 50 }, { path: "tags", operator: "includesAll", expected: ["a", "b"], weight: 50 }], "json");
  assert.equal(Rules.scoreCustomResponse('{"item":{"name":"甲"},"tags":["a","b"]}', "json", nested), 100); assert.equal(Rules.scoreCustomResponse('{"item":{"name":"甲"},"tags":["a"]}', "json", nested), 50);
  assert.throws(() => Rules.validateAssertions([{ path: "$text", operator: "eval", expected: "code", weight: 100 }], "text"));
});
