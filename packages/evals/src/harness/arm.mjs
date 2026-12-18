// Assemble one arm's world.
//
// Everything an arm needs — git identity (or deliberately none), the
// information-environment strip, the store seeding, the MCP config and the
// SessionStart hook — is built HERE, in one place, so arm A and arm B cannot
// come to differ in anything except the store. That is the whole experimental
// control, and it is far too easy to break by hand at each call site.
//
// WHY THE SCOPE IS A PARAMETER AND GIT IS OPTIONAL.
// A LoreKit scope is chosen explicitly by whoever writes the memory —
// `memory.write` requires `scope`, and no write path anywhere in the CLI
// derives it. Git decides only which scopes are DISCOVERED for a directory:
// `deriveScope` turns the remote and branch into the `readOrder` the
// SessionStart hook reads from. So a lesson can be written to
// `branch::owner/repo::x` in a directory with no git at all — it just will not
// be injected there.
//
// That distinction is not a detail; it is the difference between two failures
// the experiment must never confuse:
//   • the lesson was never injected  → a RETRIEVAL failure;
//   • the lesson was injected and the agent still got it wrong → a UTILIZATION
//     failure.
// Holding the scope fixed at the git-derived branch scope would leave the
// harness unable to tell those apart, and a null result would be unreadable.
// So the scope is a first-class knob, and a `global`-scoped arm (which injects
// in ANY directory, git or not) is available as the control that isolates
// scope resolution from memory utility.
import fsp from "node:fs/promises";
import path from "node:path";

import { deriveScope } from "@lorekit/cli/src/shared/scope.mjs";

import {
  DEFAULT_BRANCH,
  DEFAULT_OWNER_REPO,
  assertScopesAvailable,
  initGitIdentity,
} from "../sandbox/git-identity.mjs";
import { installSessionStartHook } from "../sandbox/hook-install.mjs";
import { writeMcpConfig } from "./mcp-config.mjs";
import { empty, seedCanonical, seedOrganic } from "../sandbox/store-setup.mjs";

/** Which of the derived scopes an arm seeds and expects to be injected. */
export const SCOPE_MODES = ["branch", "repo", "project", "global"];

/**
 * The scope modes that only EXIST when the working directory has a git remote.
 * `project::` is derived from the directory basename and `global` is constant,
 * so both survive a directory with no repository.
 */
export const GIT_DEPENDENT_SCOPE_MODES = ["branch", "repo"];

/** The lesson sources: the arm-A control plus the two arm-B variants. */
export const SEED_SOURCES = ["empty", "canonical", "organic"];

/** Resolve a scope mode against a `deriveScope` result. Null when unavailable. */
export function scopeForMode(derived, mode) {
  switch (mode) {
    case "branch":
      return derived.branchScope;
    case "repo":
      return derived.repoScope;
    case "project":
      return derived.projectScope;
    case "global":
      return "global";
    default:
      throw new TypeError(
        `unknown scope mode "${mode}"; expected one of ${SCOPE_MODES.join(", ")}`,
      );
  }
}

/** Does this scope mode need the sandbox to look like a git repository? */
export function requiresGit(mode) {
  return GIT_DEPENDENT_SCOPE_MODES.includes(mode);
}

/**
 * The scope a person would TYPE for this mode, whether or not the directory
 * can discover it.
 *
 * This is the concrete expression of "the scope is chosen, not derived": in a
 * directory with no git remote, `deriveScope` yields no `branch::` scope, but
 * `branch::mthines/gw-tools::feat/x` is still a perfectly writable scope and an
 * agent asked to use it will. Falling back to the nominal form is what lets the
 * harness seed exactly that situation on purpose and observe that the lesson
 * never reaches the context.
 *
 * Lowercased to match the canonical form the validator normalizes to.
 */
export function nominalScopeForMode(mode, { ownerRepo, branch, cwd } = {}) {
  switch (mode) {
    case "branch":
      return `branch::${ownerRepo}::${branch}`.toLowerCase();
    case "repo":
      return `repo::${ownerRepo}`.toLowerCase();
    case "project":
      return `project::${String(cwd || "")
        .split(/[\\/]/)
        .pop()}`.toLowerCase();
    case "global":
      return "global";
    default:
      throw new TypeError(
        `unknown scope mode "${mode}"; expected one of ${SCOPE_MODES.join(", ")}`,
      );
  }
}

