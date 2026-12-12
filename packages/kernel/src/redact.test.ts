/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { holdsSecret, redactText, redactValue } from "./redact";

describe("redact", () => {
  test("masks bearer, basic, url credentials, github, openai, jwt, and pem keys", () => {
    const sample = [
      "Authorization: Bearer abcdef1234567890.secretsecretsecret",
      "Basic dXNlcjpwYXNzMTIzNA==",
      "https://alice:supersecret@example.com/path",
      "ghp_1234567890abcdefghijkl",
      "github_pat_1234567890_abcdef123456",
      "sk-proj-1234567890abcdefghijkl",
      "sk-lf-1234567890abcdef",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
      "password=my-secret-value",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const out = redactText(sample);
    expect(out).not.toContain("secretsecretsecret");
    expect(out).not.toContain("dXNlcjpwYXNzMTIzNA==");
    expect(out).not.toContain("supersecret");
    expect(out).not.toContain("ghp_1234567890");
    expect(out).not.toContain("github_pat_");
    expect(out).not.toContain("sk-proj-");
    expect(out).not.toContain("sk-lf-");
    expect(out).not.toContain("SflKxwRJSMeKKF2");
    expect(out).not.toContain("my-secret-value");
    expect(out).not.toContain("MIIEowIBAAKCAQEA");
    expect(out).toContain("https://[redacted]@example.com/path");
  });

  test("masks secret keys inside nested objects without corrupting safe values", () => {
    const clean = redactValue({
      safe: "Prefer table driven tests",
      api_key: "plain-secret",
      nested: {
        authorization: "custom-val",
        count: 3,
        list: ["ok", "ghp_abcdefghijkl1234"],
      },
    });
    expect(clean.safe).toBe("Prefer table driven tests");
    expect(clean.api_key).toBe("[redacted]");
    expect(clean.nested.authorization).toBe("[redacted]");
    expect(clean.nested.count).toBe(3);
    expect(clean.nested.list).toEqual(["ok", "[redacted]"]);
  });

  test("keeps the GenAI attributes that name token kinds, which are not credentials", () => {
    const clean = redactValue({
      "gen_ai.token.type": "input",
      "gen_ai.token.modality": "text",
      "gen_ai.token": "plain-secret",
      "auth.token": "plain-secret",
    });
    expect(clean["gen_ai.token.type"]).toBe("input");
    expect(clean["gen_ai.token.modality"]).toBe("text");
    expect(clean["gen_ai.token"]).toBe("[redacted]");
    expect(clean["auth.token"]).toBe("[redacted]");
  });

  test("a record keeps its dates and big numbers, and its token counts are not secrets", () => {
    const at = new Date("2026-11-28T01:00:00Z");
    const clean = redactValue({
      time: at,
      cost: 12n,
      attributes: {
        "gen_ai.usage.input_tokens": "42",
        list: [{ password: "plain-secret", when: at }],
      },
    });
    expect(clean.time).toEqual(at);
    expect(clean.cost).toBe(12n);
    expect(clean.attributes["gen_ai.usage.input_tokens"]).toBe("42");
    expect(clean.attributes.list[0]).toEqual({
      password: "[redacted]",
      when: at,
    });
  });

  test("a secret key masks whatever it holds: list, map or number", () => {
    const clean = redactValue({
      authorization: ["Token abc123"],
      password: { value: "hunter2" },
      "app.secret": 123456,
      api_key: null,
    });
    expect(clean as Record<string, unknown>).toEqual({
      authorization: "[redacted]",
      password: "[redacted]",
      "app.secret": "[redacted]",
      api_key: null,
    });
  });

  test("a JSON string is masked field by field and stays JSON", () => {
    const messages = JSON.stringify([{ role: "user", arguments: { password: "hunter2", path: "a.ts" } }]);
    expect(JSON.parse(redactText(messages))).toEqual([
      { role: "user", arguments: { password: "[redacted]", path: "a.ts" } },
    ]);
    // Nothing to mask: the text is left exactly as it was.
    expect(redactText('{ "a": 1.50 }')).toBe('{ "a": 1.50 }');
    // Cut off in the middle, so not parseable: the quoted key is still seen.
    expect(redactText('{"password":"hunter2')).not.toContain("hunter2");
  });

  test("JSON too deep to be checked is masked whole, not let through or thrown", () => {
    const deep = "[".repeat(100_000) + "]".repeat(100_000);
    expect(redactText(deep)).toBe("[redacted]");
  });

  test("a key named __proto__ is a key, and does not switch the mask off", () => {
    const clean = redactValue(JSON.parse('{"__proto__":{"a":1},"password":"hunter2"}'));
    expect(JSON.stringify(clean)).toBe('{"__proto__":{"a":1},"password":"[redacted]"}');
    expect(redactText('{"__proto__":{"password":"hunter2"}}')).toBe('{"__proto__":{"password":"[redacted]"}}');
  });

  test("rewriting a JSON string to mask it leaves every number as it was written", () => {
    expect(redactText('{"password":"x","big":9007199254740993,"f":1.50,"e":1e400}')).toBe(
      '{"password":"[redacted]","big":9007199254740993,"f":1.50,"e":1e400}',
    );
  });

  test("a repeated key in a JSON string does not hide the first value", () => {
    expect(redactText('{"password":"hunter2","password":""}')).not.toContain("hunter2");
    expect(redactText('{"a":"ghp_abcdefghijkl1234","a":"x"}')).not.toContain("ghp_");
  });

  test("long text takes time in proportion to its length, whatever is in it", () => {
    const n = 200_000;
    const inputs = [
      "x".repeat(n),
      "a.".repeat(n / 2),
      `a://${"b".repeat(n)}`,
      "eyJ-".repeat(n / 4),
      "sk-".repeat(n / 3),
      "-----BEGIN PRIVATE KEY-----".repeat(n / 27),
      "Bearer ".repeat(n / 7),
      `password${" ".repeat(n)}`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactText(input);
      expect([input.slice(0, 8), performance.now() - started < 500]).toEqual([input.slice(0, 8), true]);
    }
  }, 60_000);

  test("a private key cut off before its end is masked to the end", () => {
    const cut = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA";
    expect(redactText(`key: ${cut}`)).toBe("key: [redacted]");
  });

  test("holding a secret is not the same as being rewritten", () => {
    for (const clean of ['{"city":"S\\u00e3o Paulo"}', '{ "password": "" }', '{"password":"[redacted]"}', "plain text"])
      expect([clean, holdsSecret(clean)]).toEqual([clean, false]);
    for (const secret of [
      '{"authorization":"abc"}',
      '{"password":"hunter2","password":""}',
      '{"a":"ghp_abcdefghijkl1234","a":"x"}',
      "password\u2028: hunter2",
      "token ghp_abcdefghijkl1234",
    ])
      expect([secret, holdsSecret(secret)]).toEqual([secret, true]);
  });

  test("a run full of tokens is masked in one pass", () => {
    const part = "eyJaaaaaaaaaaaa";
    const token = `${part}.${part}.${"s".repeat(12)}`;
    expect(redactText(`${token}.${token}.tail`)).toBe("[redacted].[redacted].tail");
    const many = `${token}.`.repeat(400_000);
    const started = performance.now();
    expect(redactText(many).includes("eyJ")).toBe(false);
    // Linear work finishes in about a second; a quadratic one would take minutes. The margin is for a loaded runner.
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 60_000);
});
