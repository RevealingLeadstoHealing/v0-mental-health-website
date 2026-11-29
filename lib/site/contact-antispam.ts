export const HONEYPOT_FIELD = "website";
export const TURNSTILE_FIELD = "cf-turnstile-response";

export const MAX_NAME_LENGTH = 100;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_PHONE_LENGTH = 40;
export const MAX_MESSAGE_LENGTH = 5000;
export const MIN_MESSAGE_LENGTH = 10;

export const RATE_LIMIT_MAX_PER_HOUR = 5;
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

export async function readContactForm(request: Request): Promise<URLSearchParams | null> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded" || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 96 * 1024) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const form = new URLSearchParams(body);
  for (const field of ["name", "email", "phone", "message", "website", "cf-turnstile-response", "copy"]) {
    if (form.getAll(field).length > 1) return null;
  }
  return form;
}

export interface ContactFormFields {
  name: string;
  email: string;
  phone: string;
  message: string;
}

export interface ContactValidation {
  ok: boolean;
  errors: string[];
  sanitized: ContactFormFields;
}

/**
 * Strip HTML tags and control characters (keeps tab, newline and space,
 * and all printable / non-ASCII text). Implemented as an explicit loop
 * so no control-character escapes appear in the source.
 */
export function sanitizeText(value: string): string {
  const noTags = value.replace(/<[^>]*>/g, "");
  let out = "";
  for (const ch of noTags) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 32 || (code >= 33 && code !== 127)) {
      out += ch;
    }
  }
  return out.trim();
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_PATTERN = /^[+()\-.\s\d]*$/;

export function validateContactForm(input: {
  name: string;
  email: string;
  phone: string;
  message: string;
  honeypot: string;
}): ContactValidation {
  const errors: string[] = [];

  // Honeypot: any value means a bot filled a field humans never see.
  if (input.honeypot && input.honeypot.trim() !== "") {
    errors.push("honeypot");
  }

  const sanitized: ContactFormFields = {
    name: sanitizeText(input.name).replace(/[\t\n]/g, " ").slice(0, MAX_NAME_LENGTH),
    email: sanitizeText(input.email).replace(/[\t\n]/g, "").slice(0, MAX_EMAIL_LENGTH),
    phone: sanitizeText(input.phone).slice(0, MAX_PHONE_LENGTH),
    message: sanitizeText(input.message).slice(0, MAX_MESSAGE_LENGTH),
  };

  if (sanitized.name.length < 2 || input.name.length > MAX_NAME_LENGTH) errors.push("name");
  if (
    sanitized.email.length < 3 ||
    input.email.length > MAX_EMAIL_LENGTH ||
    !EMAIL_PATTERN.test(sanitized.email)
  ) {
    errors.push("email");
  }
  const phoneDigits = sanitized.phone.replace(/\D/g, "");
  if (
    phoneDigits.length < 7 ||
    input.phone.length > MAX_PHONE_LENGTH ||
    !PHONE_PATTERN.test(sanitized.phone)
  ) {
    errors.push("phone");
  }
  if (
    sanitized.message.length < MIN_MESSAGE_LENGTH ||
    input.message.trim().length > MAX_MESSAGE_LENGTH
  ) {
    errors.push("message");
  }

  return { ok: errors.length === 0, errors, sanitized };
}

// --- Per-IP rate limiting (in-memory) -------------------------------------
// One entry per client IP: timestamps of recent accepted attempts.
// Limitation: this lives in the memory of a single server instance. On
// Amplify / serverless the map resets when an instance is recycled, so it
// is a cheap first layer only — Turnstile is the durable bot defence once
// its keys are configured. It still stops a single bot hammering the form
// in a burst, which is exactly how the spam flood arrived.
const attemptsByIp = new Map<string, number[]>();
const MAX_TRACKED_IPS = 10_000;