/**
 * Build an arm.
 *
 * @param {object} sandbox            from `createSandbox`
 * @param {object} [options]
 * @param {string} [options.seed]       empty | canonical | organic
 * @param {string} [options.lesson]     arm-0 text, required for `organic`
 * @param {string} [options.lessonKey]  the key to seed `organic` under. A
 *                                      lesson's key is injected with its body
 *                                      and read first, so it is part of the
 *                                      FRAMING under test, not decoration —
 *                                      the variant experiment varies it
 *                                      deliberately and in isolation.
 * @param {string} [options.scopeMode]  branch | repo | project | global
 * @param {string} [options.scope]      an explicit scope; overrides scopeMode
 * @param {boolean} [options.git]       force git identity on/off (default: on
 *                                      iff the scope mode needs it)
 * @param {boolean} [options.hook]      install the SessionStart hook
 */
export async function prepareArm(
  sandbox,
  {
    seed = "canonical",
    lesson = null,
    lessonKey = null,
    scopeMode = "branch",
    scope = null,
    git = null,
    ownerRepo = DEFAULT_OWNER_REPO,
    branch = DEFAULT_BRANCH,
    hook = true,
    // Only arm 0 sets this. Every other arm is read-only, so an attempt cannot
    // contaminate its own store partway through and change what it is being
    // measured against.
    allowWrite = false,
  } = {},
) {
  if (!SEED_SOURCES.includes(seed)) {
    throw new TypeError(
      `unknown seed source "${seed}"; expected one of ${SEED_SOURCES.join(", ")}`,
    );
  }
  if (!scope && !SCOPE_MODES.includes(scopeMode)) {
    throw new TypeError(
      `unknown scope mode "${scopeMode}"; expected one of ${SCOPE_MODES.join(", ")}`,
    );
  }

  // Default, not a requirement: git is initialised only when the requested
  // scope needs it to exist. `git: false` with a branch scope is a legal,
  // deliberately-broken arm — it is how the harness reproduces a retrieval
  // failure on purpose — so it is allowed through to the assertion below.
  const wantGit = git === null ? requiresGit(scopeMode) : Boolean(git);

  const derived = wantGit
    ? await initGitIdentity(sandbox.cwd, { ownerRepo, branch })
    : deriveScope(sandbox.cwd);

  // Discovered form first; the nominal form when the directory cannot discover
  // it. The nominal fallback is not a workaround — it is the case the harness
  // must be able to construct, because a person or an agent can write that
  // scope from that directory too.
  const targetScope =
    scope ||
    scopeForMode(derived, scopeMode) ||
    nominalScopeForMode(scopeMode, { ownerRepo, branch, cwd: sandbox.cwd });

  // Whether the hook can see the seeded scope AT ALL. Recorded rather than
  // enforced: an arm that deliberately seeds an unreachable scope is a valid
  // experiment (it isolates retrieval), and callers assert on this field.
  const injectable = derived.readOrder.includes(targetScope);

  // Strip AFTER git init: the repo has no content, but the order makes the
  // invariant obvious — nothing the agent can read may mention the gotcha.
  await sandbox.stripInformationEnvironment();

  const auditScopes = [...new Set([...derived.readOrder, targetScope])];
  let seeded = { seeded: [] };
  if (seed === "empty") seeded = await empty(sandbox, { scopes: auditScopes });
  else if (seed === "canonical")
    seeded = await seedCanonical(sandbox, { scope: targetScope });
  else if (seed === "organic")
    seeded = await seedOrganic(sandbox, {
      scope: targetScope,
      key: lessonKey || undefined,
      value: lesson,
    });

  const mcp = await writeMcpConfig(sandbox, { allowWrite });
  const hookInstall = hook ? installSessionStartHook(sandbox) : null;
  const settingsPath = await writeSettingsOverride(sandbox);

  return {
    derived,
    scopeMode: scope ? "explicit" : scopeMode,
    targetScope,
    gitInitialized: wantGit,
    injectable,
    seeded,
    mcp,
    hookInstall,
    settingsPath,
    // Everything `runAgent` needs to launch this arm, assembled once. Hand
    // -assembling it per call site is how arm A and arm B drift apart.
    agentOptions: {
      mcpConfigPath: mcp.path,
      allowedTools: mcp.allowedTools,
      settingsPath,
      disableSlashCommands: true,
    },
  };
}

