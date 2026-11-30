"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { createAdminClient, isMockDatabase } from "@/lib/supabase/admin";
import { requireStaffAuth, setStaffSessionCookie } from "@/lib/auth/rbac";
import { broadcastSyncEvent } from "@/lib/sync-events";
import type { OrderStatus } from "@smol-cafe/db";
import { generateRequestId, logger } from "@/lib/observability/logger";
import { captureAppException } from "@/lib/observability/sentry";

const STAFF_SESSION_COOKIE = "smol_staff_session";

import { isBeverageItem, deriveStationStatus, deriveAggregateOrderStatus } from "@/lib/station-utils";
import { extractOrderInstructions } from "@/lib/order-instructions";

export interface BaristaOrderItem {
  id: string;
  name: string;
  qty: number;
  itemStatus: string;
  isBeverage: boolean;
  notes?: string;
  modifiers?: string[];
}

export interface BaristaTicket {
  id: string;
  orderNo: number;
  tableLabel: string;
  tableId: string;
  guestName?: string | null;
  status: OrderStatus;
  submittedAt: string | null;
  acceptedAt: string | null;
  readyAt: string | null;
  instructions?: string | null;
  items: BaristaOrderItem[];
}

export interface FetchBaristaOrdersResult {
  success: boolean;
  orders: BaristaTicket[];
  message?: string;
}

/**
 * Server Action: Fetches all active beverage and coffee orders for the Barista desk
 */
