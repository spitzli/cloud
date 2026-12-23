<script lang="ts">
  import { onMount } from 'svelte';
  import { call, button, phase, metrics, type App, type Area, type Build, type Directory,
    type Domain, type Fields, type Mail, type Reply, type Row, type Setup, type Updates } from './model';

  const pages = {
    apps: 'Apps & Builds', domains: 'Domains', identity: 'Workload-IAM',
    storage: 'Dateibereiche', mail: 'E-Mail-Versand', updates: 'Updates', operations: 'Betrieb',
  };
  type Page = keyof typeof pages;
  let setup = $state.raw<Setup>();
  let workspace = $state('');
  let active = $state<Page>('apps');
  let notice = $state('');
  let error = $state(false);
  let reply = $state.raw<Reply>();
  let apps = $state.raw<App[]>([]);
  let domainApp = $state('');
  let buildApp = $state('');
  let builds = $state<Record<string,Build>>({});
  const lastBuild = $derived(builds[workspace]);
  let domains = $state.raw<Domain[]>([]);
  let directory = $state.raw<Directory>({});
  const accounts = $derived(directory.serviceAccounts?.filter(x=>x.active) ?? []);
  const providers = $derived(directory.providers?.filter(x=>x.active) ?? []);
  const bindings = $derived(directory.bindings?.filter(x=>x.active) ?? []);
  let areas = $state.raw<Area[]>([]);
  let mail = $state.raw<Mail>();
  let mailState = $state('');
  let updates = $state.raw<Updates>();
  let queues = $state.raw<Row[]>([]);
  let scope = 0;
  let refreshId = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function message(value: string, failed = false) {
    notice = value;
    error = failed;
  }
  function report(cause: unknown) {
    message(cause instanceof Error ? cause.message : 'Die lokale Testkonsole ist nicht erreichbar.', true);
  }
  function domainRows(): Row[] {
    return domains.map(domain=>{
      const fields={app:domainApp,domain:domain.id};
      const actions=[button('Entfernen','domains.remove',fields)];
      let code;
      if(domain.challenge && domain.status==='awaiting_dns'){
        actions.unshift(button('TXT lokal setzen','domains.publish',fields),button('DNS prüfen','domains.verify',fields));
        code=`${domain.challenge.name} TXT ${domain.challenge.value}`;
      }
      return {title:domain.hostname,detail:phase(domain.status),code,actions};
    });
  }
  function identityRows(): Row[] {
    const disable=(kind:string,id:string)=>button('Deaktivieren','identity.disable',{kind,id});
    return [
      ...accounts.map(a=>({title:a.name,detail:'Dienstkonto',actions:[disable('service-accounts',a.id)]})),
      ...providers.map(p=>({title:p.name,detail:p.audience,actions:[disable('providers',p.id)]})),
      ...bindings.map(b=>{
        const actions=[disable('bindings',b.id)];
        if(b.grantActive===true)actions.unshift(button('Projektzugriff widerrufen','identity.project-revoke',{id:b.id}));
        if(b.grantActive===undefined)actions.unshift(button('Projekt-Leserechte zuweisen','identity.project-grant',{id:b.id}));
        const detail=b.grantActive===true?'Aktiver Projektzugriff (apps.read)':
          b.grantActive===false?'Projektzugriff widerrufen':'Aktives Impersonation-Binding';
        return {title:b.subject,detail,actions};
      }),
    ];
  }
  async function refresh(){
    clearTimeout(timer);
    const revision=++refreshId;
    const key=workspace;
    if(!key)return;
    const current=()=>revision===refreshId;
    try {
      if(active==='apps'||active==='domains'){
        const {body}=await call<{items?:App[];apps?:App[]}>(key,'apps.list');
        if(!current())return;
        apps=body?.items??body?.apps??[];
        const selected=(value:string)=>apps.some(a=>a.id.value===value)?value:apps[0]?.id.value??'';
        domainApp=selected(domainApp);
        buildApp=selected(buildApp);
        if(active==='domains'){
          const response=domainApp?await call<{items:Domain[]}>(key,'domains.list',{app:domainApp}):undefined;
          if(current())domains=response?.body?.items??[];
        }
      } else if(active==='identity'){
        const response=await call<Directory>(key,'identity.list');
        if(current())directory=response.body??{};
      } else if(active==='storage'){
        const response=await call<{items:Area[]}>(key,'storage.list');
        if(current())areas=response.body?.items??[];
      } else if(active==='updates'){
        const response=await call<Updates>(key,'updates.read');
        if(!current()||response.status>=400)return;
        updates=response.body;
        if(updates.phase==='rolling')timer=setTimeout(()=>void refresh(),600);
      } else if(active==='mail'){
        const response=await call<Mail>(key,'mail.config');
        if(current()&&response.status<400)mail=response.body;
      } else if(active==='operations'){
        const response=await call<string>(key,'metrics.get');
        if(current())queues=metrics(typeof response.body==='string'?response.body:'');
      }
    } catch (cause) {if(current())report(cause)}
  }
  async function sendMail(key:string,fields:Fields,revision:number) {
    mailState='Wird eingereiht …';
    const accepted=await call<{id:string}>(key,'mail.send',fields);
    if(scope!==revision)return;
    reply=accepted;
    if(accepted.status!==202){mailState='Die Testnachricht wurde abgelehnt.';return}
    mailState='In der Warteschlange';
    const labels:Record<string,string>={accepted:'Vom Testpostfach angenommen',failed:'Versand fehlgeschlagen',unknown:'Versandstatus unklar'};
    for(let i=0;i<30;i++){
      await new Promise(resolve=>setTimeout(resolve,750));
      if(scope!==revision)return;
      const result=await call<{state:string}>(key,'mail.status',{id:accepted.body.id});
      if(scope!==revision)return;
      if(result.status===200&&labels[result.body.state]){mailState=labels[result.body.state];return}
    }
  }
  async function run(action:string,fields:Fields,trigger:HTMLElement|null){
    const revision=scope;
    const key=workspace;
    if(!key||action==='updates.apply'&&!window.confirm('Den freigegebenen Demo-Rollout jetzt starten?'))return;
    if(trigger instanceof HTMLButtonElement)trigger.disabled=true;
    try{
      if(action==='mail.send')return await sendMail(key,fields,revision);
      const result=await call<{id:{value:string};state:string}>(key,action,fields);
      if(scope!==revision)return;
      reply=result;
      if(action==='test.isolation'&&[403,404].includes(result.status)){
        message('Mandantentrennung bestätigt. Der andere Workspace bleibt gesperrt.');
      }else if(result.status>=400){
        message('Der Core hat die Anfrage abgelehnt. Details stehen in der API-Antwort.',true);
      }else{
        message(action==='domains.publish'?'TXT-Eintrag im lokalen DNS hinterlegt.':'Anfrage erfolgreich.');
        if(action==='builds.start'||action==='builds.get'){
          builds[key]={app:String(fields.app),id:result.body.id.value,state:result.body.state};
        }
      }
      await refresh();
    }catch(cause){if(scope===revision)report(cause)}
    finally{if(trigger instanceof HTMLButtonElement)trigger.disabled=false}
  }
  function submit(event:SubmitEvent&{currentTarget:HTMLFormElement}){
    event.preventDefault();
    const form=event.currentTarget;
    const action=form.dataset.action!;
    const fields:Fields=Object.fromEntries(new FormData(form));
    if(action.startsWith('domains.'))fields.app=domainApp;
    if(action==='mail.save')fields.revision=Number(fields.revision);
    void run(action,fields,event.submitter);
  }
  function route(){
    const hash=location.hash.slice(1);
    active=Object.hasOwn(pages,hash)?hash as Page:'apps';
    void refresh();
  }
  function changeWorkspace(key:string){
    ++scope;
    workspace=key;
    apps=[];domainApp='';buildApp='';domains=[];directory={};areas=[];mail=undefined;mailState='';updates=undefined;queues=[];
    reply=undefined;message('');
    route();
  }
  onMount(()=>{
    window.addEventListener('hashchange',route);
    const controller=new AbortController();
    fetch('/api/demo',{signal:controller.signal}).then(response=>response.json()).then((data:Setup)=>{
      if(controller.signal.aborted)return;
      setup=data;
      changeWorkspace(data.workspaces[0]?.key??'');
    }).catch(cause=>{if(!controller.signal.aborted)report(cause)});
    return ()=>{
      ++scope;++refreshId;
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('hashchange',route);
    };
  });
