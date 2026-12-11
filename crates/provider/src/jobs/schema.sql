-- Apply once to a private database belonging to one plugin installation.
CREATE TABLE public.spitzli_plugin_jobs (
    project bigint NOT NULL CHECK (project > 0),
    job_id text NOT NULL CHECK (octet_length(job_id) BETWEEN 1 AND 128),
    kind text NOT NULL CHECK (octet_length(kind) BETWEEN 1 AND 128),
    request_id text NOT NULL CHECK (octet_length(request_id) BETWEEN 1 AND 128),
    payload bytea CHECK (octet_length(payload) <= 262144),
    digest bytea NOT NULL CHECK (octet_length(digest) = 32),
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'completed', 'failed')),
    leased boolean NOT NULL DEFAULT false,
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 8),
    due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (project, job_id),
    CHECK ((state = 'pending') = (payload IS NOT NULL))
);
REVOKE ALL ON public.spitzli_plugin_jobs FROM PUBLIC;
CREATE INDEX spitzli_plugin_jobs_due ON public.spitzli_plugin_jobs (due_at, project, job_id)
    WHERE state = 'pending';