export async function fetchBaristaOrdersAction(): Promise<FetchBaristaOrdersResult> {
  const supabase = createAdminClient();

  try {
    // 1. Fetch active orders (accepted, preparing, ready, served)
    const activeStatuses = ["ACCEPTED", "PREPARING", "READY", "SERVED"];
    const { data: orders, error: ordersError } = await supabase
      .from("orders")
      .select("*")
      .in("status", activeStatuses)
      .order("created_at", { ascending: true });

    if (ordersError || !orders) {
      console.error("fetchBaristaOrdersAction error:", ordersError);
      return { success: false, orders: [], message: "Failed to fetch barista orders." };
    }

    if (orders.length === 0) {
      return { success: true, orders: [] };
    }

    const orderIds = orders.map((o) => o.id);
    const sessionIds = orders
      .map((o) => o.table_session_id)
      .filter((id): id is string => Boolean(id));

    // 2. Parallelize Table Sessions & Order Items queries concurrently
    const [sessionsRes, orderItemsRes] = await Promise.all([
      sessionIds.length > 0
        ? supabase.from("table_sessions").select("id, table_id").in("id", sessionIds)
        : Promise.resolve({ data: [] }),
      supabase.from("order_items").select("*").in("order_id", orderIds),
    ]);

    const sessions = sessionsRes.data || [];
    const orderItems = orderItemsRes.data || [];

    const tableIds = sessions
      .map((s) => s.table_id)
      .filter((id): id is string => Boolean(id));

    const missingNameIds = (orderItems || [])
      .filter((it: { name_snapshot?: string | null; menu_item_id?: string | null }) => (!it.name_snapshot || it.name_snapshot === "Smol Item" || it.name_snapshot === "Artisanal Item") && it.menu_item_id)
      .map((it: { menu_item_id?: string | null }) => it.menu_item_id as string);

    const missingCustomerProfileIds = orders
      .filter((o) => !(o as { customer_name?: string | null }).customer_name && o.customer_id)
      .map((o) => o.customer_id as string);

    // 3. Parallelize Dining Tables, Menu Items & Profile display_name lookup concurrently (never select phone)
    const [tablesRes, dbMenuItemsRes, profilesRes] = await Promise.all([
      tableIds.length > 0
        ? supabase.from("dining_tables").select("id, label").in("id", tableIds)
        : Promise.resolve({ data: [] }),
      missingNameIds.length > 0
        ? supabase.from("menu_items").select("id, name").in("id", missingNameIds)
        : Promise.resolve({ data: [] }),
      missingCustomerProfileIds.length > 0
        ? supabase.from("profiles").select("id, display_name").in("id", missingCustomerProfileIds)
        : Promise.resolve({ data: [] }),
    ]);

    const profileNameMap = new Map<string, string>();
    for (const p of profilesRes.data || []) {
      if (p.display_name) profileNameMap.set(p.id, p.display_name.trim());
    }

    const tableLabelMap = new Map<string, { label: string; tableId: string }>();
    const tableMap = new Map<string, string>();
    for (const t of tablesRes.data || []) {
      tableMap.set(t.id, t.label);
    }
    for (const s of sessions) {
      if (s.table_id && tableMap.has(s.table_id)) {
        tableLabelMap.set(s.id, {
          label: tableMap.get(s.table_id)!,
          tableId: s.table_id,
        });
      }
    }

    const nameLookup = new Map<string, string>();
    for (const m of dbMenuItemsRes.data || []) {
      nameLookup.set(m.id, m.name);
    }

    const itemsByOrder = new Map<string, BaristaOrderItem[]>();
    for (const item of (orderItems as Array<{
      id: string;
      order_id: string;
      menu_item_id?: string;
      name_snapshot: string;
      qty: number;
      item_status: string;
    }>) || []) {
      if (!itemsByOrder.has(item.order_id)) {
        itemsByOrder.set(item.order_id, []);
      }
      const resolvedName =
        item.name_snapshot && item.name_snapshot !== "Smol Item" && item.name_snapshot !== "Artisanal Item"
          ? item.name_snapshot
          : (item.menu_item_id && nameLookup.get(item.menu_item_id)) || item.name_snapshot || "Artisanal Item";

      itemsByOrder.get(item.order_id)!.push({
        id: item.id,
        name: resolvedName,
        qty: item.qty,
        itemStatus: item.item_status || "PENDING",
        isBeverage: isBeverageItem(resolvedName),
      });
    }

    // 4. Assemble barista tickets:
    // Only orders with DISPATCHED beverages are routed to Barista Desk
    const tickets: BaristaTicket[] = [];

    for (const o of orders) {
      const allItems = itemsByOrder.get(o.id) || [];
      const dispatchedBeverageItems = allItems.filter(
        (i) => i.isBeverage && i.itemStatus && i.itemStatus !== "PENDING" && i.itemStatus !== "DRAFT" && i.itemStatus !== "SUBMITTED"
      );
      if (dispatchedBeverageItems.length === 0) {
        continue;
      }

      const tableInfo = o.table_session_id ? tableLabelMap.get(o.table_session_id) : null;
      const customerName =
        (o as { customer_name?: string | null }).customer_name?.trim() ||
        (o.customer_id ? profileNameMap.get(o.customer_id) : null) ||
        null;

      tickets.push({
        id: o.id,
        orderNo: o.order_no,
        tableLabel: tableInfo?.label || "01",
        tableId: tableInfo?.tableId || "",
        guestName: customerName,
        status: deriveStationStatus(dispatchedBeverageItems, o.status as OrderStatus),
        submittedAt: o.submitted_at || o.created_at,
        acceptedAt: o.accepted_at,
        readyAt: o.ready_at,
        instructions: extractOrderInstructions(o),
        items: dispatchedBeverageItems,
      });
    }

    return { success: true, orders: tickets };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to fetch barista orders.";
    console.error("fetchBaristaOrdersAction error:", err);
    return { success: false, orders: [], message };
  }
}

/**
 * Server Action: Transition Order Status from Barista Desk
 */