export function isRateLimited(ip: string, now = Date.now()): boolean {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  if (!attemptsByIp.has(ip) && attemptsByIp.size >= MAX_TRACKED_IPS) {
    for (const [key, timestamps] of attemptsByIp) {
      if (timestamps.every((timestamp) => timestamp <= cutoff)) attemptsByIp.delete(key);
    }
    if (attemptsByIp.size >= MAX_TRACKED_IPS) return true;
  }
  const recent = (attemptsByIp.get(ip) ?? []).filter((t) => t > cutoff);
  if (recent.length >= RATE_LIMIT_MAX_PER_HOUR) {
    attemptsByIp.set(ip, recent);
    return true;
  }
  recent.push(now);
  attemptsByIp.set(ip, recent);
  return false;
}

/** For tests only: clear the in-memory rate-limit state. */
export function clearRateLimitState(): void {
  attemptsByIp.clear();
}

/** Best-effort client IP from proxy headers (Amplify sits behind a proxy). */
export function clientIpFromHeaders(headers: {
  get(name: string): string | null;
}): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim() || "unknown";
  return headers.get("x-real-ip")?.trim() || "unknown";
}

// --- Cloudflare Turnstile --------------------------------------------------
// Amplify delivers environment secrets (created in the Amplify console) as
// a JSON string in process.env.secrets (Gen1 behaviour), e.g.
// {"TURNSTILE_SECRET_KEY":"0x4AAAA..."}. The plain Amplify environment
// variable reaches the build container but is NOT injected into this app's
// SSR server process at request time (only .env.production is), so fall
// back to process.env.secrets when TURNSTILE_SECRET_KEY is empty. The
// secret is never written to .env.production or a NEXT_PUBLIC_ variable.
//
// Runtime fetch (2026-11-28): process.env.secrets is populated only in
// the build container, never in the SSR server process — Deployment 7
// proved it (SSM setup clean in the build log, live GET still false).
// So, as a third fallback, fetch the secret at request time from SSM
// Parameter Store using the SSR compute role's credentials (the AWS SDK
// default credential chain). That is the only path that reaches the
// running server without baking the secret into .env.production.
export function turnstileSecret(): string {
  const direct = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (direct) return direct;
  const secretsJson = process.env.secrets?.trim();
  if (!secretsJson) return "";
  try {
    const parsed: unknown = JSON.parse(secretsJson);
    if (parsed && typeof parsed === "object") {
      const value = (parsed as Record<string, unknown>).TURNSTILE_SECRET_KEY;
      return typeof value === "string" ? value.trim() : "";
    }
  } catch {
    // Malformed process.env.secrets: treat as no secret rather than crash.
  }
  return "";
}

// Amplify app d1mwc7x488m8xn and its SSM parameters live in us-east-1,
// even though this app's data region defaults to us-east-2 in .env.production.
// The secret was created in Amplify Console Secret management with scope
// "All branches", so per AWS docs it lives under the shared path
// /amplify/shared/<app-id>/<secret-key>, not the branch path — but the
// branch path is tried first, the same branch-then-shared order Amplify's
// own secret() shim uses, in case a branch-scoped secret exists instead.
const TURNSTILE_SSM_PARAMETERS = [
  "/amplify/d1mwc7x488m8xn/main/TURNSTILE_SECRET_KEY",
  "/amplify/shared/d1mwc7x488m8xn/TURNSTILE_SECRET_KEY",
];
const TURNSTILE_SSM_REGION = process.env.TURNSTILE_SSM_REGION?.trim() || "us-east-1";
const SSM_FETCH_TIMEOUT_MS = 5_000;
const SSM_FAILURE_CACHE_MS = 60_000;

let ssmSecretCache: string | null = null;
let ssmSecretFailureUntil = 0;
let ssmSecretInFlight: Promise<string> | null = null;

