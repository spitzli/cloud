-- Run as the migration owner on a disposable migrated database.
BEGIN;
INSERT INTO principals VALUES (1,'user'),(2,'user');
INSERT INTO identities VALUES ('https://test.example','owner',1),('https://test.example','admin',2);
INSERT INTO organizations(id,slug,name) VALUES (10,'test-org','Test'),(11,'other-org','Other');
INSERT INTO organization_memberships(organization,principal,role,email)
  VALUES (10,1,'owner',NULL),(10,2,'admin','admin@example.org'),(11,2,'owner',NULL);
SET LOCAL ROLE spitzli_api;
SET LOCAL cloud.issuer='https://test.example';
SET LOCAL cloud.subject='admin';
SET LOCAL cloud.principal='2';
SELECT create_owned_workspace(10,20,'Workspace',repeat('a',32)),
       create_owned_workspace(11,21,'Other',repeat('e',32));
RESET ROLE;
INSERT INTO workspaces VALUES (22);
INSERT INTO workspace_ownership(workspace,name,organization) VALUES (22,'Other workspace',10);
INSERT INTO projects(id,workspace,quota) VALUES (30,20,2),(31,21,2),(32,22,2);
INSERT INTO project_roles(project,principal,role) VALUES (30,2,'viewer'),(31,2,'viewer'),(32,2,'deployer');
INSERT INTO workspace_invitations(id,workspace,token_hash,email,role,created_by,created_at,expires_at)
 VALUES(40,22,sha256('inv'::bytea),'admin@example.org','viewer',1,now(),now()+interval '1 day');
SET LOCAL ROLE spitzli_api;
SET LOCAL cloud.subject='owner';
SET LOCAL cloud.principal='1';
DO $$ BEGIN
    ASSERT change_organization_member(10,1,NULL,repeat('b',32))=0;
    ASSERT change_organization_member(10,2,'member',repeat('c',32))=1;
    ASSERT change_organization_member(10,2,NULL,repeat('d',32))=1;
    ASSERT change_organization_member(10,2,NULL,repeat('f',32))=-1;
END $$;
RESET ROLE;
DO $$ BEGIN
    ASSERT NOT workspace_owner_authority(20,2);
    ASSERT workspace_owner_authority(20,1) AND workspace_owner_authority(21,2);
    ASSERT (SELECT array_agg(project) FROM project_roles WHERE principal=2)=ARRAY[31::bigint];
    ASSERT (SELECT revoked_at IS NOT NULL FROM workspace_invitations WHERE id=40);
    ASSERT (SELECT count(*) FROM workspace_membership_audit WHERE request_id=repeat('d',32))=1;
    INSERT INTO organization_memberships(organization,principal,role) VALUES(10,2,'member');
    ASSERT NOT workspace_owner_authority(20,2);
END $$;
ROLLBACK;
