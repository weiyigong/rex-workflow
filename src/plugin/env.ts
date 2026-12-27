/**
 * Rex starts a plugin with the server's environment, which can hold the tokens of whoever started it.
 * The plugin runs `rex` only, so it keeps none of them.
 */
const PROVIDERS = /^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|CLAUDE|CODEX|ANTIGRAVITY|AGY|AZURE|AWS|MISTRAL|GROQ|XAI|DEEPSEEK|OPENROUTER|HF|HUGGINGFACE)(_|$)|^(CLAUDECODE|AI_AGENT)$/;
const SECRETS = /(^|_)(API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|ACCESS_KEY)(_|$)/;
/** Which pane or workflow step the server was started from. The plugin is in neither. */
const PLACE = /^(REX_BLOCK|REX_SESSION|REX_CLIENT|REX_WF_(NODE|TICKET|RUN|RUN_REPO))$/;

/** Deletes them from `env` itself, so that no child gets them either. Returns the names. */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const gone = Object.keys(env).filter((k) => {
    const name = k.toUpperCase();
    return PROVIDERS.test(name) || SECRETS.test(name) || PLACE.test(name);
  });
  for (const k of gone) delete env[k];
  return gone;
}