function ssmFetchIsPossible(): boolean {
  // Only attempt an SSM fetch when AWS credentials could plausibly be
  // available to the SDK default credential chain: env credentials, a
  // Lambda runtime (Amplify SSR compute), or a container credentials
  // endpoint. Without any of these the SDK would burn the timeout
  // probing the instance metadata service on every call — in tests and
  // local dev there is nothing to fetch.
  return Boolean(
    process.env.AWS_ACCESS_KEY_ID ||
      process.env.AWS_ROLE_ARN ||
      process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
      process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.AWS_EXECUTION_ENV,
  );
}

async function fetchTurnstileSecretFromSsm(): Promise<string> {
  if (ssmSecretCache !== null) return ssmSecretCache;
  if (Date.now() < ssmSecretFailureUntil) return "";
  if (ssmSecretInFlight) return ssmSecretInFlight;
  ssmSecretInFlight = (async (): Promise<string> => {
    if (!ssmFetchIsPossible()) return "";
    try {
      const { SSMClient, GetParameterCommand } = await import("@aws-sdk/client-ssm");
      const client = new SSMClient({ region: TURNSTILE_SSM_REGION, maxAttempts: 1 });
      // Try the branch path first, then the shared (All branches) path.
      // A missing parameter on the first path is not a failure — move on
      // to the next path. Only fail (and cache the failure) when no path
      // returned a value.
      for (const parameterName of TURNSTILE_SSM_PARAMETERS) {
        try {
          const response = await client.send(
            new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
            { abortSignal: AbortSignal.timeout(SSM_FETCH_TIMEOUT_MS) },
          );
          const value = response.Parameter?.Value?.trim() ?? "";
          if (value) {
            ssmSecretCache = value;
            return value;
          }
        } catch (error) {
          // Log only the error name and the parameter name — never the
          // secret or the parameter value.
          console.error(
            "Contact form Turnstile secret fetch from SSM failed",
            parameterName,
            error instanceof Error ? error.name : "unknown error",
          );
        }
      }
      ssmSecretFailureUntil = Date.now() + SSM_FAILURE_CACHE_MS;
      return "";
    } catch (error) {
      // Fail closed: no secret, never a crash, never a partial value.
      // Log only the error name — never the secret or the parameter value.
      console.error(
        "Contact form Turnstile secret fetch from SSM failed",
        error instanceof Error ? error.name : "unknown error",
      );
      ssmSecretFailureUntil = Date.now() + SSM_FAILURE_CACHE_MS;
      return "";
    } finally {
      ssmSecretInFlight = null;
    }
  })();
  return ssmSecretInFlight;
}

/** For tests only: clear the in-memory SSM secret cache. */
export function clearTurnstileSsmCacheForTests(): void {
  ssmSecretCache = null;
  ssmSecretFailureUntil = 0;
  ssmSecretInFlight = null;
}

/** Resolve the Turnstile secret, in order: direct env var, process.env.secrets, runtime SSM fetch. */
export async function getTurnstileSecret(): Promise<string> {
  const sync = turnstileSecret();
  if (sync) return sync;
  return fetchTurnstileSecretFromSsm();
}

export async function turnstileConfigured(): Promise<boolean> {
  return Boolean(await getTurnstileSecret());
}

export async function verifyTurnstileToken(
  token: string,
  secret = "",
): Promise<boolean> {
  if (!token || token.length > 2048) return false;
  // The contact route passes process.env.TURNSTILE_SECRET_KEY || "" as an
  // explicit argument, so an empty string here must also fall back to
  // the secret lookup (env, process.env.secrets, runtime SSM) instead
  // of using the default parameter.
  const effectiveSecret = secret?.trim() ? secret.trim() : await getTurnstileSecret();
  try {
    if (!effectiveSecret) {
      console.error("Contact form Turnstile secret is not configured");
      return false;
    }
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ secret: effectiveSecret, response: token }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      console.error("Contact form Turnstile service returned an error", response.status);
      return false;
    }
    const data = (await response.json()) as { success?: boolean };
    return data.success === true;
  } catch (error) {
    console.error("Contact form Turnstile verification unavailable", error instanceof Error ? error.name : "unknown error");
    return false;
  }
}
