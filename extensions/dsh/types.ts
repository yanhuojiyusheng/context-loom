/**
 * Minimal structural, type-only declarations matching DeepSeek Harness (DSH) and Cordis runtime
 * contracts. Keeping these type-only ensures the compiled plugin carries zero runtime dependency
 * on `@deepseek-ai/*` packages.
 */

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaIssue> };

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardSchemaResult<Output>;
  };
}

export interface DshSessionHeader {
  readonly id?: string;
  readonly cwd?: string;
  readonly parentSession?: string;
  readonly origin?: string;
  readonly agentPreset?: string;
}

export interface DshSession {
  readonly id: string;
  readonly header?: DshSessionHeader;
}

export interface DshSessionStore {
  get(id: string): DshSession | undefined;
}

export interface DshSessionTitleSnapshot {
  readonly title: string;
}

export interface DshSessionTitleService {
  get(session: DshSession): DshSessionTitleSnapshot | undefined;
}

export interface DshGenerateOptions {
  readonly provider: string;
  readonly model: string;
  readonly sessionId?: string;
  readonly purpose?: string;
  readonly signal?: AbortSignal;
}

export type DshCommandResult =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string };

export interface DshCommandInvocation {
  readonly commandId: string;
  readonly agent?: {
    readonly session?: {
      readonly id?: string;
    };
  };
  readonly rawInput: string;
  readonly signal?: AbortSignal;
}

export interface DshCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly input?: {
    readonly hint: string;
    readonly attachments?: boolean;
  };
  readonly handler: (
    invocation: DshCommandInvocation,
  ) => DshCommandResult | Promise<DshCommandResult>;
}

export interface DshCommandRuntime {
  register(definition: DshCommandDefinition): () => void;
}

export interface DshEventListenerOptions {
  readonly global?: boolean;
  readonly prepend?: boolean;
}

export interface DshCordisContext {
  readonly commands?: DshCommandRuntime;
  get(name: 'sessions'): DshSessionStore | undefined;
  get(name: 'sessionTitle'): DshSessionTitleService | undefined;
  get(name: 'commands'): DshCommandRuntime | undefined;
  get(name: string): unknown;
  on(
    event: 'llm/stream',
    listener: (
      options: DshGenerateOptions,
      next: () => AsyncIterable<unknown>,
    ) => AsyncIterable<unknown>,
    options?: DshEventListenerOptions,
  ): () => void;
  effect(callback: () => void | (() => void | Promise<void>), label?: string): () => void;
  inject(services: readonly string[], callback: (ctx: DshCordisContext) => void): unknown;
}