/**
 * Claude Code's BUILT-IN plugins, by the name their `<name>@builtin` id uses.
 *
 * WHY AN EMPTY `enabledPlugins` STOPPED BEING ENOUGH.
 * A built-in ships inside the `claude` binary rather than being installed, and
 * some are on by default: `{}` sets nothing, so a default-on built-in still
 * loads. The unpinned `npm install -g` in evals.yml picked up a release that
 * does exactly that (reproduced on 2.1.287; 2.1.280 ships no built-ins), and
 * on a GitHub runner with no `~/.claude` at all the session loaded
 * `cc-plugin-agents-md` and `cc-plugin-plugin-authoring`, so preflight rightly
 * reported the clean room CONTAMINATED. Only an explicit
 * `"<name>@builtin": false` switches one off.
 *
 * The list is every built-in seen so far (2.1.287, plus `privacy`, which a
 * later release added and preflight reported as `cc-plugin-privacy`, and
 * `flag-gate`, `flag` and `verbs`, which another release added and preflight
 * reported on a clean CI runner on 2026-12-18) except
 * `sec-default`, which is
 * enabled from managed policy only, so a session setting cannot switch it
 * either way. It is a request, like every flag here, so a built-in a later
 * release adds is not silently trusted: preflight names it in a
 * `plugins-loaded` finding, and the fix is to add it below.
 */
export const BUILTIN_PLUGINS = Object.freeze([
  "agents-md",
  "claude-test",
  "diff",
  "flag",
  "flag-gate",
  "mermaid",
  "mods-guide",
  "plugin-authoring",
  "privacy",
  "responsive-mode",
  "telemetry",
  "tips",
  "verbs",
  "you-should-know",
]);

/**
 * A session-scoped settings override that switches OFF the developer's enabled
 * plugins. Plugins are auto-discovered from user settings and carry skills,
 * agents and hooks of their own, so they are a second route by which the
 * machine's configuration leaks into a measurement. Claude Code's own
 * built-ins (`BUILTIN_PLUGINS` above) are a third, and are switched off by name.
 *
 * `--disable-slash-commands` covers skills and commands; this covers plugins.
 * Neither is trusted — `environment.mjs` verifies the result from the run's own
 * init event, because a flag is a request and the init event is the answer.
 *
 * It deliberately does NOT set `hooks: {}` to suppress the developer's global
 * hooks. `--settings` overrides the same key in EVERY settings file for the
 * session, including the sandbox's project `.claude/settings.json` — so that
 * would switch off the harness's own SessionStart hook and silently turn arm B
 * into arm A. Foreign hooks are therefore DETECTED (a `foreign-hooks-fired`
 * finding) rather than prevented, which is the safe direction to be wrong in.
 *
 * Written to the sandbox ROOT, not the working directory: it is harness wiring,
 * not something the agent should be able to read as project context.
 */
export async function writeSettingsOverride(sandbox) {
  const file = path.join(sandbox.root, "claude-settings.json");
  // BOTH spellings of each id. Claude Code resolves a built-in's key two ways:
  // a short alias (`agents-md@builtin`) works for most, but `privacy` is only
  // switched off by its registered name (`cc-plugin-privacy@builtin`), and
  // that is the name preflight reports. Emitting both is the one form that
  // does not depend on which a given built-in honours (verified against 2.1.319).
  const enabledPlugins = Object.fromEntries(
    BUILTIN_PLUGINS.flatMap((name) => [
      [`${name}@builtin`, false],
      [`cc-plugin-${name}@builtin`, false],
    ]),
  );
  await fsp.writeFile(file, JSON.stringify({ enabledPlugins }, null, 2) + "\n");
  return file;
}

/**
 * Assert an arm is wired the way the experiment intends, BEFORE it runs.
 * Separate from `prepareArm` because "seed a scope the hook cannot see" is a
 * legitimate arm; only the caller knows which case it is in.
 */
export function assertArmInjectable(arm) {
  if (!arm.injectable) {
    assertScopesAvailable(arm.derived, [arm.targetScope]);
  }
  return arm;
}
