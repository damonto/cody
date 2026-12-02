import {
  siwcState,
  accountPartition,
  credentialGeneration,
} from "../codex/partition.ts";
import type { CodexMode } from "../codex/account-schema.ts";
import { siwcHostId } from "../codex/siwc-host.ts";
import { accountProvider } from "./registry.ts";
import {
  authorizationTokens,
  type AccountProvider,
  type AccountState,
  providerState,
} from "./provider.ts";
import {
  storedSchema,
  freezeAccount,
  terminalSessionStatuses,
  emptyQuota,
  devicePending,
  nextAccountAlarm,
  safeError,
  base64url,
  type Stored,
  type Session,
  type ReadonlyData,
} from "./state.ts";
import { AccountInventory } from "./inventory.ts";
import { accountView } from "./presentation.ts";
import { activeAccount, accountReadiness, accountRefreshAt } from "./reads.ts";
import { ControlStore } from "../../control/store.ts";
import { OAuthFlow, OAuthSessionStatus, OAuthAccountStatus } from "./values.ts";
import { ProviderType, CredentialAuthType } from "../../config/values.ts";

import { z } from "zod";
import { decryptConfig, encryptConfig } from "../../control/crypto.ts";
import { equalSecret } from "../../shared/equal-secret.ts";
import { configureLogging, errorMessage, logWarn } from "../../shared/log.ts";
import {
  clearCredentialQuotaCooldownUntil,
  getCredentialQuotaCooldown,
} from "../../gateway/health/health.ts";
import type { UpstreamFetch } from "../../gateway/transport/index.ts";
import {
  providerConnection,
  providerOutbound,
  currentProxyConfiguration,
} from "../outbound.ts";
import { accountCommandSchema, type AccountCommand } from "./commands.ts";
import {
  OAuthError,
  type AccountReply,
  type AccountView,
  type OAuthProviderType,
  type ProviderConnection,
  type ProxyConfiguration,
  proxyConfigurationSchema,
  type SessionView,
} from "./schema.ts";
import { sqlDialect, type Bindings } from "../../platform/bindings.ts";
import { insertIgnore } from "../../platform/sql-dialect.ts";
import type { ObjectContext } from "../../platform/object-context.ts";

const SESSION_TTL_MS = 10 * 60_000;

type AccountEnv = Pick<
  Bindings,
  | "CODY_DB"
  | "LOG_LEVEL"
  | "CONFIG_ENCRYPTION_KEY"
  | "PROXY_GROUP"
  | "UPSTREAM_HTTP"
  | "HEALTH"
>;
type RefreshKind = "token" | "models" | "quota";
interface PendingRefresh {
  readonly generation: number;
  readonly result: Promise<void>;
}

