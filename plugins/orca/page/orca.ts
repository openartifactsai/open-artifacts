/** The parts of `window.orca`, the API Orca gives a plugin's page, that this page uses. */
export interface OrcaFrame {
  /** Orca's language, once it said hello. */
  readonly locale: string;
  host: { has(method: string): boolean };
  /** `theme`: Orca's colours, or its light or dark look, changed (also once with its hello). */
  on(event: 'theme', listener: (payload: { colorScheme: 'light' | 'dark' }) => void): { dispose(): void };
  plugin: { request(name: string, input?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> };
  /** Desktop app only. Both need a click or a key press a moment ago. */
  shell?: { openExternal(url: string): Promise<{ opened: boolean }> };
  files?: { saveAs(options: { suggestedName?: string; mimeType?: string; data: ArrayBuffer | string }): Promise<{ status: 'saved' | 'cancelled' }> };
}

declare global {
  interface Window {
    orca?: OrcaFrame;
  }
}
