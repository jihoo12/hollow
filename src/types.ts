/** Shapes shared across modules: chat messages, tool specs and sessions. */

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface TokenUsage {
  input_tokens?: number;
  cached_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
}

export interface Message {
  role: string; // "system" | "user" | "assistant" | "tool"
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_items?: unknown[]; // opaque Responses API items, sent back as they came
  usage?: TokenUsage;
  speaker?: string; // which delegate wrote a sub-agent message (or legacy group-chat message)
  activity?: ToolActivity[]; // what a delegated external agent's tools did while it wrote this message
  subagent?: Message[]; // on a task's tool message: what the sub-agent did, for display
  [key: string]: unknown;
}

/** One tool call another agent made, kept for display. */
export interface ToolActivity {
  name: string;
  detail: string;
  result: string;
  subagent?: Message[]; // a sub-agent this call ran (claude's Task tool), for display
}

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type ToolArgs = Record<string, unknown>;
/** What a tool's run(args, ctx) gets besides its arguments. */
export interface ToolContext {
  /** Aborts when the user stops the turn (Ctrl+C or Stop). The harness stops waiting either way. */
  signal?: AbortSignal;
  /** The folder the turn works in (bash commands run here). */
  cwd: string;
  /** Seconds a bash command may run, for tools that run commands of their own. */
  timeout: number;
  /** Show a progress line to the user (not sent to the model). */
  log(text: string): void;
}
export type Handler = (args: ToolArgs, ctx: ToolContext) => unknown;
export type Handlers = Record<string, Handler>;

export interface Session {
  id: string;
  model: string;
  auth_mode: string;
  created_at: string;
  updated_at: string | null;
  messages: Message[];
  effort?: string;
  profile?: string;
  [key: string]: unknown;
}

export type TextCallback = (text: string) => void;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/** Command-line options. Front ends change model, effort, profile and confirm while running. */
export interface Args {
  prompt: string[];
  model: string | null;
  effort: string | null;
  baseUrl: string | null;
  apiKey: string;
  auth: "auto" | "api-key" | "oauth";
  clientId: string | null;
  oauthPort: number;
  system: string | null;
  promptFile: string | null;
  profile: string | null;
  profilesDir: string;
  sessionsDir: string;
  maxSteps: number | null;
  timeout: number;
  contextWarn: number | null;
  confirm: boolean;
  json: boolean;
  web: boolean;
  port: number | null;
  noBrowser: boolean;
  resume: string | null; // null: new session, "": latest, else an ID or prefix
  sessions: boolean;
  graph: boolean;
  build: string | null; // null: not building, "": build all stale/pending, else target node ID
  verify: string | null; // null: not verifying, "": verify all, else target node ID
  force: boolean;
  auto: boolean; // autonomous mission mode: Plan -> Execute -> Verify -> Review -> Repair
  reviewer: "auto" | "hollow" | "claude" | "agy";
  maxRounds: number;
  eval: string | null; // a folder of task files
  repeat: number;
  concurrency: number;
  login: boolean;
  logout: boolean;
  models: boolean;
  help: boolean;
}
