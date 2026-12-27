import { describe, it, expect } from "vitest";

import {
  ROLE_POLICIES,
  formatModelRef,
  matchModelPattern,
  parseAgentFrontmatter,
  parseModelRef,
  planAgentAssignments,
  resolveChanges,
  effectiveRefs,
  selectModel,
  setAgentModelInContent,
  syncEnabledModels,
  formatReview,
  authProviderIds,
  authProviderIdsFromRegistry,
  type AgentFile,
  type ModelInfo,
} from "./index.ts";

// ---------------------------------------------------------------------------
// Model refs
// ---------------------------------------------------------------------------

describe("parseModelRef", () => {
  it("parses a simple provider/model ref", () => {
    expect(parseModelRef("neuralwatt/glm-5.3")).toEqual({
      provider: "neuralwatt",
      modelId: "glm-5.3",
    });
  });

  it("parses a thinking level suffix", () => {
    expect(parseModelRef("neuralwatt/mimo-v2.6-pro-flex:low")).toEqual({
      provider: "neuralwatt",
      modelId: "mimo-v2.6-pro-flex",
      thinkingLevel: "low",
    });
  });

  it("keeps slashes in the model id", () => {
    expect(parseModelRef("someprovider/vendor/model:medium")).toEqual({
      provider: "someprovider",
      modelId: "vendor/model",
      thinkingLevel: "medium",
    });
  });

  it("treats an unknown colon suffix as part of the model id", () => {
    expect(parseModelRef("neuralwatt/vendor/model:beta")).toEqual({
      provider: "neuralwatt",
      modelId: "vendor/model:beta",
    });
  });

  it("returns null for refs without a provider", () => {
    expect(parseModelRef("glm-5.3")).toBeNull();
    expect(parseModelRef("")).toBeNull();
  });
});

describe("formatModelRef", () => {
  it("omits the thinking level when absent", () => {
    expect(formatModelRef("neuralwatt", "glm-5.3")).toBe("neuralwatt/glm-5.3");
  });

  it("appends the thinking level when present", () => {
    expect(formatModelRef("neuralwatt", "glm-5.3-flex", "low")).toBe(
      "neuralwatt/glm-5.3-flex:low",
    );
  });
});

