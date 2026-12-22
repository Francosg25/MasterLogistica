import { Injectable } from "@angular/core";
import type { PublicClientApplication } from "@azure/msal-browser";
import { AuthConfig } from "./types";

@Injectable({ providedIn: "root" })
export class AuthService {
  private client: PublicClientApplication | null = null;
  private scope = "";
  config: AuthConfig | null = null;

  async initialize(): Promise<boolean> {
    this.config = null;
    this.client = null;
    let response: Response;
    try {
      response = await fetch("/api/v1/auth/config", { cache: "no-store", signal: AbortSignal.timeout(15000) });
    } catch {
      throw new Error("No se pudo conectar con el servidor. Comprueba que el piloto esté iniciado y vuelve a intentar.");
    }
    if (!response.ok)
      throw new Error("El servicio no está disponible. Comprueba que el piloto esté iniciado y vuelve a intentar.");
    this.config = (await response.json()) as AuthConfig;
    if (this.config.auth_mode === "development") return true;
    const { enabled, authority, frontend_client_id, scope } = this.config;
    if (!enabled || !authority || !frontend_client_id || !scope) return false;
    // The local pilot and offline preview do not need the Entra client bundle.
    const { PublicClientApplication } = await import("@azure/msal-browser");
    this.scope = scope;
    this.client = new PublicClientApplication({
      auth: {
        clientId: frontend_client_id,
        authority,
        redirectUri: window.location.origin + "/",
        postLogoutRedirectUri: window.location.origin + "/",
        navigateToLoginRequestUrl: false,
      },
      cache: { cacheLocation: "sessionStorage" },
    });
    await this.client.initialize();
    const result = await this.client.handleRedirectPromise();
    const accounts = this.client.getAllAccounts();
    // Do not silently select another identity if several accounts remain in the cache.
    this.client.setActiveAccount(
      result?.account ??
        this.client.getActiveAccount() ??
        (accounts.length === 1 ? accounts[0] : null),
    );
    return !!this.client.getActiveAccount();
  }

  get configured(): boolean {
    return !!this.client;
  }
  get local(): boolean {
    return this.config?.auth_mode === "development";
  }
  async login(): Promise<void> {
    if (!this.client)
      throw new Error("Microsoft Entra ID aún no está configurado.");
    await this.client.loginRedirect({
      scopes: [this.scope],
      prompt: "select_account",
    });
  }
  async token(): Promise<string | null> {
    if (this.local) return null;
    const account = this.client?.getActiveAccount();
    if (!this.client || !account)
      throw new Error("Inicia sesión para continuar.");
    try {
      return (
        await this.client.acquireTokenSilent({ account, scopes: [this.scope] })
      ).accessToken;
    } catch (error) {
      const { InteractionRequiredAuthError } = await import("@azure/msal-browser");
      if (error instanceof InteractionRequiredAuthError) {
        await this.client.acquireTokenRedirect({
          account,
          scopes: [this.scope],
        });
        throw new Error("Renovando tu sesión…");
      }
      throw new Error("No se pudo renovar tu sesión. Vuelve a iniciar sesión.");
    }
  }
  async logout(): Promise<void> {
    if (this.local) {
      window.location.reload();
      return;
    }
    await this.client?.logoutRedirect({
      account: this.client.getActiveAccount(),
    });
  }
}
