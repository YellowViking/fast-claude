// Runtime-only Language Model API fields that VS Code 1.150 passes through without an API proposal,
// declared optional so the code stays honest when they are absent. Never use `enabledApiProposals`:
// stable VS Code empties it for marketplace extensions. Copied from release/1.150 chatProvider.d.ts.
// (This file is a global script, so `declare module 'vscode'` merges into @types/vscode.)

declare module 'vscode' {
  export interface ProvideLanguageModelChatResponseOptions {
    /** Values chosen in the model picker for the model's `configurationSchema`. */
    readonly modelConfiguration?: { readonly [key: string]: unknown };
    /** Extension id of the caller, or 'core'. */
    readonly requestInitiator?: string;
  }

  export interface LanguageModelChatInformation {
    /** Enum properties render as "configure model" submenus in the picker. */
    readonly configurationSchema?: {
      readonly properties?: {
        readonly [key: string]: Readonly<Record<string, unknown>> & {
          readonly enumItemLabels?: readonly string[];
          readonly group?: string;
        };
      };
    };
  }
}
