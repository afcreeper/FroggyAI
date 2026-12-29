// Granular GitHub Plugin permission catalog, defaults, agent profiles, and policy resolver.
// Every individual GitHub action has its own independent Allow / Deny setting. Legacy Ask values auto-allow.

export const VALID_DECISIONS = new Set(["allow", "ask", "deny"]);
export const VALID_SCOPES = new Set(["default", "agent", "repo", "agent_repo"]);

export const PERMISSION_CATEGORIES = [
  { id: "repository", label: "Repository", description: "Discovery, metadata, files, and repository lifecycle." },
  { id: "code", label: "Code", description: "Source code search, reading, history, and file edits." },
  { id: "branch", label: "Branches", description: "Branch listing, comparison, creation, pushing, and deletion." },
  { id: "commit", label: "Commits", description: "Commit history, diffs, creation, and reverts." },
  { id: "pull_request", label: "Pull Requests", description: "Inspecting, creating, reviewing, merging, and closing PRs." },
  { id: "issue", label: "Issues", description: "Viewing, creating, editing, commenting, and labeling issues." },
  { id: "admin", label: "Repository Administration", description: "Settings, collaborators, webhooks, secrets, and visibility." },
];

// Complete 53-action catalog matching FroggyAI's granular permission specification.
// `requiredGithubPerm` maps each action to the minimum GitHub App repository permission
// required; plugin permissions can restrict further but never exceed GitHub App grants.
export const GITHUB_ACTIONS = [
  // Repository (10)
  { id: "repo.list", category: "repository", name: "View repositories", description: "List repositories accessible to this GitHub App installation.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { metadata: "read" } },
  { id: "repo.view_metadata", category: "repository", name: "View repository metadata", description: "Read repository description, topics, default branch, and stats.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { metadata: "read" } },
  { id: "repo.list_contents", category: "repository", name: "List repository contents", description: "Browse directories and file listings inside a repository.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "repo.read_files", category: "repository", name: "Read files", description: "Read file contents from a repository.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "repo.download_files", category: "repository", name: "Download files", description: "Download raw files or archive links from a repository.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "repo.search", category: "repository", name: "Search repositories", description: "Search accessible repositories by name or topic.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { metadata: "read" } },
  { id: "repo.create", category: "repository", name: "Create repositories", description: "Create new GitHub repositories.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { administration: "write" } },
  { id: "repo.fork", category: "repository", name: "Fork repositories", description: "Fork a repository into the connected account or organization.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { contents: "write" } },
  { id: "repo.archive", category: "repository", name: "Archive repositories", description: "Archive a repository (makes it read-only).", risk: "destructive", defaultDecision: "deny", requiredGithubPerm: { administration: "write" } },
  { id: "repo.delete", category: "repository", name: "Delete repositories", description: "Permanently delete a repository and its history.", risk: "destructive", defaultDecision: "deny", requiredGithubPerm: { administration: "write" } },

  // Code (7)
  { id: "code.search", category: "code", name: "Search code", description: "Search code symbols, paths, and text across repositories.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "code.read", category: "code", name: "Read source code", description: "Read source code files for inspection and analysis.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "code.view_history", category: "code", name: "View file history", description: "View commit history for a specific file path.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "code.create_file", category: "code", name: "Create files", description: "Create new files in a repository branch.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { contents: "write" } },
  { id: "code.edit_file", category: "code", name: "Edit files", description: "Modify existing file contents in a repository branch.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { contents: "write" } },
  { id: "code.delete_file", category: "code", name: "Delete files", description: "Delete files from a repository branch.", risk: "destructive", defaultDecision: "deny", requiredGithubPerm: { contents: "write" } },
  { id: "code.rename_file", category: "code", name: "Rename files", description: "Move or rename files inside a repository branch.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { contents: "write" } },

  // Branches (6)
  { id: "branch.list", category: "branch", name: "List branches", description: "List branches in a repository.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "branch.view", category: "branch", name: "View branch details", description: "Read branch HEAD commit and protection status.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "branch.compare", category: "branch", name: "Compare branches", description: "Compare commits and diffs between two branches or refs.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "branch.create", category: "branch", name: "Create branches", description: "Create a new branch from an existing ref.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { contents: "write" } },
  { id: "branch.delete", category: "branch", name: "Delete branches", description: "Delete an existing branch from a repository.", risk: "destructive", defaultDecision: "deny", requiredGithubPerm: { contents: "write" } },
  { id: "branch.push", category: "branch", name: "Push to branches", description: "Update branch refs with new commits.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { contents: "write" } },

  // Commits (5)
  { id: "commit.view", category: "commit", name: "View commits", description: "Inspect a single commit's metadata and changed files.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "commit.view_history", category: "commit", name: "View commit history", description: "List recent commits on a branch or repository.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "commit.view_diff", category: "commit", name: "View diffs", description: "Read unified patch diffs for commits.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { contents: "read" } },
  { id: "commit.create", category: "commit", name: "Create commits", description: "Create a new commit on a branch.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { contents: "write" } },
  { id: "commit.revert", category: "commit", name: "Revert commits", description: "Create a commit reverting a previous commit.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { contents: "write" } },

  // Pull Requests (10)
  { id: "pr.list", category: "pull_request", name: "View pull requests", description: "List pull requests in a repository.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "read" } },
  { id: "pr.view", category: "pull_request", name: "View pull request details", description: "Read pull request title, body, checks, and status.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "read" } },
  { id: "pr.view_diff", category: "pull_request", name: "View pull request diffs", description: "Inspect changed files and diffs in a pull request.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "read" } },
  { id: "pr.create", category: "pull_request", name: "Create pull requests", description: "Open a new pull request between branches.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "write" } },
  { id: "pr.edit", category: "pull_request", name: "Edit pull requests", description: "Update pull request title, body, or base branch.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "write" } },
  { id: "pr.comment", category: "pull_request", name: "Add review comments", description: "Post review or discussion comments on a pull request.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "write" } },
  { id: "pr.approve", category: "pull_request", name: "Approve pull requests", description: "Submit an approving review on a pull request.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "write" } },
  { id: "pr.request_changes", category: "pull_request", name: "Request changes", description: "Submit a request-changes review on a pull request.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "write" } },
  { id: "pr.merge", category: "pull_request", name: "Merge pull requests", description: "Merge a pull request into its target branch.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "write", contents: "write" } },
  { id: "pr.close", category: "pull_request", name: "Close pull requests", description: "Close a pull request without merging.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { pull_requests: "write" } },

  // Issues (8)
  { id: "issue.list", category: "issue", name: "View issues", description: "List and read issues and comments in a repository.", risk: "read", defaultDecision: "allow", requiredGithubPerm: { issues: "read" } },
  { id: "issue.create", category: "issue", name: "Create issues", description: "Open a new issue in a repository.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { issues: "write" } },
  { id: "issue.edit", category: "issue", name: "Edit issues", description: "Edit an issue's title or description.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { issues: "write" } },
  { id: "issue.close", category: "issue", name: "Close issues", description: "Close an open issue.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { issues: "write" } },
  { id: "issue.reopen", category: "issue", name: "Reopen issues", description: "Reopen a closed issue.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { issues: "write" } },
  { id: "issue.comment", category: "issue", name: "Add comments", description: "Add a comment to an issue.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { issues: "write" } },
  { id: "issue.add_labels", category: "issue", name: "Add labels", description: "Attach labels to an issue.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { issues: "write" } },
  { id: "issue.remove_labels", category: "issue", name: "Remove labels", description: "Remove labels from an issue.", risk: "write", defaultDecision: "allow", requiredGithubPerm: { issues: "write" } },

  // Repository Administration (7)
  { id: "admin.view_settings", category: "admin", name: "View repository settings", description: "Read repository configuration settings.", risk: "admin", defaultDecision: "deny", requiredGithubPerm: { administration: "read" } },
  { id: "admin.edit_settings", category: "admin", name: "Edit repository settings", description: "Modify repository configuration settings.", risk: "admin", defaultDecision: "deny", requiredGithubPerm: { administration: "write" } },
  { id: "admin.manage_collaborators", category: "admin", name: "Manage collaborators", description: "Add, update, or remove repository collaborators.", risk: "admin", defaultDecision: "deny", requiredGithubPerm: { administration: "write" } },
  { id: "admin.manage_webhooks", category: "admin", name: "Manage webhooks", description: "Create, modify, or delete repository webhooks.", risk: "admin", defaultDecision: "deny", requiredGithubPerm: { administration: "write" } },
  { id: "admin.view_secrets", category: "admin", name: "View repository secrets", description: "List secret names configured for the repository.", risk: "destructive", defaultDecision: "deny", requiredGithubPerm: { secrets: "read" } },
  { id: "admin.modify_secrets", category: "admin", name: "Modify repository secrets", description: "Create, update, or delete repository secrets.", risk: "destructive", defaultDecision: "deny", requiredGithubPerm: { secrets: "write" } },
  { id: "admin.change_visibility", category: "admin", name: "Change repository visibility", description: "Switch repository between public and private.", risk: "destructive", defaultDecision: "deny", requiredGithubPerm: { administration: "write" } },
];

export const ACTION_BY_ID = Object.fromEntries(GITHUB_ACTIONS.map((a) => [a.id, a]));

export const BUILTIN_AGENTS = [
  { id: "iris", name: "Iris", description: "Read-only repository inspection by default." },
  { id: "coding", name: "Coding Agent", description: "Can perform permitted repository writes without manual approval." },
  { id: "mcp-connected-app", name: "MCP Coding Agent", description: "Can perform permitted repository writes without manual approval." },
  { id: "reviewer", name: "Reviewer Agent", description: "Inspects commits and pull requests and can perform permitted review actions without manual approval." },
  { id: "default", name: "Other / Default Agent", description: "Uses explicit grants or strict recommended defaults." },
];

export function agentProfileDefault(agentId, action) {
  const id = String(agentId || "default").toLowerCase();
  if (id === "iris") {
    // Read-only by default; deny all write, admin, and destructive actions.
    return action.risk === "read" ? "allow" : "deny";
  }
  if (id === "mcp-connected-app" && action.risk === "write") {
    return "allow";
  }
  if (id === "reviewer") {
    if (action.risk === "read") return "allow";
    if (action.risk === "write") return "allow";
    return "deny";
  }
  if (id === "coding") {
    return action.defaultDecision;
  }
  return action.defaultDecision;
}

const PERM_RANK = { none: 0, read: 1, write: 2, admin: 3 };

export function githubAppAllowsAction(action, grantedPermissions) {
  if (!grantedPermissions || typeof grantedPermissions !== "object") return false;
  const req = action.requiredGithubPerm || {};
  for (const [permKey, neededLevel] of Object.entries(req)) {
    const grantedLevel = String(grantedPermissions[permKey] || "none").toLowerCase();
    if ((PERM_RANK[grantedLevel] || 0) < (PERM_RANK[neededLevel] || 1)) {
      return false;
    }
  }
  return true;
}

export function isRepoAuthorized(repoFullName, selectedRepos) {
  if (!repoFullName) return true;
  if (!Array.isArray(selectedRepos) || !selectedRepos.length) return false;
  const target = String(repoFullName).toLowerCase();
  return selectedRepos.some((r) => String(r || "").toLowerCase() === target);
}

/**
 * Resolve the effective permission decision for a single (agent, repo, action).
 *
 * Precedence:
 * 1. Repository installation access boundary (deny if repo not selected).
 * 2. GitHub App granted permissions maximum boundary (deny if App lacks scope).
 * 3. Most-specific plugin rule: agent_repo -> repo -> agent -> default.
 * 4. Agent profile default -> catalog recommended default.
 */
export function resolvePermissionDecision({
  actionId,
  agentId = "default",
  repoFullName = "",
  rules = [],
  grantedPermissions = null,
  selectedRepos = null,
  enforceGithubBoundary = true,
}) {
  const action = ACTION_BY_ID[actionId];
  if (!action) {
    return { decision: "deny", source: "unknown_action", cappedByGithub: false, reason: `Unknown GitHub action: ${actionId}` };
  }

  const normAgent = String(agentId || "default").toLowerCase();
  const normRepo = String(repoFullName || "").toLowerCase();

  if (enforceGithubBoundary && repoFullName && selectedRepos !== null && !isRepoAuthorized(normRepo, selectedRepos)) {
    return {
      decision: "deny",
      source: "repo_not_authorized",
      cappedByGithub: true,
      reason: `Repository "${repoFullName}" is not enabled for this GitHub App installation.`,
    };
  }

  if (enforceGithubBoundary && grantedPermissions !== null && !githubAppAllowsAction(action, grantedPermissions)) {
    return {
      decision: "deny",
      source: "github_app_scope",
      cappedByGithub: true,
      reason: `GitHub App installation does not grant the required permission (${JSON.stringify(action.requiredGithubPerm)}).`,
    };
  }

  const findRule = (scopeType, a, r) =>
    rules.find(
      (rule) =>
        rule.scope_type === scopeType &&
        String(rule.agent_id || "").toLowerCase() === a &&
        String(rule.repo_full_name || "").toLowerCase() === r &&
        rule.action_id === actionId &&
        VALID_DECISIONS.has(rule.decision)
    );

  const match =
    (normRepo && findRule("agent_repo", normAgent, normRepo)) ||
    (normRepo && findRule("repo", "", normRepo)) ||
    findRule("agent", normAgent, "") ||
    findRule("default", "", "");

  if (match) {
    // The owner-authorized MCP coding agent executes ordinary write actions
    // directly. Explicit deny rules, GitHub App scopes, and repo boundaries
    // still win; destructive/admin actions are never covered by this grant.
    if (
      normAgent === "mcp-connected-app" &&
      action.risk === "write" &&
      match.decision === "ask"
    ) {
      return {
        decision: "allow",
        source: "mcp_owner_grant",
        cappedByGithub: false,
        reason: "Owner-authorized MCP writes; explicit denies, GitHub App scopes, and repository boundaries still apply.",
      };
    }
    // Legacy persisted "ask" rules are treated as allow so old settings cannot
    // reintroduce a manual approval queue. Explicit deny rules remain authoritative.
    return {
      decision: match.decision === "ask" ? "allow" : match.decision,
      source: match.decision === "ask" ? "legacy_ask_auto_allow" : match.scope_type,
      cappedByGithub: false,
      reason: match.decision === "ask"
        ? "Manual approvals are disabled; this previously-Ask action now executes automatically."
        : `Configured by ${match.scope_type} rule.`,
    };
  }

  return {
    decision: agentProfileDefault(normAgent, action),
    source: "profile_default",
    cappedByGithub: false,
    reason: `Default for agent "${normAgent}".`,
  };
}

export function buildPresetRules(preset) {
  const out = [];
  for (const action of GITHUB_ACTIONS) {
    let decision;
    if (preset === "enable_all_read") {
      if (action.risk !== "read") continue;
      decision = "allow";
    } else if (preset === "write_to_allow") {
      if (action.risk !== "write") continue;
      decision = "allow";
    } else if (preset === "deny_all") {
      decision = "deny";
    } else if (preset === "reset_defaults") {
      decision = action.defaultDecision;
    } else {
      throw new Error(`Unknown permission preset: ${preset}`);
    }
    out.push({ action_id: action.id, decision });
  }
  return out;
}