</script>

<svelte:head>
  <title>Spitzli Cloud · Testkonsole</title>
</svelte:head>

{#snippet rows(items:Row[],empty:string)}
  {#each items as item}
    <div class="item">
      <div>
        <b>{item.title}</b>
        {#if item.detail}<small>{item.detail}</small>{/if}
        {#if item.code}<code>{item.code}</code>{/if}
      </div>
      {#if item.actions?.length}
        <div class="buttons">
          {#each item.actions as action}
            <button type="button" class="secondary" onclick={event=>void run(action.action,action.fields,event.currentTarget)}>{action.label}</button>
          {/each}
        </div>
      {/if}
    </div>
  {:else}
    <div class="item empty">{empty}</div>
  {/each}
{/snippet}

  <div class="shell">
    <aside class="nav-panel">
      <a class="brand" href="#apps"><span class="brand-mark" aria-hidden="true">S</span><span>Spitzli Cloud</span></a>
      <p class="environment"><span aria-hidden="true"></span> Lokale Testumgebung</p>
      <nav aria-label="Testbereiche" data-sveltekit-reload>
        {#each Object.entries(pages) as [key,title]}
          <a href={'#'+key} data-section={key} aria-current={active===key?'page':undefined}>{title}</a>
        {/each}
      </nav>
    </aside>
    <main>
      <header class="toolbar">
        <label for="workspace">Workspace</label>
        <select id="workspace" disabled={!setup} value={workspace} onchange={event=>changeWorkspace(event.currentTarget.value)}>
          {#each setup?.workspaces??[] as user}
            <option value={user.key}>{user.name}</option>
          {:else}<option value="">Lädt …</option>{/each}
        </select>
        <button id="isolation" type="button" class="secondary" disabled={!workspace}
          onclick={event=>void run('test.isolation',{},event.currentTarget)}>Mandantentrennung prüfen</button>
      </header>
      <div id="notice" role="status" aria-live="polite" class:error>{notice}</div>
      {#key workspace}
      <div class="layout">
        <div class="workbench">
          <section id="apps" data-page aria-labelledby="apps-title" hidden={active!=='apps'}>
            <header><h1 id="apps-title">Apps &amp; Builds</h1><p>Apps im ausgewählten Workspace anlegen und den Build-Ablauf mit einer lokalen Fixture prüfen.</p></header>
            <form onsubmit={submit} data-action="apps.create" class="form-row">
              <label>App-Name <input name="name" required maxlength="63" pattern="[a-z0-9][a-z0-9\-]*" placeholder="mein-test" autocomplete="off"></label>
              <button type="submit">App erstellen</button>
            </form>
            <div class="surface" id="app-list">
              {@render rows(apps.map(app=>({
                title:app.name,detail:phase(app.state)+' · Generation '+app.generation,
                actions:[button('Status abfragen','apps.get',{app:app.id.value})]
              })), 'Hier sind noch keine Apps.')}
            </div>
            <form onsubmit={submit} data-action="builds.start" class="form-row inset">
              <label>App <select name="app" data-app-select required bind:value={buildApp}>
                {#each apps as app}<option value={app.id.value}>{app.name}</option>{/each}
              </select></label>
              <button type="submit" class="secondary">Testbuild starten</button>
            </form>
            <div id="builds-list">
              {#if lastBuild}
                <div class="surface">
                  {@render rows([{title:'Letzter Testbuild',detail:phase(lastBuild.state),
                    actions:[button('Buildstatus abfragen','builds.get',{app:lastBuild.app,build:lastBuild.id})]}], '')}
                </div>
              {/if}
            </div>
          </section>
          <section id="domains" data-page aria-labelledby="domains-title" hidden={active!=='domains'}>
            <header><h1 id="domains-title">Domains</h1><p>Subdomains reservieren und den Besitz eigener Domains mit einem lokalen DNS-Eintrag prüfen.</p></header>
            <label class="standalone">App für Domains
              <select id="domain-app" data-app-select required value={domainApp}
                onchange={event=>{domainApp=event.currentTarget.value;domains=[];void refresh()}}>
                {#each apps as app}<option value={app.id.value}>{app.name}</option>{/each}
              </select>
            </label>
            <div class="pair">
              <form onsubmit={submit} data-action="domains.managed" class="surface form-block">
                <h2>Spitzli-Subdomain</h2>
                <label>Name <input name="slug" required maxlength="63" placeholder="mein-test" autocomplete="off"></label>
                <label>Suffix <select name="zone"><option value="space">spitzli.space</option><option value="site">spitzli.site</option></select></label>
                <button type="submit">Reservieren</button>
              </form>
              <form onsubmit={submit} data-action="domains.custom" class="surface form-block">
                <h2>Eigene Domain</h2>
                <label>Hostname <input name="hostname" required maxlength="253" placeholder="app.example.test" autocomplete="off"></label>
                <button type="submit" class="secondary">DNS-Prüfung vorbereiten</button>
              </form>
            </div>
            <div id="domain-list"><div class="surface">
              {@render rows(domainRows(),'Für diese App sind noch keine Domains registriert.')}
            </div></div>
          </section>
          <section id="identity" data-page aria-labelledby="identity-title" hidden={active!=='identity'}>
            <header><h1 id="identity-title">Workload-IAM</h1><p>Dienstkonten, GitHub-Trust und Bindings im Workspace verwalten. Diese Testumgebung stellt keine Federation-Tokens aus.</p></header>
            <div class="pair">
              <form onsubmit={submit} data-action="identity.account" class="surface form-block">
                <h2>Dienstkonto</h2><label>Name <input name="name" required maxlength="64" placeholder="ci-deployer"></label>
                <button type="submit">Anlegen</button>
              </form>
              <form onsubmit={submit} data-action="identity.provider" class="surface form-block">
                <h2>GitHub Actions</h2><label>Name <input name="name" required maxlength="64" placeholder="github-ci"></label>
                <button type="submit" class="secondary">Trust anlegen</button>
              </form>
            </div>
            <form onsubmit={submit} data-action="identity.binding" class="surface form-block">
              <h2>Impersonation-Binding</h2>
              <div class="pair fields">
                <label>Dienstkonto <select id="service-account" name="serviceAccount" required>
                  {#each accounts as entry}<option value={entry.id}>{entry.name}</option>{/each}
                </select></label>
                <label>Trust Provider <select id="trust-provider" name="provider" required>
                  {#each providers as entry}<option value={entry.id}>{entry.name}</option>{/each}
                </select></label>
                <label>Numerische GitHub-Owner-ID <input name="repositoryOwnerId" required inputmode="numeric" pattern="[1-9][0-9]*" value="101"></label>
                <label>Numerische GitHub-Repository-ID <input name="repositoryId" required inputmode="numeric" pattern="[1-9][0-9]*" value="202"></label>
              </div>
              <label>OIDC-Subject <input name="subject" required value="repo:spitzli-fixtures/demo:ref:refs/heads/main"></label>
              <button type="submit">Binding erstellen</button>
            </form>
            <div id="identity-list"><div class="surface">
              {@render rows(identityRows(),'Es gibt noch keine Workload-Identitäten.')}
            </div></div>
          </section>
          <section id="storage" data-page aria-labelledby="storage-title" hidden={active!=='storage'}>
            <header><h1 id="storage-title">Dateibereiche</h1><p>Registrierte SFTP- und S3-Bereiche des ausgewählten Workspaces ansehen.</p></header>
            <div class="surface" id="storage-list">
              {@render rows(areas.map(area=>({
                title:area.name,
                detail:area.backend.toUpperCase()+' · '+Intl.NumberFormat('de-CH').format(Number(area.quotaBytes))+' Bytes',
                actions:[button('Bereich lesen','storage.get',{area:area.id})]
              })), 'Für diesen Workspace sind noch keine Dateibereiche registriert.')}
            </div>
          </section>
          <section id="mail" data-page aria-labelledby="mail-title" hidden={active!=='mail'}>
            <header><h1 id="mail-title">E-Mail-Versand</h1><p>Core versendet Testnachrichten in das lokale Postfach.</p></header>
            <form onsubmit={submit} class="surface" data-action="mail.save">
              <h2>SMTP-Profil</h2>
              <p id="mail-endpoint" class="muted">
                {mail?.smtp ? mail.smtp.sender_address+' · '+mail.smtp.host+':'+mail.smtp.port+' · Mailpit' : 'SMTP ist noch nicht eingerichtet.'}
              </p>
              <input type="hidden" id="mail-revision" name="revision" value={mail?.revision} />
              <label>Absendername <input id="mail-sender-name" name="sender_name" value={mail?.smtp?.sender_name??''} required maxlength="100"></label>
              <button type="submit">Profil speichern</button>
            </form>
            <form onsubmit={submit} class="surface" data-action="mail.send">
              <h2>Testnachricht</h2>
              <label>Testadresse <input name="to" type="email" value="demo@spitzli.test" required></label>
              <div class="actions"><button type="submit">Testmail senden</button> <a id="mail-inbox" href={setup?.mailInbox} target="_blank" rel="noreferrer">Testpostfach öffnen</a></div>
              <p id="mail-state" aria-live="polite">{mailState}</p>
            </form>
          </section>
          <section id="updates" data-page aria-labelledby="updates-title" hidden={active!=='updates'}>
            <header><h1 id="updates-title">Updates</h1><p>Signierte Test-Releases und ein simulierter Fleet-Rollout für diese Installation.</p></header>
            <p id="update-state" role="status">
              {#if updates}
                {updates.phase==='rolling'?'Demo-Rollout läuft …':updates.phase==='blocked'?'Der Rollout benötigt eine Prüfung.':
                  updates.candidates.length?'Ein freigegebenes Update ist verfügbar.':'Die Demo-Installation ist aktuell.'}
              {/if}
            </p>
            <button type="button" id="update-refresh" onclick={()=>void refresh()}>Auf Updates prüfen</button>
            <div class="surface" id="update-installed">
              {@render rows((updates?.components??[]).map(c=>({title:c.title,detail:c.version})), 'Fleet bestätigt den neuen Stand nach dem Rollout.')}
            </div>
            <div class="surface" id="update-candidates">
              {@render rows((updates?.candidates??[]).map(candidate=>({
                title:'Freigegebener Demo-Release',
                detail:candidate.changes.map(c=>c.title+' '+(c.installed??'neu')+' → '+c.available).join(' · '),
                actions:[button('Update starten','updates.apply',{current:updates?.installed,target:candidate.revision,approval:candidate.approval})]
              })), 'Keine weiteren freigegebenen Updates.')}
            </div>
          </section>
          <section id="operations" data-page aria-labelledby="operations-title" hidden={active!=='operations'}>
            <header><h1 id="operations-title">Betrieb</h1><p>Queue-Metriken aus der lokalen Core-Datenbank abrufen.</p></header>
            <button type="button" id="metrics-refresh" onclick={event=>void run('metrics.get',{},event.currentTarget)}>Metriken aktualisieren</button>
            <div class="surface" id="metrics-list">{@render rows(queues,'Keine Metriken verfügbar.')}</div>
          </section>
        </div>
        <aside class="inspector" aria-labelledby="inspector-title">
          <h2 id="inspector-title">Letzter API-Aufruf</h2>
          <div class="reply">
            <output id="reply-status" data-error={!!reply&&reply.status>=400}>{reply?'HTTP '+reply.status:'Bereit'}</output>
            <span id="reply-path">{reply?reply.method+' '+reply.path:''}</span>
          </div>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable response needs keyboard focus.) -->
          <pre id="reply-body" tabindex="0">{!reply?'Hier erscheint die Antwort deiner nächsten Aktion.':reply.body===null?
            'Keine Antwortdaten':typeof reply.body==='string'?reply.body:JSON.stringify(reply.body,null,2)}</pre>
        </aside>
      </div>
      {/key}
    </main>
  </div>
