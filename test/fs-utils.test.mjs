import assert from "node:assert/strict";
import test from "node:test";
import { dedupeSlug, slugify } from "../dist/fs-utils.js";

test("slugify preserves naming semantics for separator runs and long input", () => {
  assert.equal(slugify(" --- Hello / WORLD ___ "), "hello-world");
  assert.equal(slugify("---"), "item");
  assert.equal(slugify("", "fallback"), "fallback");
  assert.equal(slugify("a".repeat(100)), "a".repeat(64));
  assert.equal(slugify(`a${"-".repeat(1_000_000)}b`), "a-b");
  assert.equal(slugify("-".repeat(1_000_000)), "item");
});
test("dedupeSlug suffixes collisions and stays within the slug length cap", () => {
  const used = new Set();
  assert.equal(dedupeSlug("eval-case", used), "eval-case");
  assert.equal(dedupeSlug("eval-case", used), "eval-case-2");
  assert.equal(dedupeSlug("eval-case", used), "eval-case-3");
  assert.equal(dedupeSlug("other", used), "other");
  const long = "a".repeat(64);
  assert.equal(dedupeSlug(long, used), long);
  const suffixed = dedupeSlug(long, used);
  assert.equal(suffixed.length, 64);
  assert.ok(suffixed.endsWith("-2"));
});
