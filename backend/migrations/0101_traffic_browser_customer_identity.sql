-- DART CODE GUIDE | backend/migrations/0101_traffic_browser_customer_identity.sql
-- الغرض: الاحتفاظ بربط متصفح الزائر بالعميل بعد الخروج دون أي صلاحيات حساب.
ALTER TABLE traffic_analytics_visitors
  ADD COLUMN customer_user_id UUID REFERENCES users(id) ON DELETE SET NULL;

-- Preserve existing visit-N numbers and account-attributed history. Where an
-- old browser used several accounts, remember only its latest known account.
UPDATE traffic_analytics_visitors visitor
SET customer_user_id=latest.customer_user_id
FROM (
  SELECT DISTINCT ON (visitor_id) visitor_id, customer_user_id
  FROM traffic_analytics_events
  WHERE customer_user_id IS NOT NULL
  ORDER BY visitor_id, occurred_at DESC, event_key DESC
) latest
WHERE visitor.visitor_id=latest.visitor_id;

-- Earlier anonymous returns on an already-known browser should display its
-- known customer too. Never overwrite an event already assigned to an account.
UPDATE traffic_analytics_events event
SET customer_user_id=visitor.customer_user_id
FROM traffic_analytics_visitors visitor
WHERE event.visitor_id=visitor.visitor_id AND event.customer_user_id IS NULL
  AND visitor.customer_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION dart_ensure_traffic_visitor() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE known_customer UUID;
BEGIN
  INSERT INTO public.traffic_analytics_visitors (visitor_id)
  SELECT NEW.visitor_id
  WHERE NOT EXISTS (
    SELECT 1 FROM public.traffic_analytics_visitors WHERE visitor_id=NEW.visitor_id
  )
  ON CONFLICT (visitor_id) DO NOTHING;

  -- Serialize logins/events for this browser. This identity is analytics-only;
  -- authentication and cart ownership still require the actual session token.
  SELECT customer_user_id INTO known_customer
  FROM public.traffic_analytics_visitors WHERE visitor_id=NEW.visitor_id FOR UPDATE;
  IF NEW.customer_user_id IS NOT NULL THEN
    IF NEW.customer_user_id IS DISTINCT FROM known_customer THEN
      UPDATE public.traffic_analytics_visitors
      SET customer_user_id=NEW.customer_user_id WHERE visitor_id=NEW.visitor_id;
    END IF;
  ELSE
    NEW.customer_user_id := known_customer;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION dart_ensure_traffic_visitor() FROM PUBLIC;

INSERT INTO audit_logs(actor_type,action,entity_type,entity_id,metadata)
VALUES ('system','TRAFFIC_ANALYTICS_PERIOD_RESTARTED','analytics','traffic',
  '{"startDate":"2026-11-30","timeZone":"Africa/Cairo","historyPreserved":true,"browserIdentityPreserved":true}'::jsonb);