export async function transitionBaristaOrderStatusAction(
  orderId: string,
  fromStatus: OrderStatus,
  toStatus: OrderStatus
): Promise<{ success: boolean; message?: string; currentStatus?: OrderStatus }> {
  const auth = await requireStaffAuth(["barista", "admin", "super_admin", "kitchen", "chef", "cashier"]);
  if (!auth.authorized) {
    return { success: false, message: auth.message || "Unauthorized: Barista staff access required." };
  }

  const requestId = generateRequestId();
  const startTime = Date.now();
  const supabase = createAdminClient();

  try {
    const { data: currentOrder, error: checkError } = await supabase
      .from("orders")
      .select("id, status, accepted_at")
      .eq("id", orderId)
      .single();

    if (checkError || !currentOrder) {
      return { success: false, message: "Order not found." };
    }

    const normalizedToStatus: OrderStatus =
      (toStatus as string) === "COMPLETED" ? "SERVED" : toStatus;

    // Fetch all items belonging to this order
    const { data: dbItems } = await supabase
      .from("order_items")
      .select("id, name_snapshot, item_status")
      .eq("order_id", orderId);

    // Update Barista drink items in order_items
    const drinkItemIds = (dbItems || [])
      .filter((it) => isBeverageItem(it.name_snapshot))
      .map((it) => it.id);

    if (drinkItemIds.length > 0) {
      await supabase
        .from("order_items")
        .update({ item_status: normalizedToStatus })
        .in("id", drinkItemIds);
    }

    // Derive overall aggregate order status
    const allItemsUpdated = (dbItems || []).map((it) => ({
      name: it.name_snapshot,
      itemStatus: drinkItemIds.includes(it.id) ? normalizedToStatus : (it.item_status || "PENDING"),
    }));

    const newAggregateStatus = deriveAggregateOrderStatus(
      allItemsUpdated,
      currentOrder.status as OrderStatus
    );

    const nowIso = new Date().toISOString();
    const updatePayload: Record<string, unknown> = {
      status: newAggregateStatus,
      updated_at: nowIso,
    };

    if (newAggregateStatus === "PREPARING" && !currentOrder.accepted_at) {
      updatePayload.accepted_at = nowIso;
    }
    if (newAggregateStatus === "READY") {
      updatePayload.ready_at = nowIso;
    }
    if (newAggregateStatus === "SERVED") {
      updatePayload.served_at = nowIso;
    }

    const { error: updateError } = await supabase
      .from("orders")
      .update(updatePayload)
      .eq("id", orderId);

    if (updateError) {
      return { success: false, message: "Failed to update order status." };
    }

    // Broadcast station-specific event + aggregate event
    broadcastSyncEvent({
      type: "TICKET_STATUS_CHANGED",
      orderId,
      station: "BARISTA",
      status: normalizedToStatus,
      timestamp: Date.now(),
    });

    broadcastSyncEvent({
      type: "STATUS_CHANGED",
      orderId,
      status: newAggregateStatus,
      timestamp: Date.now(),
    });

    return {
      success: true,
      currentStatus: normalizedToStatus,
      message: `Brew status updated to ${normalizedToStatus}`,
    };
  } catch (err: unknown) {
    captureAppException(err, { requestId, orderId });
    const message = err instanceof Error ? err.message : "Internal server error.";
    return { success: false, message };
  }
}

/**
 * Fast Server Action: Fetch a single active Barista ticket by Order ID (~15ms response)
 */
