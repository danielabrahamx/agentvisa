import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HostedClient, AuthorityTrustProfile, AgentVisaBoundaryInput, AgentVisaBoundaryBody } from './index.js';
export interface HttpContext { sessionToken?: string; hostUserId?: string; trustedProxy?: boolean }
export interface HttpOptions { origin: string; companionOrigin: string; trust?: AuthorityTrustProfile }
export type HttpGate = Pick<HostedClient, 'refreshMetadata' | 'issuerTrust' | 'jwk' | 'keyDocument' | 'membershipStatus' | 'attachRoute' | 'operationStatus' | 'completeAction' | 'approvalStatus' | 'deliverPending' | 'onAuthorizeSession' | 'checkEligibility' | 'presentEligibility' | 'getEligibilityResult'>;
export type AgentVisaHttpStatusMap = {
  ok: 200;
  allowed: 200;
  consumed: 200;
  eligibility_satisfied: 200 | 410;
  approval_pending: 202 | 503;
  approved: 202 | 503;
  execution_in_progress: 409;
  route_required: 403;
  eligibility_required: 403;
  declined: 403;
  reconciliation_required: 409;
  expired: 410;
  invalidated: 409;
};
export type AgentVisaBoundaryStatus = keyof AgentVisaHttpStatusMap;
export type AgentVisaHttpStatus = AgentVisaHttpStatusMap[AgentVisaBoundaryStatus];
export type AgentVisaHttpHeaders<Status extends AgentVisaBoundaryStatus = AgentVisaBoundaryStatus> =
  Status extends 'route_required' | 'eligibility_required'
    ? {
        readonly 'Content-Type': 'application/json; charset=utf-8';
        readonly 'Cache-Control': 'no-store';
        readonly 'WWW-Authenticate': string;
      }
    : {
        readonly 'Content-Type': 'application/json; charset=utf-8';
        readonly 'Cache-Control': 'no-store';
      };
export type HttpBoundaryResponse<Input extends AgentVisaBoundaryInput = AgentVisaBoundaryInput> =
  Input extends AgentVisaBoundaryInput
    ? {
        readonly status: AgentVisaHttpStatusMap[Input['status']];
        readonly headers: AgentVisaHttpHeaders<Input['status']>;
        readonly body: AgentVisaBoundaryBody<Input>;
      }
    : never;
export function toHttpResponse<Input extends AgentVisaBoundaryInput>(result: Input): HttpBoundaryResponse<Input>;
export function createWebHandler(gate: HttpGate, options: HttpOptions): (request: Request, context?: HttpContext) => Promise<Response | null>;
export function createNodeHandler(gate: HttpGate, options: HttpOptions): (request: IncomingMessage, response: ServerResponse, context?: HttpContext) => Promise<boolean>;
export function createExpressMiddleware(gate: HttpGate, options: HttpOptions, context?: (request: IncomingMessage) => HttpContext | Promise<HttpContext>): (request: IncomingMessage, response: ServerResponse, next: (error?: unknown) => void) => Promise<void>;
export function preserveAgentVisaBody(request: IncomingMessage & { rawBody?: Uint8Array }, response: ServerResponse, buffer: Uint8Array): void;
export function isAgentVisaRoute(path: string): boolean;
export function resolveAgentVisaSession<Context>(request: IncomingMessage, resolve: () => Context | Promise<Context>): Promise<Context | Record<string, never>>;

export const autonomousHandler: typeof createNodeHandler;
export function send(response: ServerResponse, status: number, value: unknown): void;
export function readBody(request: IncomingMessage): Promise<unknown>;
