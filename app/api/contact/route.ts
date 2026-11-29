import { NextResponse, type NextRequest } from "next/server";
import { sendContactFormEmail } from "../../../lib/site/send-contact-email";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { getDynamoDocumentClient, hasAwsRuntimeCredentials } from "../../../lib/ehr/aws-runtime";
import { rlthAwsFoundation } from "../../../lib/rlth-aws-foundation";
import {
  HONEYPOT_FIELD,
  TURNSTILE_FIELD,
  clientIpFromHeaders,
  isRateLimited,
  readContactForm,
  turnstileConfigured,
  validateContactForm,
  verifyTurnstileToken,
} from "../../../lib/site/contact-antispam";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Version stamp — proves which build is actually serving POST /api/contact.
// GET /api/contact used to return 405; it now returns this JSON.
export async function GET() {
  return NextResponse.json({
    version: "2f73fef+contact-fix-2",
    runtimeCredentialsConfigured: hasAwsRuntimeCredentials(),
    region: rlthAwsFoundation.region,
    turnstileConfigured: await turnstileConfigured(),
  });
}

// Handles the public Contact page form (a plain HTML POST, no JavaScript
// required). Redirects back to /contact with a status flag the page reads
// to show a thank-you or error notice.
//
// ANTI-SPAM (2026-11-26, P0 fix for AWS SES Case 179496551900783): this
// form previously accepted any POST with non-empty fields, so bots posted
// directly to it and flooded connect@rlth.org — and the EHR
// consultation-alert — with thousands of spam emails, which got SES
// sending paused. Nothing below is sent or logged until the submission
// passes, in order: per-IP rate limiting, the honeypot check, strict
// server-side validation/sanitization, and Cloudflare Turnstile.
// Rejected submissions never reach SES and never
// create a DynamoDB/EHR alert.
//
// Every consultation request that PASSES those checks also gets logged as
// a standing alert inside the EHR — the same "won't go away until
// acknowledged" alert the provider already sees for new bookings,
// complete with a repeating chime. This is deliberately independent of
// whether the notification email succeeds: email delivery (SES sandbox,
// domain issues, spam filtering) has its own failure modes, and a
// consultation request must never go unnoticed just because an email
// didn't arrive. Best-effort — a DynamoDB hiccup here must never break
// the actual form submission for the person filling it out.
//
// TIMING FIX (2026-11-26): the route used to await the DynamoDB alert
// and then the SES send, with no timeout on either, before returning any
// redirect — so a missing credential or a hung AWS call left the plain
// POST hanging for tens of seconds and the page looked frozen, with no
// success or error shown. Both AWS calls now share one 8-second deadline,
// run concurrently so neither blocks the other, and the route always
// returns a redirect promptly. While SES is paused (Case 179496551900783),
// a submission whose EHR alert was recorded still returns ?sent=1 even
// though the email failed, so Kay still gets the inquiry in the EHR.
const AWS_CALL_TIMEOUT_MS = 10_000;
const AWS_DEADLINE_MS = 8_000;

/** Race a promise against a timeout; returns null on timeout. Never throws for a timeout. */
async function withTimeout<T>(promise: Promise<T>, ms = AWS_CALL_TIMEOUT_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function recordConsultationAlert({ name, email, phone, message }: { name: string; email: string; phone: string; message: string }): Promise<boolean> {
  try {
    const now = new Date().toISOString();
    const alertId = `consult_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const practiceId = "rlth";
    await getDynamoDocumentClient().send(new PutCommand({
      TableName: rlthAwsFoundation.clinicalRecordsTableName,
      Item: {
        PK: `PRACTICE#${practiceId}#BOOKING_ALERTS`,
        SK: `ALERT#${now}#${alertId}`,
        recordType: "consultation-alert",
        alertId,
        practiceId,
        clientId: "",
        clientName: name,
        contactEmail: email,
        contactPhone: phone,
        contactMessage: String(message || "").slice(0, 500),
        appointmentDate: "",
        appointmentTime: "",
        appointmentFormat: "",
        appointmentPurpose: "Website consultation request",
        bookedByRole: "public",
        createdAt: now,
        acknowledgedAt: "",
        acknowledgedBy: "",
      },
    }));
    return true;
  } catch {
    // Never let alert logging block the actual contact-form submission.
    return false;
  }
}

