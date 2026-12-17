-- Apply as schema owner after creating spitzli_event_dispatcher NOLOGIN.
GRANT USAGE ON SCHEMA public TO spitzli_event_dispatcher;
GRANT SELECT ON cloud_schema, plugin_event_subscriptions, plugin_event_deliveries TO spitzli_event_dispatcher;
GRANT UPDATE (available_at, attempt, state, completed_at) ON plugin_event_deliveries TO spitzli_event_dispatcher;
