"""Audit cloud-plugin default branches via gh. Never load or execute repository code."""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
ORG = "cloud-plugin"
INFRA = {".github", "sdk", "ui", "template"}
FAMILY = {"hosting","lumaserv-compute","mail","mail-relay","neon","postgres","object-storage","github-repository"}
ALIASES = {"hetzner": ["hetzner-dns"], "cloudflare":["r2"]}

def gh(*args):
    return subprocess.check_output(["gh",*args], text=True)

def write(path, data):
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(json.dumps(data,indent=2,ensure_ascii=False)+"\n")

def inspect(repo,cache,download):
    name = repo["name"]
    if not re.fullmatch(r"[a-z][a-z0-9-]*|\.github",name): raise ValueError("Invalid repository name")
    branch = repo["defaultBranchRef"]["name"]
    base = f"repos/{ORG}/{name}"
    tree_file = cache/(name+".json")
    tags = cache/(name+"._tags")
    if download:
        write(tree_file,json.loads(gh("api",base+"/git/trees/"+branch+"?recursive=1")))
        tags.write_text(gh("api",base+"/tags?per_page=100","--jq",".[].name"))
    tree=json.loads(tree_file.read_text())
    if tree.get("truncated"): raise ValueError(name+": truncated tree")
    paths=[item["path"] for item in tree["tree"] if item["type"]=="blob"]
    folder=cache/name
    folder.mkdir(exist_ok=True)
    def local(path):return folder/path.replace("/","_")
    workflow=[p for p in paths if p.startswith(".github/workflows/") and p.endswith((".yml",".yaml"))]
    files=[p for p in paths if p in (".github/versions.py",".github/release.mjs","scripts/plugin-release/release.mjs","scripts/finalize.mjs","plugin.json","Cargo.lock","manifest.json","standalone.json","manifest.yml","package.json","Cargo.toml") or re.fullmatch(r"extensions/[^/]+/package.json",p) or p.endswith(("plugin.yml","/Cargo.toml","/manifest.ts")) or ("/" not in p and p.endswith(".yml")) or p in workflow]
    if len({p.replace("/","_") for p in files})!=len(files): raise ValueError("Cache filename collision")
    if download:
        for path in files:
            local(path).write_text(gh("api",base+"/contents/"+path+"?ref="+tree["sha"],"-H","Accept: application/vnd.github.raw+json"))
    legacy=any(re.search(r"^  release:",local(p).read_text(),re.M) for p in workflow)
    manual=any("github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.publish" in local(p).read_text() for p in workflow)
    status="dispatch" if manual else "tag-gated" if legacy else ("ci" if workflow else "none")
    role="archived" if repo["isArchived"] else "tooling" if name in INFRA else "plugin"
    kind="action" if name in FAMILY or "manifest.json" in paths else "ui" if "page.ts" in paths else "service"
    if name in ("dedicated-vm","app-domains","buildkit"): kind="adapter"
    if repo["isPrivate"] and role=="plugin":
        kind="project-read" if any(p.endswith(".proto") for p in paths) else "content" if any(re.fullmatch(r"extensions/[^/]+/package.json",p) for p in paths) else "unknown"
    tag=next((x for x in tags.read_text().splitlines() if re.fullmatch(r"v\d+\.\d+\.\d+(?:-[\w.-]+)?",x)),None)
    return dict(name=name,commit=tree["sha"],branch=branch,role=role,kind=kind,tag=tag,workflow=status,aliases=ALIASES.get(name,[]))

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--cache",type=Path,default=ROOT/".sandbox/org-cache")
    parser.add_argument("--offline",type=Path,help="Use a previously fetched repo listing and cache")
    parser.add_argument("--update-public",action="store_true",help="Replace reviewed public SDK inventory")
    args=parser.parse_args()
    os.umask(0o077)
    cache=args.cache.resolve()
    cache.mkdir(parents=True,exist_ok=True)
    if args.offline: repos=json.loads(args.offline.read_text())
    else:
        repos=json.loads(gh("repo","list",ORG,"--limit","1000","--json","name,isArchived,isPrivate,defaultBranchRef"))
        if not repos or len(repos)>=1000: raise ValueError("Check organization pagination")
    write(cache/"repositories.list",repos)
    repos.sort(key=lambda r:r["name"])
    with concurrent.futures.ThreadPoolExecutor(5) as pool:
        result=list(pool.map(lambda repo:inspect(repo,cache,not args.offline),repos))
    if not all(repo.get("isPrivate") in [True,False] for repo in repos):raise ValueError("Unknown repository visibility")
    public=[entry for entry,repo in zip(result,repos) if not repo["isPrivate"]]
    private=[entry for entry,repo in zip(result,repos) if repo["isPrivate"]]
    path=ROOT/"sdk/organization.json"
    if args.update_public:write(path,public)
    write(ROOT/".sandbox/private-repos.json",private)
    print(f"{len(result)} repositories, {sum(x['role']=='plugin' for x in result)} active plugin repositories, {len(private)} private, {sum(x['workflow'] in ('tag-gated','dispatch') for x in result)} with release jobs")
    if not path.exists() or json.loads(path.read_text())!=public:
        print("Review default-branch drift and run with --update-public to accept.")
        raise SystemExit(1)

if __name__=="__main__":main()
