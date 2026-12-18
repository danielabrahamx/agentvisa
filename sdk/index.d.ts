import type { z } from 'zod';
export type Awaitable<T> = T | Promise<T>;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ImmutableJson = null | boolean | number | string | readonly ImmutableJson[] | { readonly [key: string]: ImmutableJson };
export type Environment = 'local-demo' | 'public-demo' | 'isolated-test' | 'private-staging' | 'production';
export interface PublicJwk { kty: 'EC'; crv: 'P-256'; x: string; y: string }
export interface RuntimeJwk { kty: 'OKP'; crv: 'Ed25519'; x: string }
export interface Display { title?: string; summary?: string; lines?: string[]; fields?: { label: string; value: string }[] }
export interface Revisions { policyVersion: number; resourceRevisions: Record<string, number | null> }
export interface RevisionScope { requestId: string | null; sessionBinding: string | null; resourceKeys: readonly string[] }
export type RevisionResolver = (scope: RevisionScope) => Awaitable<Revisions>;
export interface ClientOptions { endpoint: string; credential: string; vendorOrigin: string; environment: Environment; resolveRevisions: RevisionResolver; loopbackTest?: boolean; timeoutMs?: number }
export class Failure extends Error { constructor(code: string, message: string, status?: number); code: string; status: number }
export interface PlatformSession { hostUserId?: string; sessionToken: string; sessionBinding: string; expiresAt: number }
export interface AuthorityTrustProfile { protocol: 'agentvisa-semaphore/1'; issuer: string; epoch: string; issuerOrigin: string; snapshotUrl: string; jwk: PublicJwk; authority?: { version: 'agentvisa-authority/1'; providerId: string; attestationJwk: PublicJwk } }
export interface MembershipStatus { available: boolean; version: number | null; epoch: string; root: string | null; members: number; expiresAt: number | null }
export interface ExecutionIdentity { requestId: string; attemptId: string; permitId: string; executionGeneration: number; policyVersion: number; resourceRevisions: Revisions['resourceRevisions']; tool: string; args: JsonValue; sessionBinding: string }
export type ExecutionRecord = ExecutionIdentity & ({ state: 'closed' } | { state: 'committed'; outcome: JsonValue });
export const executionStoreIdSchema: z.ZodType<string>;
export const executionLedgerSchema: z.ZodType<ExecutionRecord[]>;
export interface ExecutionState { executionStoreId?: string; executionLedger?: ExecutionRecord[] }
export type ExecutionContext = Readonly<Omit<ExecutionIdentity, 'args' | 'resourceRevisions'> & { args: ImmutableJson; resourceRevisions: Readonly<Revisions['resourceRevisions']>; cid: string; authorization: 'agentvisa-permit' | 'merchant-policy'; at: number; claimExpiresAt: number; executionStoreId: string }>;
export type ExecutorContext<State extends ExecutionState = ExecutionState> = ExecutionContext & { commit(mutate: (state: State, at: number) => JsonValue): Awaitable<JsonValue> };
export type Executor<State extends ExecutionState = ExecutionState> = (context: ExecutorContext<State>) => JsonValue | Promise<JsonValue>;
export type BusinessEvidence = ({ readonly state: 'unknown' | 'closed' } | { readonly state: 'committed'; readonly outcome: JsonValue }) & { readonly __businessEvidence: unique symbol };
export interface ExecutionStore<State extends ExecutionState = ExecutionState> { storeId(): Awaitable<string>; bind(context: ExecutionContext): ExecutorContext<State>; recover(context: ExecutionContext, close?: boolean): Awaitable<BusinessEvidence> }
export function createExecutionStore<State extends ExecutionState>(options: { transact<Result>(work: (state: State, at: number) => Result): Awaitable<Result>; resolveRevisions(state: State, context: ExecutionContext): Revisions }): ExecutionStore<State>;
export type AutonomousActionInput<State extends ExecutionState = ExecutionState> = Revisions & { sessionToken: string; hostUserId?: string; attemptId: string; tool: string; args: JsonValue; requiresApproval: boolean; display?: Display; authorityMode?: 'eligible-owner' | 'platform-account'; accountLinkRef?: string | null } & ({ execute: Executor<State>; executionStore: ExecutionStore<State> } | { execute?: never; executionStore?: never });
export interface RequestEnvelope { input: { requestId: string; grantToken: string; requestPublicKey: RuntimeJwk }; proof: string }
export interface RoutedRequest { sessionToken?: string; envelope: RequestEnvelope }
export interface DeliveryAcknowledgement { requestId: string; grantId: string; challengeHash: string; state: 'delivered'; version: number }
export type DeliveryState = 'pending' | 'leased' | 'acknowledged' | 'cancelled';
export interface DeliveryStatus { state: DeliveryState | 'unattached'; acknowledgement: DeliveryAcknowledgement | null }
export type AgentVisaProtocol = 'agentvisa-approval/3';
export type AgentVisaRequirement = 'human-approval' | 'age-gte-18';
export type AgentVisaNotice<Requirement extends AgentVisaRequirement = AgentVisaRequirement> = {
  readonly protocol: AgentVisaProtocol;
  readonly requirement: Requirement;
  readonly connectUrl: string;
  readonly message: string;
};
export interface ActionStatusBase { requestId: string; cid: string; expiresAt: number; approvalDeadline: number; approvedAt: number | null; executionDeadline: number | null; delivery: DeliveryStatus }
export type RouteRequiredStatus = ActionStatusBase & AgentVisaNotice<'human-approval'> & { status: 'route_required'; approval: 'not-granted'; intentToken: string; vendorOrigin: string; retry: { tool: string; attemptId: string } };
export type RouteRequiredInput = Omit<RouteRequiredStatus, keyof AgentVisaNotice> & Partial<AgentVisaNotice<'human-approval'>>;
export type AutonomousApprovalStatus = RouteRequiredStatus | (ActionStatusBase & ({ status: 'execution_in_progress'; approval: 'granted' } | { status: 'consumed'; approval: 'granted'; outcome: JsonValue } | { status: 'reconciliation_required'; approval: 'not-granted'; reason: string; execution: 'blocked'; blockedReason: 'reconciliation_required' } | { status: 'declined' | 'expired' | 'invalidated'; approval: 'not-granted'; reason: string | null } | { status: 'approved' | 'approval_pending'; approval: 'not-granted'; execution: 'blocked'; blockedReason: 'execution_unavailable' | 'decision_provider_unavailable' }));
export interface ExecutedAction { status: 'ok'; recovered: boolean; requestId: string; cid: string; approval: 'granted' | 'not-required'; outcome: JsonValue }
export interface ExecutionInProgress { status: 'execution_in_progress'; requestId: string; approval: 'granted' }
export type AutonomousActionResult = AutonomousApprovalStatus | ExecutedAction | ExecutionInProgress | { status: 'allowed'; approval: 'not-required' };
export type ReconciliationResult = { status: 'consumed'; requestId: string; generation: number; outcome: JsonValue; recovered: boolean } | { status: 'invalidated'; reason: 'aborted_no_effect'; requestId: string; generation: number } | { status: 'reconciliation_required'; reason: string | null; requestId: string; generation: number };
export interface ExecutionStatus { requestId: string; state: 'pending' | 'approved' | 'executing' | 'consumed' | 'reconciliation_required' | 'declined' | 'expired' | 'invalidated'; executionGeneration: number; executionStoreId: string | null; permitExpiresAt: number | null; outcome: JsonValue; reason: string | null }
export interface EligibilityEnvelope { input: { requestId: string; eligibilityToken: string; requestPublicKey: RuntimeJwk }; proof: string }
export interface EligibilityLookupEnvelope { input: { requestId: string }; proof: string }
export interface EligibilityChallengeEnvelope { input: RequestEnvelope['input'] & { attemptId: string; tool?: string; claim?: 'age-gte-18' }; proof: string }
export interface EligibilityResult { status: 'eligibility_satisfied'; resultId: string; requestId: string; claim: 'age-gte-18'; humanApproved: false; checkedAt: number; expiresAt: number }
export type EligibilityLookupResult = EligibilityResult & { currentlyValid: boolean; historicalOnly: boolean };
export interface EligibilityRequired { status: 'eligibility_required'; mode: 'eligibility-only'; requestId: string; attemptId: string; challengeToken: string; vendorOrigin: string; expiresAt: number }
export type EligibilityRequiredNotice = EligibilityRequired & AgentVisaNotice<'age-gte-18'>;
export type AgentVisaBoundaryInput =
  | AutonomousActionResult
  | RouteRequiredInput
  | EligibilityRequired
  | EligibilityResult
  | EligibilityLookupResult
  | { status: 'declined' | 'expired' | 'invalidated'; reason: string | null; approval: 'not-granted' }
  | { status: 'approval_pending'; requestId: string; cid: string; approval: 'not-granted' };