/** One account owns its token lifecycle. Inference streams never pass through this object. */
export class ProviderOAuthAccountCore {
  private account: Stored | null = null;
  private readonly inventory: AccountInventory;
  private mutations: Promise<unknown> = Promise.resolve();
  private readonly refreshes = new Map<string, PendingRefresh>();
  private readonly tokenOperations = new Map<string, Promise<void>>();
  constructor(
    protected readonly ctx: ObjectContext,
    protected readonly env: AccountEnv,
    private readonly loadAccount: (
      ciphertext: string,
    ) => Promise<Stored> = async (ciphertext) =>
      storedSchema.parse(
        await decryptConfig(ciphertext, env.CONFIG_ENCRYPTION_KEY),
      ),
  ) {
    this.inventory = new AccountInventory(
      {
        current: () => this.requireAccount(),
        update: (generation, update) =>
          this.updateGeneration(generation, update),
        refresh: (kind, generation, run) =>
          this.shareRefresh(kind, generation, run),
      },
      () => this.provider().inventory,
    );
    void this.ctx.blockConcurrencyWhile(async () => {
      const encrypted = await this.ctx.storage.get<string>("account");
      if (encrypted)
        this.account = freezeAccount(await this.loadAccount(encrypted));
    });
  }
  /** Operator-only restore; the deployment must be quiescent during transfer. */
  async transferReload(): Promise<void> {
    const encrypted = await this.ctx.storage.get<string>("account");
    this.account = encrypted
      ? freezeAccount(
          storedSchema.parse(
            await decryptConfig(encrypted, this.env.CONFIG_ENCRYPTION_KEY),
          ),
        )
      : null;
  }
  private requireAccount(): Stored {
    if (!this.account) throw new OAuthError("Account does not exist", 404);
    return this.account;
  }
  private change(
    update: (previous: Stored | null) => Stored | Promise<Stored>,
  ): Promise<void> {
    const operation = this.mutations.then(async () => {
      configureLogging(this.env.LOG_LEVEL);
      const next = storedSchema.parse(
        await update(this.account ? structuredClone(this.account) : null),
      );
      next.revision = (this.account?.revision ?? 0) + 1;
      const encrypted = await encryptConfig(
        next,
        this.env.CONFIG_ENCRYPTION_KEY,
      );
      const alarm = nextAccountAlarm(next);
      await this.ctx.storage.transaction(async (tx) => {
        await tx.put("account", encrypted);
        if (alarm !== null) await tx.setAlarm(Math.max(Date.now() + 1, alarm));
        else await tx.deleteAlarm();
      });
      this.account = freezeAccount(next);
    });
    this.mutations = operation.catch(() => {});
    return operation;
  }
  private updateGeneration(
    generation: number,
    update: (account: Stored) => void | Promise<void>,
    mode: CodexMode = "native",
  ): Promise<void> {
    return this.updateVersion(
      (account) => credentialGeneration(account, mode),
      generation,
      update,
    );
  }
  private updateAuthorization(
    generation: number,
    update: (account: Stored) => void | Promise<void>,
  ): Promise<void> {
    return this.updateVersion(
      (account) => account.authorization_generation,
      generation,
      update,
    );
  }
  private async updateVersion(
    version: (account: Stored) => number,
    generation: number,
    update: (account: Stored) => void | Promise<void>,
  ): Promise<void> {
    await this.change(async (account) => {
      if (!account || version(account) !== generation)
        throw new OAuthError(
          "Account changed during the operation; try again",
          409,
          "account_changed",
        );
      await update(account);
      return account;
    });
  }
  private coordinateTokens(
    generation: number,
    run: () => Promise<void>,
    mode: CodexMode = "native",
  ): Promise<void> {
    const key = `${mode}:${generation}`;
    const previous = this.tokenOperations.get(key) ?? Promise.resolve();
    const result = previous
      .catch(() => {})
      .then(run)
      .finally(() => {
        if (this.tokenOperations.get(key) === result)
          this.tokenOperations.delete(key);
      });
    this.tokenOperations.set(key, result);
    return result;
  }
  private replaceCredentials(
    authorizationGeneration: number,
    inheritRefreshToken: boolean,
    update: (account: Stored) => void | Promise<void>,
    mode: CodexMode = "native",
  ): Promise<void> {
    if (!inheritRefreshToken)
      return this.updateAuthorization(authorizationGeneration, update);
    const generation = credentialGeneration(this.requireAccount(), mode);
    const refreshing = this.refreshes.get(`token:${mode}`);
    return this.coordinateTokens(
      generation,
      async () => {
        if (refreshing?.generation === generation) await refreshing.result;
        await this.updateAuthorization(
          authorizationGeneration,
          async (account) => {
            const active = accountPartition(account, mode);
            if (
              active.generation !== generation ||
              active.status !== OAuthAccountStatus.Ready ||
              !active.tokens?.refresh_token
            )
              throw new OAuthError(
                "The previous refresh token is unavailable; authorize again",
                401,
                "invalid_grant",
              );
            await update(account);
          },
        );
      },
      mode,
    );
  }
  private shareRefresh(
    kind: RefreshKind,
    generation: number,
    run: () => Promise<void>,
    mode: CodexMode = "native",
  ): Promise<void> {
    const key = `${kind}:${mode}`;
    const pending = this.refreshes.get(key);
    if (pending?.generation === generation) return pending.result;
    const operation =
      kind === "token"
        ? this.coordinateTokens(generation, run, mode)
        : Promise.resolve().then(run);
    const result = operation.finally(() => {
      if (this.refreshes.get(key)?.result === result)
        this.refreshes.delete(key);
    });
    this.refreshes.set(key, { generation, result });
    this.ctx.waitUntil(result.catch(() => {}));
    return result;
  }
  private view(): ReadonlyData<AccountView> {
    return accountView(this.requireAccount());
  }
  private async captureQuotaCooldown(): Promise<
    (() => Promise<void>) | undefined
  > {
    const account = this.requireAccount();
    const providerId = account.provider_id;
    try {
      const { configuredCredentialId: credentialId } =
        await this.configuredConnection(account.connection);
      if (credentialId === null) return undefined;
      const cooldown = await getCredentialQuotaCooldown(
        this.env,
        providerId,
        credentialId,
      );
      if (!cooldown) return undefined;
      return async () => {
        try {
          const current = this.requireAccount();
          if (current.generation !== account.generation) return;
          const binding = await this.configuredConnection(current.connection);
          if (
            binding.configuredCredentialId !== credentialId ||
            this.requireAccount().generation !== account.generation
          )
            return;
          await clearCredentialQuotaCooldownUntil(
            this.env,
            providerId,
            credentialId,
            cooldown.until,
            cooldown.revision,
          );
        } catch (error) {
          logWarn("health.quota_cooldown.clear_failed", {
            provider_id: providerId,
            credential_id: credentialId,
            error: errorMessage(error),
          });
        }
      };
    } catch (error) {
      logWarn("health.quota_cooldown.read_failed", {
        provider_id: providerId,
        error: errorMessage(error),
      });
      return undefined;
    }
  }

