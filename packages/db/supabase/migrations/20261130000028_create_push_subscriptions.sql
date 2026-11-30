-- ==============================================================================
-- Smol Café — Migration 20261130000028: Web Push Subscriptions Table
-- Stores browser PushSubscription endpoints for staff roles (cashier, kitchen, barista, admin).
-- ==============================================================================

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_role
  ON push_subscriptions (role);

ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;

-- Service-role (used by server actions & API routes via createAdminClient) has full access
DROP POLICY IF EXISTS "Service role full access to push_subscriptions" ON push_subscriptions;
CREATE POLICY "Service role full access to push_subscriptions"
  ON push_subscriptions
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
