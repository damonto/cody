import {
  keyProof,
  TRANSFER_VERSION,
  type ObjectRef,
  type ObjectSnapshot,
} from "../../transfer/protocol.ts";
import {
  readObjectStorage,
  writeObjectStorage,
} from "../../transfer/objects.ts";
import { type HealthCooldownReason } from "../../gateway/health/values.ts";

import type { ResetOperation } from "../../gateway/health/provider-health.ts";
/**
 * Cloudflare Durable Object shells. Each class keeps its stable `class_name`
 * from `cloudflare.config.ts` and delegates to a runtime-neutral core so the same
 * logic also runs on the standard (Redis + SQL) backend.
 */
import { DurableObject } from "cloudflare:workers";
import { ProviderHealthCore } from "../../gateway/health/provider-health.ts";
import type {
  AffinityProviderCandidate,
  AffinitySelection,
  SessionAffinityRegistration,
} from "../../gateway/routing/affinity.ts";
import { SessionAffinityCore } from "../../gateway/sessions/session-affinity.ts";
import { ResponsesWebSocketProxyCore } from "../../gateway/websocket/responses-websocket-proxy.ts";
import type { AccountCommand } from "../../providers/oauth/commands.ts";
import { ProviderOAuthAccountCore } from "../../providers/oauth/account.ts";
import { UsageOutboxCore } from "../../telemetry/outbox.ts";
import {
  BackgroundResponseCore,
  type BackgroundBinding,
} from "../../gateway/http/background-store.ts";
import type { UsageEvent } from "../../telemetry/types.ts";

import type { SessionAffinityResolveOptions } from "../bindings.ts";

export class BackgroundResponse extends DurableObject<Env> {
  private readonly core: BackgroundResponseCore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new BackgroundResponseCore(ctx, env);
  }
  register(binding: BackgroundBinding) {
    return this.core.register(binding);
  }
  read() {
    return this.core.read();
  }
  finish(event: UsageEvent) {
    return this.core.finish(event);
  }
  override alarm() {
    return this.core.alarm();
  }
}

/** One object per client connection; WebSocket hibernation delivers socket events. */
export class ResponsesWebSocketProxy extends DurableObject<Env> {
  private readonly core: ResponsesWebSocketProxyCore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new ResponsesWebSocketProxyCore(ctx, env);
  }
  override fetch(request: Request) {
    return this.core.fetch(request);
  }
  override alarm() {
    return this.core.alarm();
  }
  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    this.core.webSocketMessage(socket, message);
  }
  override webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ) {
    return this.core.webSocketClose(socket, code, reason, wasClean);
  }
  override webSocketError(socket: WebSocket, error: unknown) {
    return this.core.webSocketError(socket, error);
  }
}

export class ProviderHealth extends DurableObject<Env> {
  async transferProbe(challenge: string) {
    return {
      version: TRANSFER_VERSION,
      proof: await keyProof(this.env.CONFIG_ENCRYPTION_KEY, challenge),
    };
  }
  private readonly core: ProviderHealthCore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new ProviderHealthCore(ctx, env);
  }
  getStatus() {
    return this.core.getStatus();
  }
  getQuotaCooldown() {
    return this.core.getQuotaCooldown();
  }
  recordSuccess() {
    return this.core.recordSuccess();
  }
  recordFailure() {
    return this.core.recordFailure();
  }
  recordImmediateFailure() {
    return this.core.recordImmediateFailure();
  }
  recordCooldownUntil(until: number, reason: HealthCooldownReason) {
    return this.core.recordCooldownUntil(until, reason);
  }
  rotate(ids: string[], advance: boolean) {
    return this.core.rotate(ids, advance);
  }
  clearQuotaCooldownUntil(until: number, revision?: string | null) {
    return this.core.clearQuotaCooldownUntil(until, revision);
  }
  claimLease(name: string, ttlMs: number) {
    return this.core.claimLease(name, ttlMs);
  }
  prepareResetLease(
    name: string,
    owner: string,
    operation: ResetOperation,
    ttlMs: number,
  ) {
    return this.core.prepareResetLease(name, owner, operation, ttlMs);
  }
  releaseLease(
    name: string,
    owner: string,
    holdMs: number,
    completed: boolean,
  ) {
    return this.core.releaseLease(name, owner, holdMs, completed);
  }
  clear() {
    return this.core.clear();
  }
}

export class SessionAffinity extends DurableObject<Env> {
  private readonly core: SessionAffinityCore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new SessionAffinityCore(ctx, env);
  }
  resolve(
    candidates: AffinityProviderCandidate[],
    preferred: AffinitySelection | undefined,
    registration: SessionAffinityRegistration,
    options?: SessionAffinityResolveOptions,
  ) {
    return this.core.resolve(candidates, preferred, registration, options);
  }
  getStatus(sessionDigest?: string) {
    return this.core.getStatus(sessionDigest);
  }
  clear() {
    return this.core.clear();
  }
  clearIfBindingId(
    bindingId: string,
    generation: number,
    sessionDigest?: string,
  ) {
    return this.core.clearIfBindingId(bindingId, generation, sessionDigest);
  }
  clearManaged(registration: SessionAffinityRegistration, allModels?: boolean) {
    return this.core.clearManaged(registration, allModels);
  }
  override alarm() {
    return this.core.alarm();
  }
}

export class UsageOutbox extends DurableObject<Env> {
  private readonly core: UsageOutboxCore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new UsageOutboxCore(ctx, env);
  }
  enqueue(input: unknown) {
    return this.core.enqueue(input);
  }
  override alarm() {
    return this.core.alarm();
  }
}

export class ProviderOAuthAccount extends DurableObject<Env> {
  transferRead(ref: ObjectRef) {
    return readObjectStorage(this.ctx.storage, ref);
  }
  async transferWrite(snapshot: ObjectSnapshot, digest: string) {
    await writeObjectStorage(this.ctx.storage, snapshot, digest);
    await this.core.transferReload();
  }
  async transferSchedule(alarm: number | null) {
    if (alarm === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, alarm));
  }

  private readonly core: ProviderOAuthAccountCore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new ProviderOAuthAccountCore(ctx, env);
  }
  run(input: AccountCommand) {
    return this.core.run(input);
  }
  override alarm() {
    return this.core.alarm();
  }
}
