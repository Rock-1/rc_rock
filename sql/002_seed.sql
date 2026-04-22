-- Seed one demo provider for local smoke-testing.
-- httpbin.org/post is a public echo endpoint that replies 200 with JSON.

INSERT INTO providers (
    id,
    enabled,
    url_template,
    method,
    header_template,
    body_template,
    timeout_ms,
    concurrency,
    max_attempts,
    backoff_policy
) VALUES (
    'demo_echo',
    TRUE,
    'https://httpbin.org/post',
    'POST',
    '{"Content-Type":"application/json","X-Source":"rc_rock"}'::jsonb,
    NULL,                -- pass payload through as-is
    5000,
    5,
    4,
    '{"initial_ms":2000,"factor":3,"max_ms":60000}'::jsonb
) ON CONFLICT (id) DO NOTHING;

-- An intentionally-broken provider to exercise the failure matrix.
INSERT INTO providers (
    id,
    enabled,
    url_template,
    method,
    header_template,
    timeout_ms,
    concurrency,
    max_attempts,
    backoff_policy
) VALUES (
    'demo_broken',
    TRUE,
    'https://httpbin.org/status/500',
    'POST',
    '{"Content-Type":"application/json"}'::jsonb,
    3000,
    2,
    3,
    '{"initial_ms":1000,"factor":3,"max_ms":30000}'::jsonb
) ON CONFLICT (id) DO NOTHING;
