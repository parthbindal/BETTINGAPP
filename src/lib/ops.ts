import { unstable_rethrow } from "next/navigation";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";

/**
 * True for the errors Next.js throws to steer a render (a redirect, or I/O cut off
 * when a prefetch's prerender completes). They are control flow, not failures, so
 * the error monitor never records them.
 */
function isRenderControlFlow(err: unknown): boolean {
  // Provider wrappers re-throw these inside their own error, so look through `cause` too.
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    try {
      unstable_rethrow(e);
    } catch {
      return true;
    }
    // A fetch cut off when a prerender completes: Next.js's own wording, seen on /markets/[ticker] on 2026-12-02.
    if (e instanceof Error && /During prerendering, fetch\(\) rejects when the prerender is complete/.test(e.message)) return true;
  }
  return false;
}

/** Persist an error for the admin error monitor; never throws. */
export async function logError(scope: string, err: unknown, meta?: Record<string, unknown>) {
  if (isRenderControlFlow(err)) return;
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack ?? null : null;
  console.error(`[${scope}]`, message);
  try {
    await db.errorLog.create({ data: { scope, message, stack, meta: (meta ?? undefined) as Prisma.InputJsonValue | undefined } });
  } catch {
    /* logging must never break the request */
  }
}

export async function recordProviderHealth(provider: string, ok: boolean, latencyMs: number, error?: string) {
  try {
    const existing = await db.providerHealth.findUnique({ where: { provider } });
    const sameDay = existing?.updatedAt && existing.updatedAt.toDateString() === new Date().toDateString();
    const callsToday = (sameDay ? existing?.callsToday ?? 0 : 0) + 1;
    await db.providerHealth.upsert({
      where: { provider },
      create: {
        provider,
        status: ok ? "ok" : "down",
        lastSuccessAt: ok ? new Date() : null,
        lastErrorAt: ok ? null : new Date(),
        lastError: ok ? null : error ?? null,
        latencyMs,
        callsToday,
      },
      update: {
        status: ok ? "ok" : existing?.lastSuccessAt && Date.now() - existing.lastSuccessAt.getTime() < 3600_000 ? "degraded" : "down",
        lastSuccessAt: ok ? new Date() : undefined,
        lastErrorAt: ok ? undefined : new Date(),
        lastError: ok ? null : error ?? null,
        latencyMs,
        callsToday,
      },
    });
  } catch {
    /* ignore */
  }
}

export async function setProviderUnconfigured(provider: string, note: string) {
  try {
    await db.providerHealth.upsert({
      where: { provider },
      create: { provider, status: "unconfigured", lastError: note },
      update: { status: "unconfigured", lastError: note },
    });
  } catch {
    /* ignore */
  }
}

/** Feature usage event for the admin dashboard. Fire-and-forget. */
export function trackUsage(feature: string, userId?: string | null, meta?: Record<string, unknown>) {
  db.usageEvent
    .create({ data: { feature, userId: userId ?? null, meta: (meta ?? undefined) as Prisma.InputJsonValue | undefined } })
    .catch(() => {});
}

/** Wrap a provider call: timing + health recording. */
export async function withProvider<T>(provider: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  try {
    const out = await fn();
    await recordProviderHealth(provider, true, Date.now() - start);
    return out;
  } catch (e) {
    await recordProviderHealth(provider, false, Date.now() - start, e instanceof Error ? e.message : String(e));
    throw e;
  }
}
