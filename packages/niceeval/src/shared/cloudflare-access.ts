export const CF_ACCESS_CLIENT_ID_ENV = "CF_ACCESS_CLIENT_ID";
export const CF_ACCESS_CLIENT_SECRET_ENV = "CF_ACCESS_CLIENT_SECRET";
export const CF_ACCESS_CLIENT_ID_HEADER = "CF-Access-Client-Id";
export const CF_ACCESS_CLIENT_SECRET_HEADER = "CF-Access-Client-Secret";

export interface CloudflareAccessCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export type CloudflareAccessResolution =
  | { readonly state: "absent" }
  | { readonly state: "configured"; readonly credentials: CloudflareAccessCredentials }
  | { readonly state: "incomplete"; readonly message: string };

/**
 * Resolves Cloudflare Access service-token credentials from process environment.
 * Returns "absent" when neither variable is set, "configured" when both are non-empty,
 * and "incomplete" when only one half of the pair is configured.
 */
export function resolveCloudflareAccessCredentials(env: NodeJS.ProcessEnv = process.env): CloudflareAccessResolution {
  const clientId = env[CF_ACCESS_CLIENT_ID_ENV]?.trim() ?? "";
  const clientSecret = env[CF_ACCESS_CLIENT_SECRET_ENV]?.trim() ?? "";
  if (clientId.length > 0 !== clientSecret.length > 0) {
    return {
      state: "incomplete",
      message: `${CF_ACCESS_CLIENT_ID_ENV} and ${CF_ACCESS_CLIENT_SECRET_ENV} must both be set when configuring Cloudflare Access.`,
    };
  }
  return clientId.length > 0 ? { state: "configured", credentials: { clientId, clientSecret } } : { state: "absent" };
}

export function hasHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, target: string): boolean {
  const normalized = target.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === normalized);
}
