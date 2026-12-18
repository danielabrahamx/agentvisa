import type { JsonWebKey } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';

export interface PlatformEvidence {
  actor: 'agent' | 'fetch' | 'crawler' | 'automation' | 'human';
  provider?: 'OpenAI' | 'Anthropic' | 'Perplexity';
  via: 'signature' | 'infrastructure' | 'provider_check';
}
export type BusinessResult = { action: string; attempt?: string; quantity?: number } & (
  | { outcome: 'completed'; receipt: string }
  | { outcome: 'started' | 'updated' | 'refused' | 'denied' | 'pending' | 'error' | 'timeout' |
      'validation' | 'route_required' | 'eligibility_required'; receipt?: never }
);
type Challenge = 'issued' | 'passed' | 'failed' | 'unresolved';
type Context = { session?: string; identity?: PlatformEvidence };
type Action = { action: string; attempt: string };
export type ObservationInput = { id: string; at: number } & (
  | (Context & { source: 'business'; result: BusinessResult })
  | (Context & Partial<Action> & { source: 'edge'; outcome: Challenge | 'blocked' })
  | (Context & Action & { source: 'captcha'; outcome: Challenge })
  | (Context & Action & { source: 'mcp' | 'webmcp'; outcome: 'invoked' })
  | { source: 'analytics'; session?: string; outcome: 'sent' | 'reported'; join: string; campaign?: string }
);
type Source = 'edge' | 'captcha' | 'mcp' | 'webmcp' | 'analytics';
type Status = 'connected' | 'sampled' | 'stale' | 'unsupported' | 'disconnected';
type Step = { label: string; kind?: string; outcome?: string; action: string };
type SignatureProvider = 'OpenAI' | 'Amazon' | 'Anthropic' | 'Perplexity';
export interface WebBotAuthDirectory {
  /** Exact HTTPS key directory URL named in Signature-Agent. Fetched in the background unless keys are pinned. */
  url: string;
  /** Operator-pinned public Ed25519 or RSA JWKs (1 to 32). Pinned keys are never fetched or rotated. */
  keys?: JsonWebKey[];
  /** Fixed signer name. Alone it adds signer evidence, never a role. */
  provider?: SignatureProvider;
  /** Explicit role. Only a directory with an actor makes a verified signed request. */
  actor?: 'agent' | 'crawler' | 'fetch';
}
export type HeaderAnomaly = 'ua_ch_mismatch' | 'sec_fetch_inconsistent' | 'header_profile_anomalous';
export interface ObserveOptions {
  site: string;
  origin: string;
  database: string;
  authorize?(req: IncomingMessage, res: ServerResponse): boolean | Promise<boolean>;
  enabled?: boolean;
  browser?: boolean;
  retentionDays?: number;
  maxEvents?: number;
  idleMinutes?: number;
  now?(): number;
  include?(req: IncomingMessage): boolean;
  consent?(req: IncomingMessage): boolean;
  session?(req: IncomingMessage): string | undefined;
  identify?(req: IncomingMessage): PlatformEvidence | undefined;
  assistantChecks?: boolean | { clientAddress(req: IncomingMessage): string | undefined };
  /** Verify Web Bot Auth signatures after the response against 1 to 16 configured directories. */
  webBotAuth?: { directories: WebBotAuthDirectory[] };
  /** Mark otherwise unknown requests with inconsistent browser headers as suspected automation. Default false. */
  headerChecks?: boolean;
  /** Record root favicon requests as an aggregate resource class. Default false. */
  favicon?: boolean;
  routes?: string[];
  actions?: string[];
  views?: string[];
  campaigns?: string[];
  journey?: Step[];
  sources?: Partial<Record<Source, Status>>;
  goal?: string;
  basket?: string;
  checkout?: string;
}
export interface Observation {
  v: 1; at: number; received: number; id: string; kind: string; source: string;
  session?: string; request?: string; page?: string; attempt?: string; receipt?: string;
  action?: string; outcome?: string; quantity?: number; channel?: string; code?: string;
  actor?: string; provider?: string; confidence?: string; evidence?: string; reason?: string;
  rule?: string; conflict?: boolean; claim?: string; reference?: string;
  service?: string;
  purpose?: 'training' | 'search' | 'retrieval' | 'interactive' | 'preview' | 'monitoring' | 'collection' | 'other' | 'unknown';
  resource?: 'robots' | 'sitemap' | 'feed' | 'document' | 'image' | 'media' | 'asset' | 'prefetch' | 'favicon' | 'other';
  destination?: 'home' | 'product' | 'collection' | 'article' | 'search' | 'cart' | 'checkout' | 'api' | 'resource' | 'other';
  feed?: string;
  webdriver?: true;
  /** Opt-in shadow browser hints. Never identity evidence; absence is not proof of a person. */
  uaDataMismatch?: true; mouseTeleport?: true; untrusted?: true; programmaticFill?: true;
  latency?: 'lt250ms' | '250ms_1s' | '1s_3s' | '3s_10s' | 'gt10s';
  anomalies?: HeaderAnomaly[];
  signerVerified?: true; signer?: SignatureProvider;
  /** Coarse codes from a trusted edge log import. Never identity evidence. */
  edgeEvidence?: string[];
  route?: string; method?: string; status?: number; ms?: number; interrupted?: boolean;
  join?: string; campaign?: string;
}
export interface Observer {
  handle(req: Http2ServerRequest, res: Http2ServerResponse): boolean;
  handle(req: IncomingMessage, res: ServerResponse): boolean;
  middleware(req: IncomingMessage, res: ServerResponse, next: () => void): void;
  link(req: IncomingMessage | Http2ServerRequest, session: string): void;
  outcome(req: IncomingMessage | Http2ServerRequest, input: BusinessResult): boolean;
  record(input: ObservationInput): boolean;
  forget(session: string): boolean;
  /** Refreshes provider lists and unpinned signature directories outside the shop path. */
  refreshAssistantChecks(): Promise<void>;
  /** Resolves when submitted signature verifications have committed their rows. */
  drainSignatures(): Promise<void>;
  read(): {
    site: string; now: number; events: Observation[];
    health: { storage: string; bindingMismatch?: true; sqliteUnavailable?: true; dropped: number; rejected: number; evicted: number; duplicates: number;
      capture: { hostMismatch: number; excluded: number; callbackErrors: number; requests: number; lastRequestAt?: number };
      assistantChecks: Record<string, { state: 'loading' | 'ready' | 'degraded' | 'unavailable' | 'stale'; checkedAt?: number; shared?: true }> };
    config: { browser: boolean; mapped: boolean; authorized: boolean; linking: boolean; session: boolean;
      merchantChecks: boolean; headerChecks: boolean; favicon: boolean; webBotAuth: boolean; journey: Step[]; retentionDays: number; maxEvents: number;
      idleMinutes: number; sources: Record<Source, Status>; goal?: string; basket?: string; checkout?: string };
  };
  close(): void;
}
export function createObserver(options: ObserveOptions): Observer;
