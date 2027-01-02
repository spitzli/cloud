-- Fire both deferred parent checks before rolling back the fixture.
BEGIN;
SELECT verify_workspace_ownership_policy(true);
INSERT INTO organizations(id,slug,name) VALUES (10,'portal','Portal');
INSERT INTO workspaces VALUES (20);
INSERT INTO workspace_ownership(workspace,name,organization) VALUES (20,'Workspace',10);
SET CONSTRAINTS new_workspace_parent, removed_workspace_parent IMMEDIATE;
DO $$ BEGIN
    BEGIN
        INSERT INTO workspaces VALUES (21);
        RAISE EXCEPTION 'accepted an unowned workspace';
    EXCEPTION WHEN check_violation THEN
        ASSERT SQLERRM = 'organization-owned workspace required';
    END;
    BEGIN
        DELETE FROM workspace_ownership WHERE workspace=20;
        RAISE EXCEPTION 'accepted removal of the only workspace parent';
    EXCEPTION WHEN check_violation THEN
        ASSERT SQLERRM = 'organization-owned workspace required';
    END;
END $$;
ROLLBACK;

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
    SELECT 40,1,1,jsonb_build_object('schema',1,'deploy',jsonb_build_object('plan',pin),
           'target',jsonb_build_object('address_domain','apps.example.test')),pin,md5('rev')
    FROM saas_plan_versions;
-- The trigger consumes exactly the Maylily candidate provided by the API.
SAVEPOINT onboarding;
UPDATE offering_revisions SET approved_at=now(),approval_request_id=md5('approval'),
    approved_by_issuer='https://staff.example.test',approved_by_subject='operator' WHERE offering=40;
UPDATE offerings SET active_revision=1,saas_mode=true WHERE id=40;
SET LOCAL cloud.candidate_id='12289';
SELECT set_config('cloud.saas_plan',repeat('a',64),true),set_config('cloud.saas_request',md5('setup'),true);
INSERT INTO organization_onboardings(principal,operation_key,input_hash,organization,workspace,project)
    VALUES (1,md5('test'),sha256('input'::bytea),10,20,30);
DO $$ BEGIN
    ASSERT (SELECT setup_instance=12289 FROM organization_onboardings WHERE organization=10);
    ASSERT EXISTS (SELECT FROM instance_jobs WHERE instance=12289 AND kind='apply');
    ASSERT current_setting('cloud.candidate_id')='';
END $$;
ROLLBACK TO onboarding;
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
