import { describe, expect, it } from "vitest";
import { ALERT_RULE_FIELDS, DEFAULT_ALERT_RULES, validateAlertRules } from "./rules";

// docs/alerts.md section 7.1: every rule is a whole number of at least 1,
// except missed heartbeats, which must be at least 2.
describe("validateAlertRules", () => {
  it("accepts each rule's minimum, and the defaults", () => {
    expect(validateAlertRules(DEFAULT_ALERT_RULES)).toEqual({ ok: true, rules: DEFAULT_ALERT_RULES });

    const minimums = Object.fromEntries(ALERT_RULE_FIELDS.map(({ key, min }) => [key, min]));
    expect(minimums).toEqual({
      crashLoopCount: 1,
      crashLoopWindowMinutes: 1,
      missedHeartbeats: 2,
      highUsageMinutes: 1,
    });
    expect(validateAlertRules(minimums)).toEqual({ ok: true, rules: minimums });
  });

  it.each([
    ["a fraction", 2.5],
    ["text", "5"],
    ["empty", null],
    ["missing", undefined],
    ["not a number", NaN],
  ])("rejects %s as not a whole number", (_, value) => {
    for (const { key } of ALERT_RULE_FIELDS) {
      const result = validateAlertRules({ ...DEFAULT_ALERT_RULES, [key]: value });
      expect(result).toEqual({ ok: false, errors: { [key]: "Must be a whole number." } });
    }
  });

  it.each([-1, 0, 1])("rejects %i when it is below the rule's minimum", (value) => {
    for (const { key, min } of ALERT_RULE_FIELDS.filter(({ min }) => value < min)) {
      const result = validateAlertRules({ ...DEFAULT_ALERT_RULES, [key]: value });
      expect(result).toEqual({ ok: false, errors: { [key]: `Must be at least ${min}.` } });
    }
  });

  // At 1, H1 would flap: the agent's heartbeats arrive just over one interval apart.
  it("rejects 1 missed heartbeat", () => {
    const result = validateAlertRules({ ...DEFAULT_ALERT_RULES, missedHeartbeats: 1 });
    expect(result).toEqual({ ok: false, errors: { missedHeartbeats: "Must be at least 2." } });
  });
});
