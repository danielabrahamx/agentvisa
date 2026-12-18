export interface BrowserOptions {
  permitted(): boolean;
  /** Only literal `true` adds hints. Alone it adds only the WebDriver bit on permitted views. */
  automationHints?: boolean;
  /** `1` with `automationHints: true` and `signal` adds the experimental hints. Set it only after a fresh opt-in, for a receiver that accepts them. */
  hintVersion?: 1;
  /** Aborting stops the instance at once and discards queued events. Reconsent needs a new instance. */
  signal?: AbortSignal;
  actions?: string[];
  views?: string[];
  view?(): string | undefined;
}
export interface BrowserObserver {
  begin(action: string): string | undefined;
  attempt(action: string): string | undefined;
  result(action: string, kind: 'ui_success' | 'ui_failure' | 'validation', detail?: {
    attempt?: string; quantity?: number;
    code?: 'required' | 'format' | 'range' | 'network' | 'unavailable' | 'invalid';
  }): void;
  navigate(): void;
  flush(): Promise<void>;
  stop(): void;
  stats: { delivered: number; dropped: number };
}
export function startObserve(options: BrowserOptions): BrowserObserver;
