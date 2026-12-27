export type OpenCodeSessionRequestKind = 'primary' | 'compaction' | 'title' | 'generate';

export interface OpenCodeModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface OpenCodeModelRequestEvent {
  readonly sessionID: string;
  readonly agent: string;
  readonly model: OpenCodeModelRef;
  readonly kind: OpenCodeSessionRequestKind;
  baseURL?: string;
  headers: Record<string, string>;
}

export interface OpenCodeSessionInfo {
  readonly id: string;
  readonly title?: string;
  readonly parentID?: string;
  readonly location?: {
    readonly directory?: string;
    readonly workspaceID?: string;
  };
}

export interface OpenCodeCommandInvocation {
  readonly sessionID: string;
  readonly prompt: {
    readonly text: string;
  };
  readonly delivery?: string;
}

export interface OpenCodeCommandDefinition {
  readonly name: string;
  readonly description?: string;
  readonly execute: (input: OpenCodeCommandInvocation) => Promise<void>;
}

export interface OpenCodeCommandEditor {
  add(definition: OpenCodeCommandDefinition): void;
}

export interface OpenCodeRegistration {
  dispose(): Promise<void>;
}

export interface OpenCodeEvent {
  readonly type: string;
  readonly data?: Record<string, unknown>;
}

export interface OpenCodePluginContext {
  readonly app?: {
    readonly version?: string;
    readonly name?: string;
  };
  readonly location?: {
    readonly directory?: string;
    readonly workspaceID?: string;
    readonly project?: {
      readonly id?: string;
      readonly directory?: string;
      readonly canonical?: string;
    };
  };
  readonly options?: Record<string, unknown>;
  readonly session: {
    hook(
      name: 'model.request',
      callback: (event: OpenCodeModelRequestEvent) => Promise<void> | void,
    ): Promise<OpenCodeRegistration>;
    get?(
      input: { readonly sessionID: string },
      options?: { readonly signal?: AbortSignal },
    ): Promise<OpenCodeSessionInfo | undefined>;
    synthetic?(input: {
      readonly sessionID: string;
      readonly text: string;
      readonly description?: string;
      readonly resume?: boolean;
    }): Promise<unknown>;
  };
  readonly command?: {
    transform(callback: (editor: OpenCodeCommandEditor) => void): Promise<OpenCodeRegistration>;
  };
  readonly event?: {
    subscribe(options?: {
      readonly types?: readonly string[];
      readonly signal?: AbortSignal;
    }): AsyncIterable<OpenCodeEvent>;
  };
}

export type OpenCodePluginCleanup = () => Promise<void> | void;

export interface OpenCodePluginDefinition {
  readonly id: string;
  readonly setup: (
    ctx: OpenCodePluginContext,
  ) => Promise<OpenCodePluginCleanup | undefined> | OpenCodePluginCleanup | undefined;
}
