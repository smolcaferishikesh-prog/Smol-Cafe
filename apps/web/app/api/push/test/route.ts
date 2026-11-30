import { NextRequest, NextResponse } from "next/server";
import { sendPushToRole, type PushRole } from "@/lib/push";

const ALLOWED_ROLES = new Set<PushRole>(["cashier", "kitchen", "barista", "admin"]);

const ROLE_URLS: Record<PushRole, string> = {
  cashier: "/cashier",
  kitchen: "/kitchen",
  barista: "/barista",
  admin: "/admin",
};

const ROLE_LABELS: Record<PushRole, string> = {
  cashier: "Cashier Desk",
  kitchen: "Kitchen KDS",
  barista: "Barista Station",
  admin: "Admin Tower",
};

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as { role?: string };
    const role = (body.role || "").toLowerCase() as PushRole;

    if (!ALLOWED_ROLES.has(role)) {
      return NextResponse.json(
        { success: false, message: "Invalid role." },
        { status: 400 }
      );
    }

    if (!process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
      return NextResponse.json(
        {
          success: false,
          message: "VAPID keys are not configured on the server.",
        },
        { status: 503 }
      );
    }

    const result = await sendPushToRole(role, {
      title: `smol café • ${ROLE_LABELS[role]} Test`,
      body: "Background alerts are active! Lock-screen & closed-app notifications are working.",
      url: ROLE_URLS[role],
      tag: `smol-test-${role}-${Date.now()}`,
    });

    return NextResponse.json({
      success: true,
      ...result,
    });
  } catch (err) {
    console.error("[api/push/test] Error sending test push:", err);
    return NextResponse.json(
      { success: false, message: "Failed to send test alert." },
      { status: 500 }
    );
  }
}
