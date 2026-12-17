ALTER TABLE installation_config_audit
    ADD COLUMN staff_issuer text,
    ADD COLUMN staff_subject text,
    ADD CHECK ((staff_issuer IS NULL) = (staff_subject IS NULL));

ALTER TABLE extension_configuration_audit
    ADD COLUMN staff_issuer text,
    ADD COLUMN staff_subject text,
    ADD CHECK ((staff_issuer IS NULL) = (staff_subject IS NULL));

CREATE FUNCTION record_configuration_staff() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    NEW.staff_issuer := NULLIF(current_setting('cloud.config_staff_issuer', true), '');
    NEW.staff_subject := NULLIF(current_setting('cloud.config_staff_subject', true), '');
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION record_configuration_staff() FROM PUBLIC;

CREATE TRIGGER installation_config_staff
    BEFORE INSERT ON installation_config_audit
    FOR EACH ROW EXECUTE FUNCTION record_configuration_staff();
CREATE TRIGGER extension_config_staff
    BEFORE INSERT ON extension_configuration_audit
    FOR EACH ROW EXECUTE FUNCTION record_configuration_staff();
