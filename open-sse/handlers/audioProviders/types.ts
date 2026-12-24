export interface AudioCredentials {
  accessToken?: string;
  providerSpecificData?: Record<string, unknown> & { chatgptAccountId?: string };
  [key: string]: unknown;
}

export interface AudioContext {
  credentials: AudioCredentials;
  signal?: AbortSignal | null;
}

export interface AudioAdapter {
  generate(body: Record<string, unknown>, context: AudioContext): Promise<{ bytes: Uint8Array<ArrayBuffer>; format: string }>;
}
