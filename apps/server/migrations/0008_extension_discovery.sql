CREATE INDEX project_action_grants_discovery ON project_action_grants (principal, action, project);

ALTER POLICY api_action_grant ON project_action_grants USING (
    principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
    AND (
        project = NULLIF(current_setting('cloud.project', true), '')::bigint
        OR (
            NULLIF(current_setting('cloud.project', true), '') IS NULL
            AND action = current_setting('cloud.extension_discovery_action', true)
        )
    )
);
