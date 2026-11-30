import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { AppError } from "../../http/app-error.js";
import { digest, randomToken } from "../../security/crypto.js";
import type { IdentityService } from "./identity.service.js";
import type { RequestMetadata } from "./identity.types.js";
import type { SocialAuthConfig } from "./social-auth.service.js";

// Separate Staff OAuth capabilities from customer sign-in and sessions.
export class StaffGoogleAuthService {
  public constructor(
    private readonly pool: Pool,
    private readonly identity: IdentityService,
    private readonly config: SocialAuthConfig,
  ) {}

  public enabled(): boolean {
    return Boolean(this.config.googleClientId && this.config.googleClientSecret);
  }

  public dashboardUrl(error?: string): string {
    const url = new URL("/Eye/Dart%20Eye.html", this.config.customerAppOrigin);
    if (error) url.searchParams.set("staff_google_error", error);
    return url.toString();
  }

  private callbackUrl(): string {
    return `${this.config.apiPublicOrigin}/api/v1/auth/social/google/callback`;
  }

  private verifier(state: string, browserToken: string): string {
    return digest(`staff-google-pkce:${state}:${browserToken}`, this.config.authPepper);
  }

  public async start(browserToken: string): Promise<string> {
    if (!this.enabled()) {
      throw new AppError(503, "STAFF_GOOGLE_NOT_CONFIGURED", "Google sign-in is not configured");
    }
    const state = `staff.${randomToken()}`;
    const expiresAt = new Date(Date.now() + this.config.ttlMinutes * 60_000);
    await this.pool.query("DELETE FROM staff_google_login_challenges WHERE expires_at <= now()");
    await this.pool.query(
      `INSERT INTO staff_google_login_challenges(state_hash,browser_hash,expires_at)
       VALUES ($1,$2,$3)`,
      [digest(state, this.config.authPepper), digest(browserToken, this.config.authPepper), expiresAt],
    );
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: this.config.googleClientId!,
      redirect_uri: this.callbackUrl(), response_type: "code", scope: "openid email",
      state, prompt: "select_account",
      code_challenge: createHash("sha256").update(this.verifier(state, browserToken)).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    return url.toString();
  }

  private async providerJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    try {
      const response = await fetch(url, {
        ...init, signal: AbortSignal.timeout(10_000),
        headers: { Accept: "application/json", ...init.headers },
      });
      if (!response.ok) throw new Error("Provider rejected sign-in");
      return await response.json() as Record<string, unknown>;
    } catch {
      throw new AppError(502, "STAFF_GOOGLE_UNAVAILABLE", "Google could not verify sign-in. Try again.");
    }
  }

  public async complete(
    state: string, browserToken: string, code: string, metadata: RequestMetadata,
  ) {
    if (!this.enabled() || !/^staff\.[A-Za-z0-9_-]{43}$/.test(state) ||
        !/^[A-Za-z0-9_-]{43}$/.test(browserToken)) {
      throw new AppError(400, "STAFF_GOOGLE_STATE_INVALID", "Start Google sign-in again");
    }
    // Atomic consumption prevents concurrent callbacks and replay, including cancellation.
    const consumed = await this.pool.query(
      `DELETE FROM staff_google_login_challenges
       WHERE state_hash=$1 AND browser_hash=$2 AND expires_at > now()
       RETURNING state_hash`,
      [digest(state, this.config.authPepper), digest(browserToken, this.config.authPepper)],
    );
    if (consumed.rows.length !== 1) {
      throw new AppError(400, "STAFF_GOOGLE_STATE_INVALID", "Start Google sign-in again");
    }
    if (!code || code.length > 4096) {
      throw new AppError(400, "STAFF_GOOGLE_CANCELLED", "Google sign-in was cancelled");
    }
    const token = await this.providerJson("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.config.googleClientId!, client_secret: this.config.googleClientSecret!,
        redirect_uri: this.callbackUrl(), grant_type: "authorization_code", code,
        code_verifier: this.verifier(state, browserToken),
      }),
    });
    if (typeof token.access_token !== "string" || !token.access_token) {
      throw new AppError(502, "STAFF_GOOGLE_UNAVAILABLE", "Google could not verify sign-in");
    }
    const profile = await this.providerJson("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    if (profile.email_verified !== true || typeof profile.sub !== "string" || !profile.sub ||
        typeof profile.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email) ||
        profile.email.length > 254) {
      throw new AppError(403, "STAFF_GOOGLE_EMAIL_UNVERIFIED", "A verified Google email is required");
    }
    return this.identity.loginVerifiedStaffGoogle(profile.email, metadata);
  }
}