export async function fetchSingleBaristaTicketAction(
  orderId: string
): Promise<{ success: boolean; ticket?: BaristaTicket; reason?: string }> {
  try {
    const supabase = createAdminClient();
    const { data: o, error } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .maybeSingle();

    if (error || !o) return { success: false };

    // Do not return cancelled or rejected orders to barista desk
    if (o.status === "PENDING_CONFIRMATION" || o.status === "DRAFT" || o.status === "CANCELLED" || o.status === "REJECTED") {
      return { success: false };
    }

    let tableLabel = "01";
    let tableId = "table-01";
    if (o.table_session_id) {
      const { data: session } = await supabase
        .from("table_sessions")
        .select("table_id")
        .eq("id", o.table_session_id)
        .maybeSingle();
      if (session?.table_id) {
        tableId = session.table_id;
        const { data: table } = await supabase
          .from("dining_tables")
          .select("label")
          .eq("id", session.table_id)
          .maybeSingle();
        if (table?.label) tableLabel = table.label;
      }
    }

    const { data: orderItems } = await supabase
      .from("order_items")
      .select("*")
      .eq("order_id", orderId);

    // Resolve any missing name snapshots from menu_items table
    const missingNameIds = (orderItems || [])
      .filter((it: { name_snapshot?: string | null; menu_item_id?: string | null }) => (!it.name_snapshot || it.name_snapshot === "Smol Item" || it.name_snapshot === "Artisanal Item") && it.menu_item_id)
      .map((it: { menu_item_id?: string | null }) => it.menu_item_id as string);

    const nameMap = new Map<string, string>();
    if (missingNameIds.length > 0) {
      const { data: items } = await supabase.from("menu_items").select("id, name").in("id", missingNameIds);
      (items || []).forEach((m) => nameMap.set(m.id, m.name));
    }

    const items: BaristaOrderItem[] = (orderItems || []).map((item: { id: string; name_snapshot?: string | null; menu_item_id?: string | null; qty?: number; item_status?: BaristaOrderItem["itemStatus"] }) => {
      const resolvedName =
        item.name_snapshot && item.name_snapshot !== "Smol Item" && item.name_snapshot !== "Artisanal Item"
          ? item.name_snapshot
          : (item.menu_item_id && nameMap.get(item.menu_item_id)) || item.name_snapshot || "Artisanal Item";

      return {
        id: item.id,
        name: resolvedName,
        qty: item.qty || 1,
        itemStatus: item.item_status || "PENDING",
        isBeverage: isBeverageItem(resolvedName),
      };
    });

    const beverageItems = items.filter((item) => item.isBeverage && item.itemStatus && item.itemStatus !== "PENDING" && item.itemStatus !== "DRAFT");
    if (beverageItems.length === 0) {
      return { success: false, reason: "NO_DISPATCHED_BEVERAGE_ITEMS" };
    }

    let customerName: string | null = (o as { customer_name?: string | null }).customer_name?.trim() || null;
    if (!customerName && o.customer_id) {
      const { data: prof } = await supabase
        .from("profiles")
        .select("display_name")
        .eq("id", o.customer_id)
        .maybeSingle();
      if (prof?.display_name) {
        customerName = prof.display_name.trim() || null;
      }
    }

    const ticket: BaristaTicket = {
      id: o.id,
      orderNo: o.order_no,
      tableLabel,
      tableId,
      guestName: customerName,
      status: deriveStationStatus(beverageItems, o.status as OrderStatus),
      submittedAt: o.submitted_at || o.created_at,
      acceptedAt: o.accepted_at,
      readyAt: o.ready_at,
      instructions: extractOrderInstructions(o),
      items: beverageItems,
    };

    return { success: true, ticket };
  } catch (err) {
    console.error("Error in fetchSingleBaristaTicketAction:", err);
    return { success: false };
  }
}


/**
 * Server Action: Check if staff is logged in
 */
export async function checkStaffAuthAction(): Promise<boolean> {
  const cookieStore = await cookies();
  return Boolean(cookieStore.get(STAFF_SESSION_COOKIE)?.value);
}

import { getStoredCredentials } from "@/lib/auth/credentials";

/**
 * Server Action: Staff login
 */
export async function staffLoginAction(
  pinOrPassword: string
): Promise<{ success: boolean; message?: string }> {
  const creds = await getStoredCredentials();
  const trimmed = pinOrPassword.trim();
  if (trimmed === creds.barista.pin || (creds.admin.password && trimmed === creds.admin.password)) {
    await setStaffSessionCookie("barista");
    return { success: true };
  }

  return { success: false, message: "Invalid Barista Station PIN." };
}

/**
 * Server Action: Staff logout
 */
export async function staffLogoutAction(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(STAFF_SESSION_COOKIE);
}
