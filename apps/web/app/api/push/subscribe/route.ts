import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import type { PushRole } from "@/lib/push";

const ALLOWED_ROLES = new Set<PushRole>(["cashier", "kitchen", "barista", "admin"]);

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      role?: string;
      subscription?: {
        endpoint?: string;
        keys?: {
          p256dh?: string;
          auth?: string;
        };
      };
    };

    const role = (body.role || "").toLowerCase() as PushRole;
    if (!ALLOWED_ROLES.has(role)) {
      return NextResponse.json(
        { success: false, message: "Invalid staff role for push subscription." },
        { status: 400 }
      );
    }

    const endpoint = body.subscription?.endpoint?.trim();
    const p256dh = body.subscription?.keys?.p256dh?.trim();
    const auth = body.subscription?.keys?.auth?.trim();

    if (!endpoint || !p256dh || !auth) {
      return NextResponse.json(
        { success: false, message: "Missing PushSubscription endpoint or encryption keys." },
        { status: 400 }
      );
    }

    const userAgent = req.headers.get("user-agent") || null;
    const supabase = createAdminClient();
    const now = new Date().toISOString();

    const { error } = await supabase.from("push_subscriptions").upsert(
      {
        role,
        endpoint,
        p256dh,
        auth,
        user_agent: userAgent,
        updated_at: now,
      },
      { onConflict: "endpoint" }
    );

    if (error) {
      console.error("[api/push/subscribe] Failed to upsert subscription:", error);
      const isMissingTable =
        error.code === "PGRST205" ||
        error.code === "42P01" ||
        error.message?.includes("push_subscriptions");
      return NextResponse.json(
        {
          success: false,
          message: isMissingTable
            ? "Database table 'push_subscriptions' missing. Please run migration 20261130000028_create_push_subscriptions.sql in Supabase."
            : error.message || "Failed to save push subscription.",
        },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[api/push/subscribe] POST error:", err);
    return NextResponse.json(
      { success: false, message: "Invalid request payload." },
      { status: 400 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    let endpoint = req.nextUrl.searchParams.get("endpoint")?.trim();

    if (!endpoint) {
      try {
        const body = (await req.json()) as { endpoint?: string };
        endpoint = body.endpoint?.trim();
      } catch {
        // Ignore empty body
      }
    }

    if (!endpoint) {
      return NextResponse.json(
        { success: false, message: "Subscription endpoint is required." },
        { status: 400 }
      );
    }

    const supabase = createAdminClient();
    const { error } = await supabase
      .from("push_subscriptions")
      .delete()
      .eq("endpoint", endpoint);

    if (error) {
      console.error("[api/push/subscribe] Failed to delete subscription:", error);
      return NextResponse.json(
        { success: false, message: "Failed to remove push subscription." },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[api/push/subscribe] DELETE error:", err);
    return NextResponse.json(
      { success: false, message: "Invalid request." },
      { status: 400 }
    );
  }
}
