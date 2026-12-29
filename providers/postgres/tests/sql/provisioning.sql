BEGIN;
INSERT INTO principals VALUES (1,'user');
INSERT INTO organizations(id,slug,name) VALUES (10,'portal','Portal'),(11,'other','Other');
INSERT INTO workspaces VALUES(20);
INSERT INTO workspace_ownership(workspace,name,organization) VALUES(20,'Workspace',10);
INSERT INTO projects(id,workspace,quota) VALUES(30,20,1);
INSERT INTO saas_plan_versions VALUES
    (repeat('a',64),jsonb_build_object('sha256',encode(sha256('demo'::bytea),'hex')),'demo');
INSERT INTO offerings(id,slug,name,visibility,request_id) VALUES(40,'demo','Demo','catalog',md5('fixture'));
INSERT INTO offering_revisions(offering,revision,schema_version,spec,plan,request_id)
    SELECT 40,1,1,jsonb_build_object('schema',1,'deploy',jsonb_build_object('plan',pin)),pin,md5('rev')
    FROM saas_plan_versions;
INSERT INTO instances(id,organization,project,offering,revision,slug,state,address)
    VALUES(50,10,30,40,1,'demo','ready','demo.example.test');
INSERT INTO organization_onboardings(principal,operation_key,input_hash,organization,workspace,project,setup_instance)
    VALUES (1,md5('test'),sha256('input'::bytea),10,20,30,50);
DO $$ BEGIN
    BEGIN
        UPDATE instances SET organization=11 WHERE id=50;
        RAISE EXCEPTION 'accepted foreign owner';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    BEGIN
        INSERT INTO saas_installations(organization,plan,request_id) VALUES (10,repeat('a',64),md5('plan'));
        RAISE EXCEPTION 'accepted two provisioning owners';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    UPDATE organization_onboardings SET setup_instance=NULL WHERE organization=10;
    INSERT INTO saas_installations(organization,plan,request_id) VALUES (10,repeat('a',64),md5('plan'));
    BEGIN
        UPDATE organization_onboardings SET setup_instance=50 WHERE organization=10;
        RAISE EXCEPTION 'replaced a running plan job';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
END $$;
ROLLBACK;