  private session(id: string, actor: string): Session {
    return this.ownedSession(this.requireAccount(), id, actor);
  }
  private ownedSession(account: Stored, id: string, actor: string): Session {
    const session = account.session;
    if (!session || session.id !== id)
      throw new OAuthError("Authorization session does not exist", 404);
    if (session.actor !== actor)
      throw new OAuthError(
        "Authorization belongs to another administrator",
        403,
      );
    return session;
  }
  private async expireSession(): Promise<void> {
    const session = this.account?.session;
    if (
      !session ||
      Date.now() < session.expires_at ||
      terminalSessionStatuses.has(session.status)
    )
      return;
    await this.change((account) => {
      if (!account) throw new OAuthError("Account does not exist", 404);
      const current = account.session;
      if (
        current &&
        Date.now() >= current.expires_at &&
        !terminalSessionStatuses.has(current.status)
      ) {
        account.authorization_generation++;
        current.status = OAuthSessionStatus.Expired;
        current.tokens = null;
        current.user_code = null;
        current.verifier = "";
        current.state = "";
      }
      return account;
    });
  }
  private sessionView(id: string, actor: string): ReadonlyData<SessionView> {
    const session = this.session(id, actor);
    const account = this.requireAccount();
    const device = session.flow === OAuthFlow.Device;
    const authorization = this.provider().authorization;
    let url: string | null = null;
    if (session.status === OAuthSessionStatus.Pending) {
      if (device) url = authorization.device?.url(session) ?? null;
      else if (session.flow === OAuthFlow.Siwc)
        url = authorization.siwc?.url(session) ?? null;
      else url = authorization.browser?.url(session) ?? null;
    }
    return {
      id: `${account.account_ref}.${session.id}`,
      account_ref: account.account_ref,
      status: session.status,
      expires_at: session.expires_at,
      url,
      flow: session.flow,
      user_code:
        device && session.status === OAuthSessionStatus.Pending
          ? session.user_code
          : null,
      verification_uri: device
        ? (authorization.device?.url(session) ?? null)
        : null,
      error: session.error,
      can_retry:
        session.status === OAuthSessionStatus.Error &&
        session.tokens !== null &&
        Date.now() < session.expires_at,
      account: this.view(),
    };
  }
  private state(): AccountState {
    return {
      current: () => this.requireAccount(),
      update: (generation, update, mode) =>
        this.updateGeneration(generation, update, mode),
      updateAuthorization: (generation, update) =>
        this.updateAuthorization(generation, update),
      replaceCredentials: (generation, inherit, update, mode) =>
        this.replaceCredentials(generation, inherit, update, mode),
      resolve: (rejected, mode) =>
        this.resolve(undefined, undefined, rejected, mode),
    };
  }
  private inventoryFor(mode: CodexMode = "native"): AccountInventory {
    if (mode === "native") return this.inventory;
    const state = siwcState(providerState(this.state(), ProviderType.Codex));
    return new AccountInventory(
      {
        current: () => state.current(),
        update: (generation, update) => state.update(generation, update),
        refresh: (kind, generation, run) =>
          this.shareRefresh(kind, generation, run, mode),
      },
      () => this.provider(undefined, mode).inventory,
    );
  }
  private provider(
    type = this.requireAccount().provider_type,
    mode: CodexMode = "native",
  ): AccountProvider {
    return accountProvider(
      type,
      this.state(),
      {
        outbound: (connection, config) => this.outbound(connection, config),
        configuredConnection: (fallback) => this.configuredConnection(fallback),
        captureQuotaCooldown: () => this.captureQuotaCooldown(),
        hostId: () => siwcHostId(this.env.CODY_DB),
        context: this.ctx,
      },
      mode,
    );
  }
  private async configuredConnection(fallback: ProviderConnection): Promise<{
    connection: ProviderConnection;
    config: ProxyConfiguration;
    configuredCredentialId: string | null;
  }> {
    const account = this.requireAccount();
    const store = new ControlStore(
      this.env.CODY_DB,
      this.env.CONFIG_ENCRYPTION_KEY,
    );
    const config = await store.committed();
    const provider = config.providers.find(
      (provider) =>
        provider.id === account.provider_id &&
        provider.type === account.provider_type,
    );
    if (!provider && config.revision) {
      // Seeded native providers can exist before their first compiled snapshot.
      const current = await store.resource(["providers"], (rows) =>
        rows.providers.some(
          (row) =>
            row.id === account.provider_id &&
            row.type === account.provider_type &&
            row.deleted_at === null,
        ),
      );
      if (!current.item)
        throw new OAuthError("Provider is no longer configured", 410);
    }
    const credential = provider?.credentials.find(
      (credential) =>
        credential.auth.type === CredentialAuthType.OAuth &&
        credential.auth.account_ref === account.account_ref,
    );
    return {
      connection:
        provider && credential
          ? providerConnection(provider, credential)
          : fallback,
      configuredCredentialId: credential?.id ?? null,
      // OAuth setup may precede credential creation. Do not pass inference-only
      // proxy owner inventories through this management transport boundary.
      config: proxyConfigurationSchema.parse(config),
    };
  }
  private async outbound(
    connection?: ProviderConnection,
    config?: ProxyConfiguration,
  ): Promise<[UpstreamFetch, AbortSignal]> {
    const account = this.requireAccount();
    if (connection && connection.provider_id !== account.provider_id)
      throw new OAuthError("Account belongs to another provider", 403);
    let selected = connection ?? account.connection;
    if (!connection) {
      const committed = await this.configuredConnection(account.connection);
      selected = committed.connection;
      config ??= committed.config;
    }
    const network = config ?? (await currentProxyConfiguration(this.env));
    const group =
      selected.credential_proxy_group === undefined
        ? selected.provider_proxy_group
        : selected.credential_proxy_group;
    if (group && !network.proxy_groups.some((entry) => entry.id === group))
      throw new OAuthError(
        "Save the selected proxy group before using it",
        409,
      );
    const signal = new AbortController().signal;
    return [
      providerOutbound(selected, network, this.env, signal, this.ctx).send,
      signal,
    ];
  }
  private async start(
    accountRef: string,
    actor: string,
    connection: ProviderConnection,
    providerType: OAuthProviderType,
    flow: OAuthFlow,
    requestConsent = false,
  ): Promise<ReadonlyData<SessionView>> {
    const authorization = this.provider(providerType).authorization;
    const browser =
      flow === OAuthFlow.Siwc ? authorization.siwc : authorization.browser;
    if (requestConsent && flow !== OAuthFlow.Siwc)
      throw new OAuthError("Unsupported authorization flow", 400);
    const existing = this.account;
    const previousSession = existing?.session;
    if (flow === OAuthFlow.Device ? !authorization.device : !browser)
      throw new OAuthError(
        "This provider does not support the selected authorization flow",
        400,
      );
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(verifier),
        ),
      ),
    );
    const session: Session = {
      id: crypto.randomUUID(),
      actor,
      status: OAuthSessionStatus.Pending,
      state: base64url(crypto.getRandomValues(new Uint8Array(32))),
      verifier,
      challenge,
      expires_at:
        Date.now() +
        (flow === OAuthFlow.Device
          ? authorization.device!.ttlMs
          : SESSION_TTL_MS),
      connection,
      error: null,
      tokens: null,
      identity: null,
      // Device sessions request their code before the first poll is scheduled.
      next_at: flow === OAuthFlow.Device ? Number.MAX_SAFE_INTEGER : Date.now(),
      flow,
      device_auth_id: null,
      user_code: null,
      poll_interval_ms: 5000,
    };
    await this.change((account) => {
      if (
        account &&
        (account.account_ref !== accountRef ||
          account.provider_id !== connection.provider_id ||
          account.provider_type !== providerType)
      )
        throw new OAuthError("Account belongs to another provider", 403);
      account ??= storedSchema.parse({
        account_ref: accountRef,
        provider_id: connection.provider_id,
        provider_type: providerType,
        generation: 0,
        status: OAuthAccountStatus.Disconnected,
        connection,
        tokens: null,
        identity: null,
        codex: null,
        claude_quota_revision: 0,
        error: null,
        session: null,
        models: [],
        models_updated_at: null,
        models_error: null,
        quota: emptyQuota(),
      });
      authorization.validateStart?.(account, flow);
      session.target_generation = account.generation;
      account.authorization_generation++;
      account.session = session;
      return account;
    });
    await this.env.CODY_DB.prepare(
      insertIgnore(
        sqlDialect(this.env.CODY_DB),
        "INSERT INTO oauth_accounts (account_ref, provider_id, provider_type, created_at) VALUES (?, ?, ?, ?)",
      ),
    )
      .bind(accountRef, connection.provider_id, providerType, Date.now())
      .run();
    if (browser?.prepare) {
      const generation = this.requireAccount().authorization_generation;
      try {
        await browser.prepare(
          session,
          requestConsent,
          previousSession ?? undefined,
        );
      } catch (error) {
        await this.failSession(generation, error);
      }
    }
    if (flow === OAuthFlow.Device)
      await this.requestDeviceCode(session.id, actor);
    return this.sessionView(session.id, actor);
  }
  private async requestDeviceCode(id: string, actor: string): Promise<void> {
    const session = this.session(id, actor);
    const generation = this.requireAccount().authorization_generation;
    const device = this.provider().authorization.device;
    if (!device)
      throw new OAuthError("Device authorization is unavailable", 400);
    try {
      await device.request(session);
    } catch (error) {
      await this.failSession(
        generation,
        device.error ? device.error(error) : error,
      );
    }
  }
  private async complete(
    id: string,
    actor: string,
    redirect: string,
  ): Promise<ReadonlyData<SessionView>> {
    const session = this.session(id, actor);
    const generation = this.requireAccount().authorization_generation;
    const mode = session.flow === OAuthFlow.Siwc ? "siwc" : "native";
    const activeTokens = accountPartition(this.requireAccount(), mode).tokens;
    if (
      session.status === OAuthSessionStatus.Expired ||
      session.status === OAuthSessionStatus.Cancelled ||
      Date.now() >= session.expires_at
    )
      throw new OAuthError(
        "Authorization session expired or was cancelled; start again",
        410,
      );
    if (session.flow === OAuthFlow.Device)
      throw new OAuthError(
        "This session waits for device approval; no callback is needed",
        409,
      );
    if (session.status !== OAuthSessionStatus.Pending)
      throw new OAuthError(
        "Authorization callback was already submitted; check the session status",
        409,
      );
    const protocols = this.provider().authorization;
    const browser =
      session.flow === OAuthFlow.Siwc ? protocols.siwc : protocols.browser;
    if (!browser)
      throw new OAuthError("Browser authorization is unavailable", 400);
    const { url, state: normalizedState } = browser.normalizeCallback(redirect);
    if (
      !url ||
      `${url.origin}${url.pathname}` !== browser.redirectUri ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.getAll("state").length !== 1 ||
      !(await equalSecret(normalizedState, session.state))
    )
      throw new OAuthError("Invalid callback URL or OAuth state");
    if (url.searchParams.has("error")) {
      await this.cancel(id, actor);
      return this.sessionView(id, actor);
    }
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.getAll("code").length !== 1)
      throw new OAuthError(
        "The callback URL must contain one authorization code",
      );
    await this.updateAuthorization(generation, (account) => {
      const pending = this.ownedSession(account, id, actor);
      if (pending.status !== OAuthSessionStatus.Pending)
        throw new OAuthError("Authorization is already being processed", 409);
      if (Date.now() >= pending.expires_at)
        throw new OAuthError("Authorization session expired; start again", 410);
      pending.status = OAuthSessionStatus.Exchanging;
    });
    const operation = (async () => {
      try {
        const tokens = await browser.exchange(code, session, url);
        await this.updateAuthorization(generation, async (account) => {
          const pending = this.ownedSession(account, id, actor);
          if (
            pending.status !== OAuthSessionStatus.Exchanging ||
            Date.now() >= pending.expires_at
          )
            throw new OAuthError(
              "Authorization session is no longer active",
              410,
            );
          pending.tokens = await authorizationTokens(
            tokens,
            activeTokens,
            accountPartition(account, mode).tokens,
          );
          pending.verifier = "";
          pending.status = OAuthSessionStatus.Initializing;
          pending.next_at = Date.now();
        });
      } catch (error) {
        await this.failSession(generation, error);
      }
    })();
    this.ctx.waitUntil(operation);
    await operation;
    return this.sessionView(id, actor);
  }
  private async failSession(generation: number, error: unknown): Promise<void> {
    logWarn("oauth.session.failed", {
      generation,
      operation: "authorization",
    });
    if (this.account?.authorization_generation !== generation) return;
    await this.updateAuthorization(generation, (account) => {
      if (!account.session) return;
      account.session.status = OAuthSessionStatus.Error;
      account.session.error = safeError(error);
      account.session.verifier = "";
    });
  }
  private async cancel(id: string, actor: string): Promise<void> {
    this.session(id, actor);
    await this.change((account) => {
      if (!account) throw new OAuthError("Account does not exist", 404);
      const session = this.ownedSession(account, id, actor);
      if (session.status === OAuthSessionStatus.Complete)
        throw new OAuthError(
          "Authorization is complete; disconnect the account instead",
          409,
        );
      account.authorization_generation++;
      session.status = OAuthSessionStatus.Cancelled;
      session.tokens = null;
      session.user_code = null;
      session.verifier = "";
      session.state = "";
      return account;
    });
  }
  private active(mode: CodexMode = "native") {
    return activeAccount(this.requireAccount(), mode);
  }
  private async resolve(
    connection?: ProviderConnection,
    config?: ProxyConfiguration,
    rejected?: { generation: number; token: string },
    mode: CodexMode = "native",
  ) {
    const snapshot = this.active(mode);
    if (
      rejected &&
      (!this.provider(undefined, mode).recoverUnauthorized ||
        snapshot.generation !== rejected.generation)
    )
      throw new OAuthError(
        "Account changed during authentication recovery",
        409,
        "account_changed",
      );
    if (
      connection &&
      connection.provider_id !== this.requireAccount().provider_id
    )
      throw new OAuthError("Account belongs to another provider", 403);
    const force =
      rejected &&
      (await equalSecret(snapshot.tokens.access_token, rejected.token));
    // Another request may already have replaced the rejected token. Reuse it.
    if (
      force ||
      (!rejected &&
        (snapshot.tokens.expires_at <= Date.now() ||
          accountRefreshAt(accountPartition(this.requireAccount(), mode)) <=
            Date.now()))
    ) {
      await this.shareRefresh(
        "token",
        snapshot.generation,
        async () => {
          const current = this.active(mode);
          if (current.generation !== snapshot.generation)
            throw new OAuthError(
              "Account changed during token refresh",
              409,
              "account_changed",
            );
          if (
            !(await equalSecret(
              current.tokens.access_token,
              snapshot.tokens.access_token,
            )) ||
            !(await equalSecret(
              current.tokens.refresh_token ?? "",
              snapshot.tokens.refresh_token ?? "",
            ))
          )
            return;
          try {
            const refreshToken = snapshot.tokens.refresh_token;
            if (!refreshToken)
              throw new OAuthError(
                "Reconnect this account to obtain a refresh token",
                503,
                "invalid_grant",
              );
            await this.provider(undefined, mode).refresh(
              snapshot.generation,
              { ...snapshot.tokens, refresh_token: refreshToken },
              connection,
              config,
            );
          } catch (error) {
            if (
              this.account &&
              credentialGeneration(this.account, mode) === snapshot.generation
            )
              await this.updateGeneration(
                snapshot.generation,
                (account) => {
                  const target =
                    mode === "siwc" && account.provider_type === "codex"
                      ? account.siwc
                      : account;
                  if (!target) return;
                  target.error = safeError(error);
                  if (
                    error instanceof OAuthError &&
                    error.code === "invalid_grant"
                  )
                    target.status = OAuthAccountStatus.NeedsReauthorization;
                },
                mode,
              );
            throw error;
          }
        },
        mode,
      );
    }
    const current = this.active(mode);
    if (current.generation !== snapshot.generation)
      throw new OAuthError(
        "Account changed during token resolution",
        409,
        "account_changed",
      );
    return current.credential;
  }
  private async retry(id: string, actor: string): Promise<void> {
    await this.updateAuthorization(
      this.requireAccount().authorization_generation,
      (account) => {
        const session = this.ownedSession(account, id, actor);
        if (
          session.status !== OAuthSessionStatus.Error ||
          !session.tokens ||
          Date.now() >= session.expires_at
        )
          throw new OAuthError("Start a new authorization session", 409);
        session.status = OAuthSessionStatus.Initializing;
        account.authorization_generation++;
        session.error = null;
        session.next_at = Date.now();
      },
    );
  }
  private async disconnect(): Promise<void> {
    const disconnect = this.provider().disconnect;
    if (disconnect) {
      await disconnect();
      return;
    }
    await this.change((account) => {
      if (!account) throw new OAuthError("Account does not exist", 404);
      account.generation++;
      account.authorization_generation++;
      account.tokens = null;
      account.session = null;
      account.status = OAuthAccountStatus.Disconnected;
      account.error = null;
      return account;
    });
  }
  private async dispatch(command: z.output<typeof accountCommandSchema>) {
    switch (command.action) {
      case "codex_usage":
      case "claude_limit":
      case "claude_usage": {
        const provider = this.provider();
        if (!provider.observe)
          throw new OAuthError("Unsupported account observation", 400);
        await provider.observe(command);
        return command.action === "codex_usage"
          ? { observed: true }
          : this.view();
      }
      case "start":
        return this.start(
          command.account_ref,
          command.actor,
          command.connection,
          command.provider_type,
          command.flow,
          command.request_consent,
        );
      case "complete":
        return this.complete(
          command.session_id,
          command.actor,
          command.redirect_url,
        );
      case "cancel":
        await this.cancel(command.session_id, command.actor);
        return this.sessionView(command.session_id, command.actor);
      case "retry":
        await this.retry(command.session_id, command.actor);
        return this.sessionView(command.session_id, command.actor);
      case "session":
        return this.sessionView(command.session_id, command.actor);
      case "codex_refresh":
        return this.resolve(
          command.connection,
          command.proxy_configuration,
          command,
          command.mode,
        );
      case "resolve":
        return this.resolve(
          command.connection,
          command.proxy_configuration,
          undefined,
          command.mode,
        );
      case "models":
        await this.inventoryFor(command.mode).refreshModels();
        return this.view();
      case "quota":
        await this.inventoryFor(command.mode).refreshQuota(command.force, {
          reconcileCooldown: true,
        });
        return this.view();
      case "siwc_disconnect": {
        const account = this.requireAccount();
        if (account.provider_type !== ProviderType.Codex)
          throw new OAuthError("SIWC is only available for Codex", 400);
        const generation = account.siwc_generation;
        await this.coordinateTokens(
          generation,
          async () => {
            if (
              credentialGeneration(this.requireAccount(), "siwc") !== generation
            )
              throw new OAuthError(
                "SIWC binding changed during unlink",
                409,
                "account_changed",
              );
            await this.provider(undefined, "siwc").disconnect?.();
          },
          "siwc",
        );
        return this.view();
      }
      case "disconnect":
        await this.disconnect();
        return this.view();
      case "reset_credits": {
        const resets = this.provider().resets;
        if (!resets)
          throw new OAuthError("Account resets are unavailable", 400);
        await resets.refresh();
        return this.view();
      }
      case "consume_reset": {
        const resets = this.provider().resets;
        if (!resets)
          throw new OAuthError("Account resets are unavailable", 400);
        const result = await resets.consume(
          command.redeem_request_id,
          command.credit_id,
        );
        await this.inventory.refreshQuota(true);
        return { result, account: this.view() };
      }
      case "view":
        return this.view();
      case "readiness":
        return accountReadiness(this.requireAccount(), command.mode);
    }
  }
  async run(input: AccountCommand): Promise<AccountReply> {
    try {
      const command = accountCommandSchema.parse(input);
      await this.expireSession();
      return { ok: true, data: await this.dispatch(command) };
    } catch (error) {
      let status = 503;
      if (error instanceof OAuthError) status = error.status;
      else if (error instanceof z.ZodError) status = 400;
      return {
        ok: false,
        error:
          error instanceof z.ZodError
            ? "Invalid account data"
            : safeError(error),
        status,
        code:
          error instanceof OAuthError ? error.code : "oauth_operation_failed",
      };
    }
  }
  async alarm(): Promise<void> {
    await this.expireSession();
    const account = this.requireAccount();
    const provider = this.provider();
    const session = account.session;
    if (!session) return;
    if (devicePending(session)) {
      try {
        await provider.authorization.device?.poll();
      } catch (error) {
        const pending = this.account?.session;
        // Transport faults keep polling until the device code expires.
        if (
          !(error instanceof OAuthError) &&
          pending?.id === session.id &&
          devicePending(pending)
        )
          await this.updateAuthorization(
            account.authorization_generation,
            (current) => {
              if (current.session?.id === session.id)
                current.session.next_at =
                  Date.now() + current.session.poll_interval_ms * 2;
            },
          );
        else await this.failSession(account.authorization_generation, error);
      }
      return;
    }
    if (session.status === OAuthSessionStatus.Initializing) {
      try {
        await provider.authorization.initialize();
      } catch (error) {
        await this.failSession(account.authorization_generation, error);
      }
    }
  }
}
