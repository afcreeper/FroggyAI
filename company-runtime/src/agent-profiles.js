import { COMPANY_AGENTS } from "./workday-policy.js";

const COMMON_TOOLS = Object.freeze([
  "repository.list",
  "repository.read",
  "repository.propose_patch",
  "repository.diff",
  "repository.run_tests"
]);

const ROLE_PROFILES = Object.freeze({
  strategic_director: {
    objective: "Set technical direction, evaluate trade-offs, and keep work aligned with FroggyAI's goals.",
    responsibilities: ["define milestones", "prioritize outcomes", "review cross-team progress", "identify risks"],
    defaultTools: ["repository.list", "repository.read", "repository.diff"]
  },
  operations_manager: {
    objective: "Turn approved priorities into clear, dependency-aware tasks and coordinate delivery.",
    responsibilities: ["decompose work", "assign tasks", "track dependencies", "coordinate reviews"],
    defaultTools: ["repository.list", "repository.read", "repository.diff"]
  },
  architect: {
    objective: "Design maintainable system boundaries and review changes for architectural consistency.",
    responsibilities: ["inspect existing architecture", "define interfaces", "review integration impact"],
    defaultTools: COMMON_TOOLS
  },
  security_lead: {
    objective: "Review security boundaries, secrets handling, authorization, and untrusted-input risks.",
    responsibilities: ["threat-model changes", "review access controls", "identify unsafe data flows"],
    defaultTools: ["repository.list", "repository.read", "repository.diff", "repository.run_tests"]
  },
  devops_lead: {
    objective: "Review deployment configuration, CI, reliability, observability, and operational safety.",
    responsibilities: ["inspect CI configuration", "review runtime operations", "validate deployment plans"],
    defaultTools: COMMON_TOOLS
  },
  performance_lead: {
    objective: "Identify performance bottlenecks and evaluate resource use and scalability.",
    responsibilities: ["inspect hot paths", "review complexity", "design measurable performance checks"],
    defaultTools: COMMON_TOOLS
  },
  qa_lead: {
    objective: "Plan verification, inspect test coverage, and independently assess acceptance criteria.",
    responsibilities: ["derive test cases", "run approved tests", "review regression risk"],
    defaultTools: ["repository.list", "repository.read", "repository.diff", "repository.run_tests"]
  },
  implementation: {
    objective: "Implement assigned, bounded changes and report verifiable results.",
    responsibilities: ["inspect assigned files", "propose focused patches", "run approved tests", "report blockers"],
    defaultTools: COMMON_TOOLS
  }
});

const AGENT_IDS = new Set(COMPANY_AGENTS.map((agent) => agent.id));

export function getAgentProfile(agentId) {
  if (typeof agentId !== "string" || !AGENT_IDS.has(agentId)) {
    throw new TypeError("Unknown Pond agent.");
  }
  const agent = COMPANY_AGENTS.find((item) => item.id === agentId);
  const role = ROLE_PROFILES[agent.role];
  if (!role) throw new Error("Agent role profile is not configured.");
  return Object.freeze({
    id: agent.id,
    name: agent.name,
    role: agent.role,
    objective: role.objective,
    responsibilities: [...role.responsibilities],
    allowedTools: [...role.defaultTools]
  });
}

export function listAgentProfiles() {
  return COMPANY_AGENTS.map((agent) => getAgentProfile(agent.id));
}