describe("matchModelPattern", () => {
  it("matches exact provider/model pairs", () => {
    expect(matchModelPattern("neuralwatt/glm-5.3", "neuralwatt", "glm-5.3")).toBe(true);
    expect(matchModelPattern("neuralwatt/glm-5.3", "neuralwatt", "glm-5.3-flex")).toBe(false);
  });

  it("supports * wildcards in the model id", () => {
    expect(
      matchModelPattern("neuralwatt/kimi-k3.1-pro*", "neuralwatt", "kimi-k3.1-pro-flex"),
    ).toBe(true);
  });

  it("supports * across the whole ref", () => {
    expect(matchModelPattern("neuralwatt/*", "neuralwatt", "any-model")).toBe(true);
    expect(matchModelPattern("*", "neuralwatt", "any-model")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Auth providers
// ---------------------------------------------------------------------------

describe("authProviderIds", () => {
  it("lists only providers whose auth status is configured", () => {
    const providers = ["neuralwatt", "anthropic", "openrouter", "groq"];
    const registry = {
      getProviderAuthStatus: (provider: string) => ({
        neuralwatt: { configured: true },
        anthropic: { configured: false },
        openrouter: { configured: true },
        groq: { configured: false },
      })[provider] ?? { configured: false },
    };
    expect(authProviderIds(providers, registry.getProviderAuthStatus)).toEqual([
      "neuralwatt",
      "openrouter",
    ]);
    expect(authProviderIds(["neuralwatt"], () => ({ configured: true }))).toEqual(["neuralwatt"]);
  });

  it("treats a missing registry as no providers", () => {
    expect(authProviderIds(["neuralwatt", "anthropic"], undefined)).toEqual([]);
  });
});

describe("authProviderIdsFromRegistry", () => {
  it("calls getProviderAuthStatus with the registry as receiver", () => {
    // Real registries keep state on `this`, so a detached method throws.
    const registry = {
      configured: new Set(["neuralwatt"]),
      getProviderAuthStatus(provider: string) {
        return { configured: this.configured.has(provider) };
      },
    };
    expect(authProviderIdsFromRegistry(["neuralwatt", "anthropic"], registry)).toEqual([
      "neuralwatt",
    ]);
  });

  it("treats a missing registry as no providers", () => {
    expect(authProviderIdsFromRegistry(["neuralwatt"], undefined)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Catalogue fixtures
// ---------------------------------------------------------------------------

const MODELS: ModelInfo[] = [
  // Tracking aliases: the stable pins the role policies use.
  { provider: "neuralwatt", id: "nw-large-flex", reasoning: true, contextWindow: 1_048_560, maxTokens: 131_072, cost: { input: 1.3, output: 6.5 } },
  { provider: "neuralwatt", id: "nw-large", reasoning: true, contextWindow: 1_048_560, maxTokens: 131_072, cost: { input: 2, output: 10 } },
  { provider: "neuralwatt", id: "nw-small-flex", reasoning: true, contextWindow: 262_128, maxTokens: 131_072, cost: { input: 0.2925, output: 2.08 } },
  { provider: "neuralwatt", id: "nw-small", reasoning: true, contextWindow: 262_128, maxTokens: 131_072, cost: { input: 0.45, output: 3.2 } },
  { provider: "neuralwatt", id: "nw-flash-flex", reasoning: true, contextWindow: 1_048_560, maxTokens: 393_216, cost: { input: 0.0975, output: 0.39 } },
  { provider: "neuralwatt", id: "nw-flash", reasoning: true, contextWindow: 1_048_560, maxTokens: 393_216, cost: { input: 0.15, output: 0.6 } },
  // Named families stay in the catalogue; policies must not pin them.
  { provider: "neuralwatt", id: "mimo-v2.6-pro-flex", reasoning: true, contextWindow: 1_048_560, maxTokens: 393_216, cost: { input: 0.28275, output: 0.5655 } },
  { provider: "neuralwatt", id: "glm-5.3-flex", reasoning: true, contextWindow: 1_048_560, maxTokens: 32_000, cost: { input: 0.9425, output: 2.925 } },
  { provider: "neuralwatt", id: "glm-5.3", reasoning: true, contextWindow: 1_048_560, maxTokens: 32_000, cost: { input: 1.45, output: 4.5 } },
  { provider: "neuralwatt", id: "glm-5.3-flash", reasoning: true, contextWindow: 1_048_560, maxTokens: 32_000, cost: { input: 0.15, output: 0.5 } },
  { provider: "neuralwatt", id: "glm-5.3-flash-flex", reasoning: true, contextWindow: 1_048_560, maxTokens: 32_000, cost: { input: 0.0975, output: 0.325 } },
  { provider: "neuralwatt", id: "kimi-k3.1-pro-flex", reasoning: true, contextWindow: 1_048_560, maxTokens: 32_000, cost: { input: 1.3, output: 6.5 } },
  { provider: "neuralwatt", id: "deepseek-v4.1-flash-flex", reasoning: true, contextWindow: 1_048_560, maxTokens: 393_216, cost: { input: 0.0975, output: 0.39 } },
  { provider: "neuralwatt", id: "deepseek-v4.1-flash-speed", reasoning: true, contextWindow: 1_048_560, maxTokens: 393_216, cost: { input: 0.15, output: 0.6 } },
  { provider: "neuralwatt", id: "inkling-2-mini", reasoning: true, contextWindow: 262_128, maxTokens: 65_536, cost: { input: 0.1, output: 0.4 } },
  { provider: "neuralwatt", id: "qwen-3.8-27b", reasoning: true, contextWindow: 262_128, maxTokens: 131_072, cost: { input: 0.45, output: 3.2 } },
  { provider: "neuralwatt", id: "qwen-3.8-27b-flex", reasoning: true, contextWindow: 262_128, maxTokens: 131_072, cost: { input: 0.2925, output: 2.08 } },
  { provider: "neuralwatt", id: "qwen3.6-35b-flex", reasoning: true, contextWindow: 262_128, maxTokens: 131_072, cost: { input: 0.1885, output: 0.7475 } },
  { provider: "neuralwatt", id: "gemma-4-31b", reasoning: true, contextWindow: 262_128, maxTokens: 16_384, cost: { input: 0.144, output: 0.42 } },
  { provider: "neuralwatt", id: "clef-flash", reasoning: false, contextWindow: 262_128, maxTokens: 32_000, cost: { input: 0.18, output: 0 } },
  // OpenRouter serves the strong-reasoning roles; direct Anthropic is never picked.
  { provider: "anthropic", id: "claude-opus-5.5", reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 4, output: 20 } },
  { provider: "openrouter", id: "~anthropic/claude-opus-latest", reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 4, output: 20 } },
  { provider: "openrouter", id: "~openai/gpt-astra-latest", reasoning: true, contextWindow: 1_050_000, maxTokens: 128_000, cost: { input: 8, output: 40 } },
  { provider: "openrouter", id: "anthropic/claude-opus-5.5", reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 4, output: 20 } },
  { provider: "openrouter", id: "anthropic/claude-opus-5.5:batch", reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 2, output: 10 } },
];

// ---------------------------------------------------------------------------
// Policy shape
// ---------------------------------------------------------------------------

describe("role policies", () => {
  const roles = ["scout", "planner", "tester", "builder", "refiner", "reviewer", "milestone-gate", "worker"];

  it("defines a policy for every team role", () => {
    for (const role of roles) {
      expect(ROLE_POLICIES[role], `missing policy for ${role}`).toBeDefined();
    }
  });

  it("puts quality first for gatekeeping and management", () => {
    expect(ROLE_POLICIES["milestone-gate"].intent).toBe("gatekeeping");
    expect(ROLE_POLICIES["milestone-gate"].qualityFirst).toBe(true);
    expect(ROLE_POLICIES.reviewer.intent).toBe("management");
    expect(ROLE_POLICIES.reviewer.qualityFirst).toBe(true);
    expect(ROLE_POLICIES.planner.intent).toBe("management");
    expect(ROLE_POLICIES.planner.qualityFirst).toBe(true);
  });

  it("only lists Neuralwatt and OpenRouter models", () => {
    for (const role of roles) {
      for (const pref of ROLE_POLICIES[role].preferences) {
        expect(pref, `${role} must stay on Neuralwatt or OpenRouter`).toMatch(
          /^(neuralwatt|openrouter)\//,
        );
      }
    }
  });

  it("never lists -flex variants", () => {
    for (const role of roles) {
      for (const pref of ROLE_POLICIES[role].preferences) {
        expect(pref, `${role} must not pin a -flex variant`).not.toMatch(/-flex$/);
      }
    }
  });

  it("pins Neuralwatt tracking aliases for delivery and recon roles", () => {
    for (const role of ["builder", "tester", "refiner", "scout", "worker"]) {
      expect(ROLE_POLICIES[role].preferences[0], `${role} should lead with an alias`).toMatch(
        /^neuralwatt\/nw-(?:small|flash|large)$/,
      );
    }
  });

  it("tester and refiner prefer large and flash aliases only, quality first", () => {
    for (const role of ["tester", "refiner"] as const) {
      expect(ROLE_POLICIES[role].preferences).toEqual([
        "neuralwatt/nw-large",
        "neuralwatt/nw-flash",
      ]);
      expect(ROLE_POLICIES[role].qualityFirst).toBe(true);
    }
  });

  it("puts the builder on the flash tracking alias at high thinking", () => {
    expect(ROLE_POLICIES.builder.preferences).toEqual([
      "neuralwatt/nw-flash",
      "neuralwatt/nw-large",
    ]);
    expect(ROLE_POLICIES.builder.thinkingLevel).toBe("high");
  });

  it("puts the milestone gate on a different lab's frontier model", () => {
    expect(ROLE_POLICIES["milestone-gate"].preferences[0]).toBe(
      "openrouter/~openai/gpt-astra-latest",
    );
    expect(ROLE_POLICIES["milestone-gate"].requiresReasoning).toBe(true);
  });

  it("puts strong-reasoning roles on OpenRouter Claude Opus", () => {
    for (const role of ["reviewer", "planner"]) {
      expect(ROLE_POLICIES[role].preferences[0]).toBe(
        "openrouter/~anthropic/claude-opus-latest",
      );
      expect(ROLE_POLICIES[role].requiresReasoning).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Model selection
// ---------------------------------------------------------------------------

describe("selectModel", () => {
  it("never selects a provider outside Neuralwatt and OpenRouter", () => {
    const policy = { ...ROLE_POLICIES["milestone-gate"], preferences: ["*"] };
    const model = selectModel(policy, MODELS);
    expect(["neuralwatt", "openrouter"]).toContain(model?.provider);
  });

  it("never selects an Anthropic model when no preference matches", () => {
    const policy = { ...ROLE_POLICIES.builder, preferences: ["doesnotexist/*"] };
    expect(selectModel(policy, MODELS)?.provider).not.toBe("anthropic");
  });

  it("never selects a -flex variant, even when a wildcard matches both twins", () => {
    const policy = { ...ROLE_POLICIES.builder, preferences: ["neuralwatt/glm-5.3*"] };
    const sameTier = MODELS.filter((m) => m.id === "glm-5.3" || m.id === "glm-5.3-flex");
    expect(selectModel(policy, sameTier)?.id).toBe("glm-5.3");
  });

  it("keeps the strong-reasoning roles on their frontier models", () => {
    expect(selectModel(ROLE_POLICIES["milestone-gate"], MODELS)?.id).toBe(
      "~openai/gpt-astra-latest",
    );
    expect(selectModel(ROLE_POLICIES.reviewer, MODELS)?.id).toBe("~anthropic/claude-opus-latest");
    expect(selectModel(ROLE_POLICIES.planner, MODELS)?.id).toBe("~anthropic/claude-opus-latest");
  });

  it("puts the builder on the flash tracking alias", () => {
    expect(selectModel(ROLE_POLICIES.builder, MODELS)?.id).toBe("nw-flash");
  });

  it("falls back to the large alias when the flash alias is unavailable", () => {
    const withoutFlash = MODELS.filter((m) => m.id !== "nw-flash");
    expect(selectModel(ROLE_POLICIES.builder, withoutFlash)?.id).toBe("nw-large");
  });

  it("uses the tracking aliases for the remaining roles", () => {
    expect(selectModel(ROLE_POLICIES.tester, MODELS)?.id).toBe("nw-large");
    expect(selectModel(ROLE_POLICIES.refiner, MODELS)?.id).toBe("nw-large");
    expect(selectModel(ROLE_POLICIES.scout, MODELS)?.id).toBe("nw-flash");
    expect(selectModel(ROLE_POLICIES.worker, MODELS)?.id).toBe("nw-flash");
  });

  it("ranks nw-small above nw-flash when no preference matches", () => {
    const policy = { ...ROLE_POLICIES.scout, preferences: ["doesnotexist/*"] };
    const flashAndSmall = MODELS.filter((m) => m.id === "nw-flash" || m.id === "nw-small");
    expect(selectModel(policy, flashAndSmall)?.id).toBe("nw-small");
  });

  it("skips unavailable preferences and falls through to the next pattern", () => {
    const withoutLatest = MODELS.filter((m) => m.id !== "~anthropic/claude-opus-latest");
    const gate = {
      ...ROLE_POLICIES["milestone-gate"],
      preferences: ["openrouter/~anthropic/claude-opus-latest", "openrouter/anthropic/claude-opus-5.5"],
    };
    expect(selectModel(gate, withoutLatest)?.id).toBe("anthropic/claude-opus-5.5");
  });

  it("never selects the decision-only clef model", () => {
    const onlyClef = MODELS.filter((m) => m.id === "clef-flash");
    expect(selectModel(ROLE_POLICIES.builder, onlyClef)).toBeUndefined();
  });

  it("respects minContextWindow requirements", () => {
    const small = { ...ROLE_POLICIES.builder, preferences: ["neuralwatt/glm-5.3"], minContextWindow: 2_000_000 };
    expect(selectModel(small, MODELS)).toBeUndefined();
  });

  it("prefers the newer model version within the same family", () => {
    const policy = { ...ROLE_POLICIES.builder, preferences: ["neuralwatt/qwen*"] };
    expect(selectModel(policy, MODELS)?.id).toBe("qwen-3.8-27b");
  });

  it("ranks Inkling above Qwen when both could serve the fallback", () => {
    const policy = { ...ROLE_POLICIES.builder, preferences: ["doesnotexist/*"] };
    const inklingAndQwen = MODELS.filter(
      (m) => m.id === "inkling-2-mini" || m.id === "qwen-3.8-27b-flex",
    );
    expect(selectModel(policy, inklingAndQwen)?.id).toBe("inkling-2-mini");
  });

  it("is deterministic when cost and quality tie", () => {
    const a: ModelInfo = { provider: "neuralwatt", id: "aaa", reasoning: true, contextWindow: 200_000, maxTokens: 32_000, cost: { input: 1, output: 1 } };
    const b: ModelInfo = { provider: "neuralwatt", id: "bbb", reasoning: true, contextWindow: 200_000, maxTokens: 32_000, cost: { input: 1, output: 1 } };
    const noPrefs = { ...ROLE_POLICIES.builder, preferences: ["nope/*"] };
    expect(selectModel(noPrefs, [b, a])?.id).toBe("aaa");
  });

  it("only considers models from authed providers", () => {
    expect(
      selectModel(ROLE_POLICIES["milestone-gate"], MODELS, {
        authedProviders: new Set(["neuralwatt"]),
      })?.id,
    ).toBe("nw-large");
    expect(
      selectModel(ROLE_POLICIES["milestone-gate"], MODELS, {
        authedProviders: new Set(["openrouter"]),
      })?.id,
    ).toBe("~openai/gpt-astra-latest");
    expect(
      selectModel(ROLE_POLICIES["milestone-gate"], MODELS, {
        authedProviders: new Set(["anthropic"]),
      }),
    ).toBeUndefined();
    expect(
      selectModel(ROLE_POLICIES["milestone-gate"], MODELS, { authedProviders: new Set() }),
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Agent frontmatter
// ---------------------------------------------------------------------------

const AGENT_FILE = `---
name: builder
description: Implements things.
model: neuralwatt/mimo-v2.6-pro-flex:low
---

Body line one.
Body line two.
`;

describe("parseAgentFrontmatter", () => {
  it("extracts name and model", () => {
    expect(parseAgentFrontmatter(AGENT_FILE)).toEqual({
      name: "builder",
      currentModel: "neuralwatt/mimo-v2.6-pro-flex:low",
    });
  });

  it("handles quoted model values", () => {
    const parsed = parseAgentFrontmatter(`---\nname: scout\nmodel: "neuralwatt/glm-5.3-flex:off"\n---\n`);
    expect(parsed?.currentModel).toBe("neuralwatt/glm-5.3-flex:off");
  });

  it("returns an undefined model when the field is absent", () => {
    expect(parseAgentFrontmatter(`---\nname: planner\n---\n`)?.currentModel).toBeUndefined();
  });

  it("returns null when there is no frontmatter or name", () => {
    expect(parseAgentFrontmatter("just body")).toBeNull();
    expect(parseAgentFrontmatter("---\ndescription: x\n---\n")).toBeNull();
  });
});

describe("setAgentModelInContent", () => {
  it("replaces an existing model line and preserves the body", () => {
    const next = setAgentModelInContent(AGENT_FILE, "neuralwatt/inkling-2-mini:low");
    expect(next).toContain("model: neuralwatt/inkling-2-mini:low");
    expect(next).not.toContain("mimo-v2.6-pro-flex");
    expect(next).toContain("Body line one.\nBody line two.");
    expect(next).toContain("description: Implements things.");
  });

  it("inserts a model line when missing, before the closing delimiter", () => {
    const next = setAgentModelInContent(`---\nname: planner\ndescription: Plans.\n---\n\nBody.\n`, "neuralwatt/nw-large-flex:low");
    expect(next).toBe(`---\nname: planner\ndescription: Plans.\nmodel: neuralwatt/nw-large-flex:low\n---\n\nBody.\n`);
  });

  it("does not alter content without frontmatter", () => {
    const raw = "no frontmatter here";
    expect(setAgentModelInContent(raw, "neuralwatt/glm-5.3-flex:low")).toBe(raw);
  });
});

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

const AGENTS: AgentFile[] = [
  { name: "builder", filePath: "/agents/builder.md", currentModel: "neuralwatt/inkling-2-mini:low" },
  { name: "planner", filePath: "/agents/planner.md", currentModel: "neuralwatt/mimo-v2.6-pro-flex:medium" },
  { name: "milestone-gate", filePath: "/agents/milestone-gate.md", currentModel: "anthropic/claude-opus-5.5:medium" },
  { name: "scout", filePath: "/agents/scout.md", currentModel: "neuralwatt/nw-flash:off" },
  { name: "unknown-agent", filePath: "/agents/unknown.md", currentModel: "neuralwatt/glm-5.3-flex:low" },
];

describe("planAgentAssignments", () => {
  it("moves the builder onto the flash tracking alias", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const builder = plan.find((p) => p.agent === "builder")!;
    expect(builder.recommended).toBe("neuralwatt/nw-flash:high");
    expect(builder.changed).toBe(true);
    expect(builder.status).toBe("update");
  });

  it("moves the planner onto OpenRouter Claude Opus", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const planner = plan.find((p) => p.agent === "planner")!;
    expect(planner.recommended).toBe("openrouter/~anthropic/claude-opus-latest:medium");
    expect(planner.changed).toBe(true);
    expect(planner.status).toBe("update");
  });

  it("flags a non-allowed current model as unavailable", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const gate = plan.find((p) => p.agent === "milestone-gate")!;
    expect(gate.status).toBe("unavailable");
    expect(gate.recommended).toBe("openrouter/~openai/gpt-astra-latest:medium");
    expect(gate.changed).toBe(true);
  });

  it("accepts an OpenRouter pin that exists in the catalogue", () => {
    const agents = [
      { name: "reviewer", filePath: "/agents/reviewer.md", currentModel: "openrouter/~anthropic/claude-opus-latest:medium" },
    ];
    const plan = planAgentAssignments(agents, MODELS);
    expect(plan[0].status).toBe("ok");
    expect(plan[0].changed).toBe(false);
  });

  it("marks already-correct assignments as unchanged", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const scout = plan.find((p) => p.agent === "scout")!;
    expect(scout.recommended).toBe("neuralwatt/nw-flash:off");
    expect(scout.changed).toBe(false);
    expect(scout.status).toBe("ok");
  });

  it("flags a current model that is not in the catalogue", () => {
    const agents = [{ name: "reviewer", filePath: "/agents/reviewer.md", currentModel: "neuralwatt/nw-large:medium" }];
    const catalogue = MODELS.filter((m) => m.id !== "nw-large");
    const plan = planAgentAssignments(agents, catalogue);
    expect(plan[0].status).toBe("unavailable");
    expect(plan[0].changed).toBe(true);
  });

  it("recommends a model when the agent has none", () => {
    const agents = [{ name: "tester", filePath: "/agents/tester.md" }];
    const plan = planAgentAssignments(agents, MODELS);
    expect(plan[0].status).toBe("missing");
    expect(plan[0].recommended).toBe("neuralwatt/nw-large:low");
    expect(plan[0].changed).toBe(true);
  });

  it("skips agents without a role policy", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const unknown = plan.find((p) => p.agent === "unknown-agent")!;
    expect(unknown.status).toBe("unmanaged");
    expect(unknown.changed).toBe(false);
    expect(unknown.recommended).toBeDefined();
  });

  it("recommends from authed providers only when authed providers are given", () => {
    const agents = [{ name: "milestone-gate", filePath: "/agents/milestone-gate.md", currentModel: "neuralwatt/nw-large:medium" }];
    const plan = planAgentAssignments(agents, MODELS, undefined, new Set(["neuralwatt"]));
    expect(plan[0].recommended).toBe("neuralwatt/nw-large:medium");
    expect(plan[0].status).toBe("ok");
  });

  it("keeps delivery roles unassigned when only OpenRouter is authenticated", () => {
    const agents = [
      { name: "builder", filePath: "/agents/builder.md", currentModel: "neuralwatt/nw-small:low" },
      { name: "milestone-gate", filePath: "/agents/milestone-gate.md" },
    ];
    const plan = planAgentAssignments(agents, MODELS, undefined, new Set(["openrouter"]));
    expect(plan.find((p) => p.agent === "builder")!.status).toBe("unmanaged");
    expect(plan.find((p) => p.agent === "milestone-gate")!.recommended).toBe(
      "openrouter/~openai/gpt-astra-latest:medium",
    );
  });

  it("does not assign models when no allowed provider is authenticated", () => {
    const agents = [{ name: "milestone-gate", filePath: "/agents/milestone-gate.md", currentModel: "neuralwatt/nw-large:medium" }];
    const plan = planAgentAssignments(agents, MODELS, undefined, new Set(["anthropic"]));
    expect(plan[0].recommended).toBe("neuralwatt/nw-large:medium");
    expect(plan[0].changed).toBe(false);
    expect(plan[0].status).toBe("unmanaged");
    expect(plan[0].rationale).toMatch(/no eligible/i);
  });
});

// ---------------------------------------------------------------------------
// Accept / reject / amend decisions
// ---------------------------------------------------------------------------

describe("resolveChanges", () => {
  const plan = planAgentAssignments(AGENTS, MODELS);
  const planner = plan.find((p) => p.agent === "planner")!;
  // builder and milestone-gate also change under the Neuralwatt-only policy.
  const planChange = (decisions: Parameters<typeof resolveChanges>[1]) =>
    resolveChanges(plan, decisions, MODELS).find((change) => change.agent === "planner")!;

  it("accepts the recommended ref and writes it", () => {
    const change = planChange([{ agent: "planner", action: "accept" }]);
    expect(change.agent).toBe("planner");
    expect(change.action).toBe("accept");
    expect(change.write).toBe(true);
    expect(change.modelRef).toBe(planner.recommended);
    expect(change.error).toBeUndefined();
  });

  it("rejects a change and keeps the current model", () => {
    const change = planChange([{ agent: "planner", action: "reject" }]);
    expect(change.write).toBe(false);
    expect(change.modelRef).toBe(planner.currentModel);
  });

  it("amends a change with a caller-supplied ref", () => {
    const change = planChange([
      { agent: "planner", action: "amend", modelRef: "neuralwatt/glm-5.3-flex:high" },
    ]);
    expect(change.write).toBe(true);
    expect(change.modelRef).toBe("neuralwatt/glm-5.3-flex:high");
  });

  it("refuses an amendment that is not a provider/model ref", () => {
    const change = planChange([
      { agent: "planner", action: "amend", modelRef: "not-a-model-ref" },
    ]);
    expect(change.write).toBe(false);
    expect(change.modelRef).toBe(planner.currentModel);
    expect(change.error).toMatch(/invalid/i);
  });

  it("refuses an amendment that is not in the catalogue", () => {
    const change = planChange([
      { agent: "planner", action: "amend", modelRef: "neuralwatt/nonexistent-9" },
    ]);
    expect(change.write).toBe(false);
    expect(change.modelRef).toBe(planner.currentModel);
    expect(change.error).toMatch(/not available/i);
  });

  it("treats a missing decision as a rejection", () => {
    const change = planChange([]);
    expect(change.action).toBe("reject");
    expect(change.write).toBe(false);
  });

  it("only returns managed assignments that propose a change", () => {
    const changes = resolveChanges(
      plan,
      plan.map((p) => ({ agent: p.agent, action: "accept" as const })),
      MODELS,
    );
    expect(changes.map((change) => change.agent)).toEqual(["builder", "planner", "milestone-gate"]);
  });
});

describe("effectiveRefs", () => {
  it("uses the recommended ref for accepted changes and the current ref otherwise", () => {
    const agents: AgentFile[] = [
      { name: "builder", filePath: "/agents/builder.md", currentModel: "neuralwatt/nw-flash:low" },
      { name: "planner", filePath: "/agents/planner.md", currentModel: "neuralwatt/mimo-v2.6-pro-flex:medium" },
      { name: "unknown-agent", filePath: "/agents/unknown.md", currentModel: "neuralwatt/glm-5.3-flex:low" },
    ];
    const plan = planAgentAssignments(agents, MODELS);
    const changes = resolveChanges(plan, [
      { agent: "builder", action: "accept" },
      { agent: "planner", action: "reject" },
    ], MODELS);
    expect(effectiveRefs(plan, changes)).toEqual([
      "neuralwatt/nw-flash:high",
      "neuralwatt/mimo-v2.6-pro-flex:medium",
      "neuralwatt/glm-5.3-flex:low",
    ]);
  });

  it("falls back to the recommendation when a rejected agent had no model", () => {
    const agents: AgentFile[] = [{ name: "tester", filePath: "/agents/tester.md" }];
    const plan = planAgentAssignments(agents, MODELS);
    const changes = resolveChanges(plan, [{ agent: "tester", action: "reject" }], MODELS);
    expect(effectiveRefs(plan, changes)).toEqual(["neuralwatt/nw-large:low"]);
  });
});

// ---------------------------------------------------------------------------
// enabledModels sync
// ---------------------------------------------------------------------------

describe("syncEnabledModels", () => {
  const available: ModelInfo[] = [
    { provider: "neuralwatt", id: "glm-5.3-flex", reasoning: true, contextWindow: 1_000_000, maxTokens: 32_000 },
    { provider: "neuralwatt", id: "mimo-v2.6-pro-flex", reasoning: true, contextWindow: 1_000_000, maxTokens: 32_000 },
    { provider: "anthropic", id: "claude-opus-5.5", reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000 },
    { provider: "openrouter", id: "~anthropic/claude-opus-latest", reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000 },
  ];

  it("drops exact entries that no longer exist", () => {
    const result = syncEnabledModels(
      ["neuralwatt/glm-5.3-flex", "neuralwatt/kimi-k3-flex"],
      available,
      [],
    );
    expect(result.dropped).toEqual(["neuralwatt/kimi-k3-flex"]);
    expect(result.next).toEqual(["neuralwatt/glm-5.3-flex"]);
  });

  it("drops exact entries from other providers", () => {
    const result = syncEnabledModels(
      ["neuralwatt/glm-5.3-flex", "anthropic/claude-opus-5.5"],
      available,
      [],
    );
    expect(result.dropped).toEqual(["anthropic/claude-opus-5.5"]);
    expect(result.next).toEqual(["neuralwatt/glm-5.3-flex"]);
  });

  it("adds required models that are not covered by an existing entry", () => {
    const result = syncEnabledModels(
      ["neuralwatt/glm-5.3-flex"],
      available,
      ["neuralwatt/mimo-v2.6-pro-flex:low", "neuralwatt/glm-5.3-flex:low"],
    );
    expect(result.added).toEqual(["neuralwatt/mimo-v2.6-pro-flex"]);
    expect(result.next).toEqual(["neuralwatt/glm-5.3-flex", "neuralwatt/mimo-v2.6-pro-flex"]);
  });

  it("keeps glob entries that match, and preserves unmatched globs as warnings", () => {
    const result = syncEnabledModels(
      ["neuralwatt/*", "neuralwatt/future-*"],
      available,
      [],
    );
    expect(result.next).toEqual(["neuralwatt/*", "neuralwatt/future-*"]);
    expect(result.keptGlobs).toEqual(["neuralwatt/future-*"]);
    expect(result.dropped).toEqual([]);
  });

  it("dedupes entries and does not add a covered model twice", () => {
    const result = syncEnabledModels(
      ["neuralwatt/glm-5.3-flex", "neuralwatt/glm-5.3-flex", "neuralwatt/*"],
      available,
      ["neuralwatt/glm-5.3-flex:low"],
    );
    expect(result.next).toEqual(["neuralwatt/glm-5.3-flex", "neuralwatt/*"]);
    expect(result.added).toEqual([]);
  });

  it("ignores thinking suffixes on required refs", () => {
    const result = syncEnabledModels([], available, ["neuralwatt/inkling-2-mini:high"]);
    expect(result.added).toEqual(["neuralwatt/inkling-2-mini"]);
  });

  it("keeps and adds OpenRouter entries", () => {
    const result = syncEnabledModels(
      ["neuralwatt/glm-5.3-flex"],
      available,
      ["openrouter/~anthropic/claude-opus-latest:medium"],
    );
    expect(result.dropped).toEqual([]);
    expect(result.added).toEqual(["openrouter/~anthropic/claude-opus-latest"]);
    expect(result.next).toEqual([
      "neuralwatt/glm-5.3-flex",
      "openrouter/~anthropic/claude-opus-latest",
    ]);
  });

  it("does not add required refs from other providers", () => {
    const result = syncEnabledModels(
      ["neuralwatt/glm-5.3-flex"],
      available,
      ["anthropic/claude-opus-5.5:high", "openrouter/~anthropic/claude-opus-latest:low"],
    );
    expect(result.added).toEqual(["openrouter/~anthropic/claude-opus-latest"]);
  });
});

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

describe("formatReview", () => {
  it("states the provider and no-flex policy", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const sync = syncEnabledModels([], MODELS, plan.map((p) => p.recommended));
    const report = formatReview(plan, sync, { applied: false });
    expect(report).toContain("OpenRouter");
    expect(report).toContain("no -flex");
    expect(report).toContain("tracking aliases");
  });

  it("renders each agent's policy rationale from ROLE_POLICIES, not a hardcoded summary", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const sync = syncEnabledModels([], MODELS, plan.map((p) => p.recommended));
    const report = formatReview(plan, sync, { applied: false });
    const managed = plan.filter((a) => a.status !== "unmanaged");
    expect(managed.length).toBeGreaterThan(0);
    for (const assignment of managed) {
      expect(report).toContain(`| ${assignment.agent} |`);
      expect(report).toContain(assignment.rationale);
    }
    // The rendered reasons must be the live ROLE_POLICIES text, not a copy.
    expect(report).toContain(ROLE_POLICIES.builder.rationale);
    expect(report).toContain(ROLE_POLICIES["milestone-gate"].rationale);
  });

  it("includes a row per agent and the config fixes", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const sync = syncEnabledModels([], MODELS, plan.map((p) => p.recommended));
    const report = formatReview(plan, sync, { applied: false });
    expect(report).toContain("| builder |");
    expect(report).toContain("| planner |");
    expect(report).toContain("neuralwatt/nw-flash:high");
    expect(report).toContain("openrouter/~anthropic/claude-opus-latest:medium");
    expect(report).toContain("enabledModels");
    expect(report).toContain("unmanaged");
  });

  it("summarises applied changes", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const sync = syncEnabledModels([], MODELS, plan.map((p) => p.recommended));
    const report = formatReview(plan, sync, { applied: true });
    expect(report).toContain("Snapshots: ~/.pi/agent/snapshots");
    expect(report).not.toContain(".bak");
    expect(report).toMatch(/Applied 3 assignment changes/);
    expect(report).toMatch(/Neuralwatt/);
  });

  it("reports the number of changes actually written", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const sync = syncEnabledModels([], MODELS, plan.map((p) => p.recommended));
    const report = formatReview(plan, sync, { applied: true, appliedChanges: 0 });
    expect(report).toMatch(/Applied 0 assignment changes/);
  });

  it("reports rejected changes during an interactive apply", () => {
    const agents: AgentFile[] = [
      { name: "builder", filePath: "/agents/builder.md", currentModel: "neuralwatt/nw-flash-flex:low" },
      { name: "planner", filePath: "/agents/planner.md", currentModel: "neuralwatt/mimo-v2.6-pro-flex:medium" },
    ];
    const plan = planAgentAssignments(agents, MODELS);
    const sync = syncEnabledModels([], MODELS, plan.map((p) => p.recommended));
    const report = formatReview(plan, sync, {
      applied: true,
      appliedChanges: 1,
      rejectedChanges: 1,
    });
    expect(report).toMatch(/Applied 1 assignment change/);
    expect(report).toMatch(/1 rejected/);
  });
});

// ---------------------------------------------------------------------------
// Standard (non-flex) variants are kept
// ---------------------------------------------------------------------------

describe("standard variants", () => {
  const catalogue: ModelInfo[] = [
    { provider: "neuralwatt", id: "kimi-k3.1-pro", reasoning: true, contextWindow: 1_000_000, maxTokens: 131_072 },
    { provider: "neuralwatt", id: "kimi-k3.1-pro-flex", reasoning: true, contextWindow: 1_000_000, maxTokens: 131_072 },
    { provider: "neuralwatt", id: "nw-large-flex", reasoning: true, contextWindow: 1_000_000, maxTokens: 131_072 },
    { provider: "neuralwatt", id: "glm-5.3", reasoning: true, contextWindow: 1_000_000, maxTokens: 131_072 },
    { provider: "anthropic", id: "claude-opus-5.5", reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000 },
  ];

  it("keeps a standard Neuralwatt entry even when its flex twin exists", () => {
    const result = syncEnabledModels(
      ["neuralwatt/kimi-k3.1-pro", "neuralwatt/kimi-k3.1-pro-flex"],
      catalogue,
      [],
    );
    expect(result.dropped).toEqual([]);
    expect(result.next).toEqual(["neuralwatt/kimi-k3.1-pro", "neuralwatt/kimi-k3.1-pro-flex"]);
  });

  it("keeps globs, -flex entries, and standard entries without a twin unchanged", () => {
    const result = syncEnabledModels(
      ["neuralwatt/kimi-*", "neuralwatt/nw-large-flex", "neuralwatt/glm-5.3"],
      catalogue,
      [],
    );
    expect(result.dropped).toEqual([]);
    expect(result.next).toEqual(["neuralwatt/kimi-*", "neuralwatt/nw-large-flex", "neuralwatt/glm-5.3"]);
  });

  it("does not suggest pruning standard variants in the report", () => {
    const plan = planAgentAssignments(AGENTS, MODELS);
    const sync = syncEnabledModels(["neuralwatt/kimi-k3.1-pro"], MODELS, plan.map((p) => p.recommended));
    const report = formatReview(plan, sync, { applied: false });
    expect(report).not.toContain("pruned");
    expect(report).toContain("neuralwatt/kimi-k3.1-pro");
  });
});
