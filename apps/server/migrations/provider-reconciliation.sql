ALTER TABLE operations ADD COLUMN provider_started boolean NOT NULL DEFAULT false;
CREATE INDEX operations_reconcile_due ON operations (due, project, id) WHERE state = 5;
