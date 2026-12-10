import webpush from "web-push";
import { createAdminClient } from "@/lib/supabase/admin";

export type PushRole = "cashier" | "kitchen" | "barista" | "admin";

export interface PushNotificationPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

const DEFAULT_VAPID_PUBLIC_KEY =
  "BDv8hs7ERwIZFdnumauywNeU2Mb5SbvTwFm8tAZwpk0GS_pMCvhjIujgtKAo-lZ8yhmTINYIFCR9HxQ5oYrDEmw";
const DEFAULT_VAPID_PRIVATE_KEY =
  "Ee3AMxyaP7jshqR6_-JxvmyLenijaE5vmWLiEgPxWRM";
const DEFAULT_VAPID_SUBJECT = "https://www.smolcafe.in";

let vapidConfigured = false;

function ensureVapidConfigured(): boolean {
  if (vapidConfigured) return true;

  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim() || DEFAULT_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim() || DEFAULT_VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT;

  if (!publicKey || !privateKey) {
    return false;
  }

  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    vapidConfigured = true;
    return true;
  } catch (err) {
    console.warn("[push] Failed to configure VAPID details:", err);
    return false;
  }
}

/**
 * Sends a background Web Push notification to all active staff subscriptions for a given role.
 * Automatically cleans up expired/unsubscribed endpoints (HTTP 404 / 410).
 * Non-throwing so upstream order workflows never fail due to push delivery.
 */
export async function sendPushToRole(
  role: PushRole,
  payload: PushNotificationPayload
): Promise<{ sent: number; failed: number; removed: number }> {
  try {
    if (!ensureVapidConfigured()) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const supabase = createAdminClient();
    const { data: subscriptions, error } = await supabase
      .from("push_subscriptions")
      .select("id, endpoint, p256dh, auth")
      .eq("role", role);

    if (error || !subscriptions || subscriptions.length === 0) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const serializedPayload = JSON.stringify({
      title: payload.title,
      body: payload.body,
      url: payload.url,
      tag: payload.tag || `smol-${role}-alert`,
    });

    const expiredEndpoints: string[] = [];
    let sent = 0;
    let failed = 0;

    const results = await Promise.allSettled(
      subscriptions.map(async (sub: { id: string; endpoint: string; p256dh: string; auth: string }) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: {
                p256dh: sub.p256dh,
                auth: sub.auth,
              },
            },
            serializedPayload,
            {
              TTL: 60 * 5, // 5 minutes TTL for urgent order alerts
              urgency: "high",
            }
          );
          sent++;
        } catch (err: unknown) {
          failed++;
          const statusCode =
            typeof err === "object" && err !== null && "statusCode" in err
              ? Number((err as { statusCode?: unknown }).statusCode)
              : 0;
          if (statusCode === 404 || statusCode === 410) {
            expiredEndpoints.push(sub.endpoint);
          } else {
            console.warn(`[push] Failed to deliver push to ${role} (${sub.endpoint.slice(0, 40)}...):`, err);
          }
        }
      })
    );

    void results;

    if (expiredEndpoints.length > 0) {
      try {
        await supabase
          .from("push_subscriptions")
          .delete()
          .in("endpoint", expiredEndpoints);
      } catch (cleanupErr) {
        console.warn("[push] Failed to delete expired push subscriptions:", cleanupErr);
      }
    }

    return { sent, failed, removed: expiredEndpoints.length };
  } catch (err) {
    console.warn(`[push] Unexpected error in sendPushToRole(${role}):`, err);
    return { sent: 0, failed: 0, removed: 0 };
  }
}
