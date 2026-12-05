(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(); else root.BenchmarkRules = factory();
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const operators = new Set(["equals", "numberEquals", "contains", "includesAll", "oneOf", "exists"]);
  const numeric = value => (typeof value === "number" || typeof value === "string" && value.trim() !== "") && Number.isFinite(Number(value));
  const boundedScore = value => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  function parseJson(text) {
    try { const value = JSON.parse(String(text || "").trim()); return value && typeof value === "object" && !Array.isArray(value) ? value : null; } catch { return null; }
  }
  function validateAssertions(input, responseFormat) {
    let assertions = input;
    if (!["text", "json"].includes(responseFormat)) throw Error("回答格式必须是text或json");
    if (typeof input === "string") { try { assertions = JSON.parse(input); } catch { throw Error("评分断言不是有效JSON"); } }
    if (!Array.isArray(assertions) || assertions.length < 1 || assertions.length > 12) throw Error("评分断言必须包含1–12项");
    const result = assertions.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw Error(`第${index + 1}条断言必须是对象`);
      const path = String(item.path || "").trim(), operator = String(item.operator || "").trim(), weight = Number(item.weight);
      if (path !== "$text" && !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/.test(path)) throw Error("断言路径无效");
      if (responseFormat === "text" && path !== "$text") throw Error("纯文本题只能使用$text路径");
      if (!operators.has(operator)) throw Error("断言操作符不受支持");
      if (!Number.isInteger(weight) || weight < 1 || weight > 100) throw Error("断言权重必须是1–100的整数");
      if (operator !== "exists" && !own(item, "expected")) throw Error("断言缺少expected");
      if (["includesAll", "oneOf"].includes(operator) && (!Array.isArray(item.expected) || item.expected.length < 1 || item.expected.length > 20)) throw Error("断言expected必须是1–20项数组");
      if (operator === "numberEquals" && !numeric(item.expected)) throw Error("数值断言的expected必须是有效数字");
      if (JSON.stringify(item.expected ?? null).length > 2000) throw Error("断言expected过长");
      return { path, operator, ...(operator === "exists" ? {} : { expected: item.expected }), weight };
    });
    if (result.reduce((sum, item) => sum + item.weight, 0) !== 100) throw Error("所有评分断言的权重之和必须等于100");
    return result;
  }
  function valueAtPath(root, path, rawText) {
    if (path === "$text") return { exists: true, value: String(rawText || "").trim() };
    let value = root;
    for (const segment of path.split(".")) { if (!value || typeof value !== "object" || !own(value, segment)) return { exists: false }; value = value[segment]; }
    return { exists: true, value };
  }
  function assertionMatches(assertion, root, rawText) {
    const actual = valueAtPath(root, assertion.path, rawText), expected = assertion.expected;
    if (assertion.operator === "exists") return actual.exists && actual.value !== null;
    if (!actual.exists) return false;
    if (assertion.operator === "equals") return typeof actual.value === "string" && typeof expected === "string" ? actual.value.trim() === expected.trim() : JSON.stringify(actual.value) === JSON.stringify(expected);
    if (assertion.operator === "numberEquals") return numeric(actual.value) && numeric(expected) && Number(actual.value) === Number(expected);
    if (assertion.operator === "contains") return typeof actual.value === "string" ? actual.value.includes(String(expected)) : Array.isArray(actual.value) && actual.value.some(value => JSON.stringify(value) === JSON.stringify(expected));
    if (assertion.operator === "includesAll") return Array.isArray(actual.value) ? expected.every(value => actual.value.some(item => JSON.stringify(item) === JSON.stringify(value))) : typeof actual.value === "string" && expected.every(value => actual.value.includes(String(value)));
    if (assertion.operator === "oneOf") return expected.some(value => JSON.stringify(value) === JSON.stringify(actual.value));
    return false;
  }
  function scoreCustomResponse(text, format, assertions) { const root = format === "json" ? parseJson(text) : null; if (format === "json" && !root) return 0; return boundedScore(assertions.reduce((score, item) => score + (assertionMatches(item, root, text) ? item.weight : 0), 0)); }
  return { parseJson, validateAssertions, valueAtPath, assertionMatches, scoreCustomResponse, boundedScore };
});
