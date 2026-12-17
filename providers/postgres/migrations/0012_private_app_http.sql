ALTER TABLE apps ADD COLUMN http_port integer,
                 ADD COLUMN readiness_path text,
                 ADD CONSTRAINT apps_http_valid CHECK (
                     (http_port IS NULL AND readiness_path IS NULL)
                     OR (http_port IS NOT NULL AND readiness_path IS NOT NULL
                         AND http_port BETWEEN 1 AND 65535
                         AND readiness_path ~ '^/[A-Za-z0-9._~/-]{0,127}$'
                         AND position('//' in readiness_path) = 0)
                 );
GRANT UPDATE (http_port, readiness_path) ON apps TO spitzli_api;
