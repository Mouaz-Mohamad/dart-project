-- DART: additive visitor page and interaction events. Existing event history is preserved.
ALTER TABLE traffic_analytics_events
  DROP CONSTRAINT IF EXISTS traffic_analytics_events_event_type_check;

ALTER TABLE traffic_analytics_events
  ADD CONSTRAINT traffic_analytics_events_event_type_check
  CHECK (event_type IN (
    'visit', 'add_to_cart', 'order_completed', 'page_view',
    'product_detail_view', 'size_chart_open', 'review_card_click'
  ));

CREATE INDEX IF NOT EXISTS traffic_analytics_page_views_idx
  ON traffic_analytics_events (visitor_id, occurred_at DESC, path)
  WHERE event_type = 'page_view';

CREATE INDEX IF NOT EXISTS traffic_analytics_interactions_idx
  ON traffic_analytics_events (visitor_id, occurred_at DESC, event_type)
  WHERE event_type IN ('product_detail_view', 'size_chart_open', 'review_card_click');
