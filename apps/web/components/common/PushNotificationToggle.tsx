"use client";

import React, { useState, useEffect, useCallback } from "react";
import { BellRing, BellOff, Loader2, Send, CheckCircle2 } from "lucide-react";

interface PushNotificationToggleProps {
  role: "cashier" | "kitchen" | "barista" | "admin";
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export const PushNotificationToggle: React.FC<PushNotificationToggleProps> = ({ role }) => {
  const [isSupported, setIsSupported] = useState(false);
  const [isInsecureHttp, setIsInsecureHttp] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>("default");
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const checkExistingSubscription = useCallback(async () => {
    if (typeof window === "undefined") return;

    if (!window.isSecureContext) {
      setIsInsecureHttp(true);
      return;
    }

    if (
      !("serviceWorker" in navigator) ||
      !("PushManager" in window) ||
      !("Notification" in window)
    ) {
      return;
    }

    setIsSupported(true);
    setPermission(Notification.permission);

    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      if (reg) {
        const sub = await reg.pushManager.getSubscription();
        setIsSubscribed(Boolean(sub));
      }
    } catch {
      // Ignore inspection errors
    }
  }, []);

  useEffect(() => {
    void checkExistingSubscription();
  }, [checkExistingSubscription]);

  const showTempMessage = (msg: string) => {
    setStatusMessage(msg);
    setTimeout(() => setStatusMessage(null), 3500);
  };

  const handleEnablePush = async () => {
    if (isLoading) return;

    const vapidPublicKey =
      process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim() ||
      "BDv8hs7ERwIZFdnumauywNeU2Mb5SbvTwFm8tAZwpk0GS_pMCvhjIujgtKAo-lZ8yhmTINYIFCR9HxQ5oYrDEmw";

    setIsLoading(true);
    try {
      const perm = await Notification.requestPermission();
      setPermission(perm);

      if (perm !== "granted") {
        showTempMessage("Permission denied in browser");
        return;
      }

      const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;

      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        });
      }

      const res = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role,
          subscription: subscription.toJSON(),
        }),
      });

      const data = (await res.json()) as { success?: boolean; message?: string };
      if (!res.ok || !data.success) {
        showTempMessage(data.message || "Failed to save subscription");
        return;
      }

      setIsSubscribed(true);
      showTempMessage("Background alerts enabled!");
    } catch (err) {
      console.warn("[PushNotificationToggle] Enable error:", err);
      showTempMessage("Could not enable alerts");
    } finally {
      setIsLoading(false);
    }
  };

  const handleDisablePush = async () => {
    if (isLoading) return;
    setIsLoading(true);
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await fetch("/api/push/subscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        await sub.unsubscribe();
      }
      setIsSubscribed(false);
      showTempMessage("Background alerts paused");
    } catch (err) {
      console.warn("[PushNotificationToggle] Disable error:", err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleTestAlert = async () => {
    if (isTesting) return;
    setIsTesting(true);
    try {
      const res = await fetch("/api/push/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
      const data = (await res.json()) as { success?: boolean; sent?: number; message?: string };
      if (res.ok && data.success) {
        showTempMessage(
          data.sent && data.sent > 0
            ? `Test alert sent (${data.sent})`
            : "No active devices registered"
        );
      } else {
        showTempMessage(data.message || "Test alert failed");
      }
    } catch {
      showTempMessage("Network error sending test");
    } finally {
      setIsTesting(false);
    }
  };

  if (!isSupported && isInsecureHttp) {
    return (
      <div className="relative flex items-center shrink-0">
        <button
          type="button"
          onClick={() => showTempMessage("Push alerts require HTTPS (open via https:// or deployed URL)")}
          className="flex h-7 sm:h-8 items-center gap-1 rounded-full border border-amber-400/60 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/40 px-2 text-[10.5px] font-mono font-bold text-amber-800 dark:text-amber-300 cursor-pointer shrink-0"
          title="Background Push Alerts require HTTPS"
        >
          <BellOff className="h-3.5 w-3.5 shrink-0" />
          <span>HTTPS</span>
        </button>
        {statusMessage && (
          <div className="absolute right-0 top-full mt-2 z-50 whitespace-nowrap rounded-xl border border-[#C9AE8B]/50 dark:border-stone-700 bg-[#241F1C] dark:bg-stone-800 px-3 py-1.5 text-[11px] font-mono font-bold text-[#FAF4EB] shadow-lg">
            {statusMessage}
          </div>
        )}
      </div>
    );
  }

  if (!isSupported) return null;

  return (
    <div className="relative flex items-center gap-1.5 shrink-0">
      {isSubscribed ? (
        <>
          <button
            type="button"
            onClick={handleDisablePush}
            disabled={isLoading}
            className="flex h-7 sm:h-8 items-center gap-1.5 rounded-full border border-emerald-400/60 dark:border-emerald-700/60 bg-emerald-50 dark:bg-emerald-950/60 px-2.5 text-[11px] font-mono font-bold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 transition cursor-pointer shrink-0"
            title="Background Push Alerts Active (Click to pause)"
          >
            {isLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            )}
            <span className="lg:hidden">Alerts</span>
            <span className="hidden lg:inline">Alerts Active</span>
          </button>

          <button
            type="button"
            onClick={handleTestAlert}
            disabled={isTesting}
            className="flex h-7 sm:h-8 items-center gap-1 rounded-full border border-[#C9AE8B]/50 dark:border-stone-700 bg-[#FAF4EB] dark:bg-stone-900 px-2 sm:px-2.5 text-[11px] font-mono font-bold text-[#725039] dark:text-[#C9AE8B] hover:bg-[#F3E7D3] dark:hover:bg-stone-800 transition cursor-pointer shrink-0"
            title="Send a test background push notification to verify lock-screen alerts"
          >
            {isTesting ? (
              <Loader2 className="h-3 w-3 animate-spin shrink-0" />
            ) : (
              <Send className="h-3 w-3 text-[#B72E35] dark:text-[#F2C84B] shrink-0" />
            )}
            <span className="sm:hidden">Test</span>
            <span className="hidden sm:inline">Test Alert</span>
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={handleEnablePush}
          disabled={isLoading}
          className={`flex h-7 sm:h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-mono font-bold transition cursor-pointer shrink-0 shadow-xs ${
            permission === "denied"
              ? "border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300"
              : "border-[#B72E35]/40 dark:border-amber-500/40 bg-[#B72E35]/10 dark:bg-amber-500/15 text-[#B72E35] dark:text-amber-300 hover:bg-[#B72E35] hover:text-white dark:hover:bg-amber-500 dark:hover:text-stone-950"
          }`}
          title={
            permission === "denied"
              ? "Notifications are blocked in your browser settings"
              : "Enable lock-screen & background push alerts for new orders"
          }
        >
          {isLoading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          ) : permission === "denied" ? (
            <BellOff className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <BellRing className="h-3.5 w-3.5 shrink-0 animate-pulse" />
          )}
          <span className="sm:hidden">
            {permission === "denied" ? "Blocked" : "Alerts"}
          </span>
          <span className="hidden sm:inline">
            {permission === "denied" ? "Alerts Blocked" : "Enable Background Alerts"}
          </span>
        </button>
      )}

      {statusMessage && (
        <div className="absolute right-0 top-full mt-2 z-50 whitespace-nowrap rounded-xl border border-[#C9AE8B]/50 dark:border-stone-700 bg-[#241F1C] dark:bg-stone-800 px-3 py-1.5 text-[11px] font-mono font-bold text-[#FAF4EB] shadow-lg">
          {statusMessage}
        </div>
      )}
    </div>
  );
};