export type AgentVisaBoundaryBody<Input extends AgentVisaBoundaryInput = AgentVisaBoundaryInput> =
  Input extends RouteRequiredInput
    ? Omit<Input, keyof AgentVisaNotice> & AgentVisaNotice<'human-approval'>
    : Input extends EligibilityRequired
      ? Input & EligibilityRequiredNotice
      : Input;
type MutableJsonRecord<T> = T extends object ? { -readonly [K in keyof T]: T[K] } : never;
export type McpTextContent = { type: 'text'; text: string };
export type McpToolResult<Input extends AgentVisaBoundaryInput = AgentVisaBoundaryInput> =
  Input extends AgentVisaBoundaryInput
    ? {
        isError: Input['status'] extends 'ok' | 'allowed' | 'consumed'
          ? false
          : Input['status'] extends 'eligibility_satisfied'
            ? boolean
            : true;
        content: [McpTextContent];
        structuredContent: MutableJsonRecord<AgentVisaBoundaryBody<Input>>;
      }
    : never;
export function toMcpToolResult<Input extends AgentVisaBoundaryInput>(result: Input): McpToolResult<Input>;
export function agentVisaToolHint(requirement: AgentVisaRequirement): string;
export interface OperationStatus { protocol: 'agentvisa-approval/3'; version: 'agentvisa-operation-status/1'; operationId: string; requestId: string; grantId: string; status: 'pending' | 'approved' | 'declined' | 'expired' | 'invalidated' | 'completed' | 'reconciliation_required' | 'unknown'; retryable: boolean; reason: string | null; approvalDeadline: number; executionDeadline: number | null; delivery: { authority: 'vendor'; state: DeliveryState | 'unattached' | 'unknown' }; decision: { authority: 'companion'; state: 'pending' | 'approved' | 'declined' | 'unknown' }; execution: { authority: 'vendor'; state: 'completed'; outcome: JsonValue } | { authority: 'vendor'; state: 'not_started' | 'executing' | 'reconciliation_required' | 'unknown'; outcome: null } }
export type HostSessionRevocation = ({ sessionToken: string } | { sessionBinding: string } | { hostUserId: string }) & { reason?: string };
export interface HostedClient {
  readonly approvalFlow: 'autonomous'; readonly companionOrigin: string; readonly jwk: PublicJwk; readonly issuerTrust: AuthorityTrustProfile;
  events(): readonly never[];
  membershipStatus(): MembershipStatus;
  refreshMetadata(): Promise<MembershipStatus>;
  keyDocument(): string;
  close(): Promise<void>;
  createSession(input: { expiresAt: number; hostUserId?: string }): Promise<PlatformSession>;
  authenticateSession(sessionToken: string): Promise<Omit<PlatformSession,'sessionToken'>>;
  onAuthorizeSession(input: { sessionToken: string; hostUserId?: string }): Promise<Omit<PlatformSession,'sessionToken'>>;
  revokeHostSession(input: HostSessionRevocation): Promise<{ revoked: number; sessionBindings: string[] }>;
  authorizeAction<State extends ExecutionState = ExecutionState>(input: AutonomousActionInput<State>): Promise<AutonomousActionResult>;
  registerExecutor<State extends ExecutionState>(tool: string, execute: Executor<State>, executionStore: ExecutionStore<State>): void;
  completeAction(input: RoutedRequest): Promise<AutonomousActionResult>;
  reconcileExecution(input: { requestId: string; expectedGeneration: number; verifiedNoEffect?: boolean }): Promise<ReconciliationResult>;
  executionStatus(input: { requestId: string }): Promise<ExecutionStatus>;
  approvalStatus(sessionToken: string, requestId: string): Promise<AutonomousApprovalStatus>;
  attachRoute(input: RoutedRequest): Promise<{ status: string; requestId: string; routeAttachmentId: string; approval: 'not-granted'; delivery: DeliveryStatus }>;
  operationStatus(input: RoutedRequest): Promise<OperationStatus>;
  checkEligibility(input: { sessionToken: string; attemptId: string; tool?: string; claim?: 'age-gte-18' } | { envelope: EligibilityChallengeEnvelope }): Promise<EligibilityRequiredNotice>;
  presentEligibility(input: { sessionToken?: string; envelope: EligibilityEnvelope }): Promise<EligibilityResult>;
  getEligibilityResult(input: { sessionToken?: string; envelope: EligibilityLookupEnvelope }): Promise<EligibilityResult & { currentlyValid: boolean; historicalOnly: boolean }>;
  deliverPending(): Promise<number>;
}
export function createAgentVisaClient(options: ClientOptions): Promise<HostedClient>;
