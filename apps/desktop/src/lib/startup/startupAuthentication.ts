import { apiUrl } from "@/lib/common/webPath";

export interface LoginBranding {
  name?: string;
  logo?: string;
}

export interface StartupAuthentication {
  required: boolean;
  authenticated: boolean;
  setup_required: boolean;
  login_branding?: LoginBranding;
}

export async function checkStartupAuthentication(signal?: AbortSignal): Promise<StartupAuthentication> {
  const response = await fetch(apiUrl("/api/auth/check"), { credentials: "same-origin", signal });
  if (!response.ok) throw new Error("AUTH_CHECK_FAILED");
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !("required" in result) || !("authenticated" in result) || typeof result.required !== "boolean" || typeof result.authenticated !== "boolean") {
    throw new Error("AUTH_CHECK_FAILED");
  }
  const branding = "login_branding" in result ? result.login_branding : null;
  const state: StartupAuthentication = {
    required: result.required,
    authenticated: result.authenticated,
    setup_required: "setup_required" in result && result.setup_required === true,
  };
  if (branding && typeof branding === "object") {
    state.login_branding = {
      name: "name" in branding && typeof branding.name === "string" ? branding.name : undefined,
      logo: "logo" in branding && typeof branding.logo === "string" ? branding.logo : undefined,
    };
  }
  return state;
}

export async function logoutWeb(): Promise<void> {
  const response = await fetch(apiUrl("/api/auth/logout"), {
    method: "POST",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new Error("AUTH_LOGOUT_FAILED");
  }
}