export async function POST(request: NextRequest) {
  const origin = request.nextUrl.origin;
  // Carry a validation failure through the redirect so the contact page
  // can show a specific notice (e.g. ?error=message) instead of the generic
  // one. Only known field names are carried through; everything else stays
  // the generic ?error=1 so an attacker cannot inject arbitrary text.
  const error = (field?: string) => {
    const safeField = field && ["name", "email", "phone", "message"].includes(field) ? field : "1";
    return NextResponse.redirect(new URL(`/contact?error=${safeField}`, origin), { status: 303 });
  };
  const startedAt = Date.now();
  console.log("contact POST start", { ip: clientIpFromHeaders(request.headers) });

  try {
    // 1. Per-IP rate limiting: max 5 submissions/hour per IP (in-memory,
    // per server instance — see lib/site/contact-antispam.ts).
    if (isRateLimited(clientIpFromHeaders(request.headers))) {
      return error();
    }

    let name = "";
    let email = "";
    let phone = "";
    let message = "";
    let honeypot = "";
    let turnstileToken = "";
    let wantsCopy = false;

    try {
      const form = await readContactForm(request);
      if (!form) return error();
      name = String(form.get("name") || "");
      email = String(form.get("email") || "");
      phone = String(form.get("phone") || "");
      message = String(form.get("message") || "");
      honeypot = String(form.get(HONEYPOT_FIELD) || "");
      turnstileToken = String(form.get(TURNSTILE_FIELD) || "");
      wantsCopy = form.get("copy") === "1";
    } catch {
      return error();
    }

    // 2. Honeypot: a filled hidden field means a bot. Pretend success so
    // bots cannot learn they were caught — and send/log nothing.
    const validation = validateContactForm({ name, email, phone, message, honeypot });
    console.log("contact POST validated", { ok: validation.ok, errors: validation.errors, ms: Date.now() - startedAt });
    if (validation.errors.includes("honeypot")) {
      return NextResponse.redirect(new URL("/contact?sent=1", origin), { status: 303 });
    }

    // 3. Strict server-side validation + sanitization (email format, field
    // lengths, HTML/control characters stripped). Never trust the browser.
    if (!validation.ok) {
      return error(validation.errors[0]);
    }
    const clean = validation.sanitized;

    // Missing or invalid configuration must never bypass verification.
    if (!turnstileToken || !await verifyTurnstileToken(turnstileToken, process.env.TURNSTILE_SECRET_KEY || "")) {
      if (!(await turnstileConfigured())) console.error("Contact form Turnstile is not configured");
      return error();
    }

    // 5. No AWS runtime credentials at all: fail fast instead of hanging
    // on DynamoDB/SES calls that can never succeed. Skip both AWS calls.
    if (!hasAwsRuntimeCredentials()) {
      return error();
    }

    // Only now — after every check has passed — log the standing in-EHR
    // alert and send the email, using the sanitized values. Both run
    // concurrently under one shared 8-second deadline, so a hung DynamoDB
    // or SES call cannot leave the form hanging with no response.
    const [emailResult, alertRecorded] = await Promise.race<[string | null, boolean | null]>([
      Promise.all([
        withTimeout(sendContactFormEmail({ ...clean, wantsCopy }), AWS_DEADLINE_MS),
        withTimeout(recordConsultationAlert(clean), AWS_DEADLINE_MS),
      ]),
      new Promise<[string | null, boolean | null]>((resolve) =>
        setTimeout(() => resolve(["email-error", false]), AWS_DEADLINE_MS),
      ),
    ]);

    if (emailResult === "sent") {
      return NextResponse.redirect(new URL("/contact?sent=1", origin), { status: 303 });
    }

    // SES is paused in us-east-1 (Case 179496551900783), so the email can
    // fail even for a genuine inquiry. If the EHR alert was recorded, the
    // inquiry is not lost — show success and log the email failure.
    if (alertRecorded) {
      console.error("Contact form email failed; inquiry recorded in EHR alert", emailResult);
      return NextResponse.redirect(new URL("/contact?sent=1", origin), { status: 303 });
    }

    // "not-configured" (no AWS runtime credentials, e.g. local dev) or
    // "email-pending-ses" / "email-error" (SES not yet out of sandbox, etc.)
    // with no EHR alert recorded either.
    return error();
  } catch (cause) {
    console.error("Contact form request failed", cause instanceof Error ? cause.name : "unknown error");
    return error();
  }
}
