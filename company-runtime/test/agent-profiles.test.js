import test from "node:test";
import assert from "node:assert/strict";
import { getAgentProfile, listAgentProfiles } from "../src/agent-profiles.js";

test("defines exactly fifteen Pond execution agents", () => {
  const profiles = listAgentProfiles();
  assert.equal(profiles.length, 15);
  assert.equal(new Set(profiles.map((profile) => profile.id)).size, 15);
});

test("maps management and senior agents to their intended responsibilities", () => {
  assert.equal(getAgentProfile("M1").name, "Arthur");
  assert.equal(getAgentProfile("M1").role, "strategic_director");
  assert.equal(getAgentProfile("M2").name, "Elena");
  assert.equal(getAgentProfile("S1").role, "architect");
  assert.equal(getAgentProfile("S2").role, "security_lead");
  assert.equal(getAgentProfile("S3").role, "devops_lead");
  assert.equal(getAgentProfile("S4").role, "performance_lead");
  assert.equal(getAgentProfile("S5").role, "qa_lead");
});

test("implementation agents receive bounded implementation responsibilities", () => {
  for (const id of ["J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"]) {
    const profile = getAgentProfile(id);
    assert.equal(profile.role, "implementation");
    assert.ok(profile.allowedTools.includes("repository.propose_patch"));
    assert.ok(profile.allowedTools.includes("repository.run_tests"));
  }
});

test("security and QA profiles cannot propose patches", () => {
  for (const id of ["S2", "S5"]) {
    const profile = getAgentProfile(id);
    assert.equal(profile.allowedTools.includes("repository.propose_patch"), false);
  }
});

test("rejects unknown agent IDs", () => {
  assert.throws(() => getAgentProfile("Iris"), /Unknown Pond agent/);
  assert.throws(() => getAgentProfile("J9"), /Unknown Pond agent/);
});
