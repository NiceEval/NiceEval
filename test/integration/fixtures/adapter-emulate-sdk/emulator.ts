import { createEmulator } from "emulate";

export type SdkEmulateFormat = "openai-chat" | "openai-responses" | "anthropic-messages";

export interface SdkEmulateMatch {
  readonly model?: string;
  readonly format?: SdkEmulateFormat;
  readonly stream?: boolean;
  readonly textContains?: string;
  readonly tool?: string;
  readonly hasToolResult?: boolean;
}

export type SdkEmulateReply =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "tool_call"; readonly name: string; readonly arguments: Record<string, unknown> };

export type SdkEmulateFault =
  | { readonly kind: "disconnect"; readonly afterChunks: number }
  | { readonly kind: "stall"; readonly afterChunks: number; readonly stallMs: number };

export type SdkEmulateRule = {
  readonly id: string;
  readonly match: SdkEmulateMatch;
  readonly times?: number;
} & (
  | {
      readonly error: {
        readonly status: number;
        readonly message: string;
        readonly headers?: Readonly<Record<string, string>>;
      };
      readonly reply?: never;
      readonly fault?: never;
    }
  | {
      readonly reply: readonly SdkEmulateReply[];
      readonly fault?: SdkEmulateFault;
      readonly error?: never;
    }
);

export interface EmulateCallPart {
  readonly type: string;
  readonly text?: string;
  readonly name?: string;
  readonly callId?: string;
  readonly output?: string;
}

export interface EmulateCallMessage {
  readonly role: string;
  readonly parts: readonly EmulateCallPart[];
}

export interface EmulateCallReference {
  readonly id: string;
  readonly kind: string;
  readonly resolved: boolean;
}

export interface EmulateCallRecord {
  readonly seq: number;
  readonly time: string;
  readonly format: string;
  readonly path: string;
  readonly model: string;
  readonly stream: boolean;
  readonly messages: readonly EmulateCallMessage[];
  readonly tools: readonly { readonly name: string }[];
  readonly previousResponseId?: string;
  readonly references: readonly EmulateCallReference[];
  readonly status: number;
  readonly fault: string;
  readonly delivery: string;
  readonly matched: { readonly id?: string; readonly remaining?: number | null; readonly default?: string } | null;
}

export interface StartedSdkEmulator {
  readonly url: string;
  readonly baseUrl: string;
  readonly gatewayBaseUrl: string;
  calls(): Promise<readonly EmulateCallRecord[]>;
  clearCalls(): Promise<void>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function startSdkEmulator(rules: readonly SdkEmulateRule[]): Promise<StartedSdkEmulator> {
  const emulator = await createEmulator({
    service: "ai",
    port: 0,
    seed: { ai: { strict: true, rules } },
  });

  return {
    url: emulator.url,
    baseUrl: `${emulator.url}/v1`,
    gatewayBaseUrl: `${emulator.url}/v4/ai`,
    async calls(): Promise<readonly EmulateCallRecord[]> {
      const response = await fetch(`${emulator.url}/_ai/calls`);
      if (!response.ok) throw new Error(`Cannot read emulate calls: HTTP ${response.status}`);
      const payload: unknown = await response.json();
      if (!Array.isArray(payload)) throw new Error("Expected array from /_ai/calls");
      return payload as readonly EmulateCallRecord[];
    },
    async clearCalls(): Promise<void> {
      const response = await fetch(`${emulator.url}/_ai/calls`, { method: "DELETE" });
      if (!response.ok) throw new Error(`Cannot clear emulate calls: HTTP ${response.status}`);
    },
    async reset(): Promise<void> {
      const response = await fetch(`${emulator.url}/_ai/reset`, { method: "POST" });
      if (!response.ok) throw new Error(`Cannot reset emulate state: HTTP ${response.status}`);
    },
    close: () => emulator.close(),
  };
}
