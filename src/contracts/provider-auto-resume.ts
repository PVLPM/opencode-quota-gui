/**
 * Providers that can supply auto-resume evidence, in provider-registration
 * order. Settings help copy is browser-layer code and must not import the
 * provider metadata module, so each entry is mirrored here by canonical
 * provider id; the label rides along only to name the mark in its tooltip.
 * `tests/lib.provider-metadata.test.ts` fails if either drifts from the
 * registration metadata.
 */
export const AUTO_RESUME_SUPPORTED_PROVIDERS = [
  { id: "claude-agent", label: "Claude Agent" },
  { id: "copilot", label: "Copilot" },
  { id: "openai", label: "OpenAI" },
  { id: "synthetic", label: "Synthetic" },
  { id: "chutes", label: "Chutes" },
  { id: "zai", label: "Z.ai" },
  { id: "zhipu", label: "Zhipu" },
  { id: "nanogpt", label: "NanoGPT" },
  { id: "minimax-coding-plan", label: "MiniMax Token Plan" },
  { id: "minimax-china-coding-plan", label: "MiniMax Token Plan (CN)" },
  { id: "xai", label: "xAI" },
  { id: "opencode-go", label: "OpenCode Go" },
  { id: "opencode", label: "OpenCode Zen" },
  { id: "ollama-cloud", label: "Ollama Cloud" },
] as const;
