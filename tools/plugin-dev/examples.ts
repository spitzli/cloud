import type {DescMethod} from "@bufbuild/protobuf";

export function example(m:DescMethod,project:string) {
  const name=m.localName;
  const installationId="9007199254740993";
  const scope={installationId};
  if(m.input.typeName==="spitzli.billing.v1.Request"){
    const subscription="33",account="10001",tariff={offer:"standard",revision:1};
    const write=(data:object)=>({operation_id:"sandbox_"+name+"_000001",expected_revision:1,data});
    switch(name){
      case "registerAccount":return write({id:"10002",scope:"project",scope_id:"43",currency:"eur",country:"DE",buyer_kind:"business"});
      case "publishOffer":return write({id:"vm",revision:1,name:"VM",limits:{apps:4},trial_days:0,plan:{version:1,currency:"eur",interval:"month",charges:[{type:"seats",unit_amount:500}]}});
      case "subscribe":return write({id:"35",account,tariff,seats:2});
      case "changePlan":return write({subscription,tariff,seats:3});
      case "cancel":case "closePeriod":return write({subscription});
      case "addCredit":return write({account,amount:220,reference:"credit001"});
      case "recordUsage":return write({subscription,metric:"storage",units:10,observed_at:Math.floor(Date.now()/1000)});
      case "settleInvoice":return write({invoice:"33-1",amount:1200,currency:"eur",reference:"paid001"});
      case "checkout":case "portal":case "reconcile":return write({subscription:"34"});
      case "configure":return {operation_id:"sandbox_operation_1",expected_revision:1,data:{enabled:true,invoice_terms_days:21,grace_days:3,providers:["stripe"]}};
      case "quote":return {tariff:{offer:"standard",revision:1},usage:{metrics:{storage:[3,7]}}};
      case "entitlement":return {subscription:"33"};
      default:return {};
    }
  }
  if(m.input.typeName==="example.projectstatus.v1.GetStatusRequest"||m.parent.name==="ProjectStatus")return {project:{value:project}};
  if(m.parent.name==="VirtualMachines"){
    switch(name){
      case "inspect":case "listProfiles":return {};
      case "deleteSnapshot":case "restoreSnapshot":return {...scope,snapshotId:"2"};
      case "ensureVolume":return {...scope,name:"data",sizeGb:20};
      case "deleteVolume":return {...scope,name:"data"};
      case "power":return {...scope,action:"POWER_ACTION_REBOOT"};
      case "resize":return {...scope,profile:"medium",upgradeDisk:true};
      case "ensure":return {...scope,profile:"small"};
      case "readMetrics":return {...scope,kind:"cpu",windowSeconds:3600};
      default:return scope;
    }
  }
  if(m.parent.name==="Container"&&["observe","ensure","delete"].includes(name))
    return {project,resource:"web",...(name==="observe"?{}:{generation:1,replicas:1,image:"local/demo:v1"})};
  if(m.parent.name==="Cache")return {key:"demo",...(name==="put"?{value:"SGVsbG8="}:{})};
  if(m.parent.name==="Databases"&&name==="ensure")return {change:{operationId:"demo"},databaseId:"demo",engine:"postgres",engineVersion:"17",region:"eu-central",storageBytes:"1073741824"};
  const payment={billingAccount:"10001",attemptKey:"checkout-00000001",sessionId:"cs_sandbox_1"};
  const known:Record<string,object>={
    cancel:{...payment,operationId:"cancel-operation-001"},
    changePlan:{...payment,operationId:"change-operation-001",offer:"hosted",revision:1,expectedCurrency:"eur",expectedUnitAmount:"1200"},
    reconcile:payment,
    updateSettings:{revision:1,checkoutEnabled:true,portalEnabled:true},
    replaceConfiguration:{account:"acct_sandbox",credentials:"sandbox",revision:1,customers:{"10001":"cus_sandbox"},portalReturnUrl:"https://example.invalid/account",catalog:{successUrl:"https://example.invalid/success",cancelUrl:"https://example.invalid/cancel",invoiceCountries:["DE"],buyerKinds:["consumer","business"]}},
    ensureOrganization:{name:"Example Team",provisioningKey:"demo-001"},
    readSetting:{scope:installationId,group:"login"},
    changeSetting:{key:{scope:installationId,group:"login"},expectedRevision:"f270c7d7067499f2b898f66882c4c6f57628f87164556077271ca9d525a605fe",patchJson:"eyJmb3JjZU1mYSI6dHJ1ZX0="},
    listGroupMembers:{organizationId:installationId,groupId:"9007199254740995"},
    queryMetrics:{resourceId:"demo",queryProfileId:"cpu",start:"2026-01-01T10:00:00Z",end:"2026-01-01T10:10:00Z",stepSeconds:60},
    lookupTrace:{resourceId:"demo",traceId:"AQEBAQEBAQEBAQEBAQEBAQ=="},
    quote:{asciiDomain:"new.example.test",years:1},
    describe:m.parent.name==="SecretBindings"?{resourceId:"demo"}:{},
    read:{target:{topicBindingId:"demo",partition:0}},
    publish:{message:{messageId:"demo-1",topic:"demo.event",payload:"e30="}},
    ensureRecord:{...scope,name:"blog",type:"CNAME",content:"www.example.test"},
    deleteRecord:{...scope,name:"blog",type:"CNAME"},
    ensureAddress:{...scope,publicIpv4:"192.0.2.7"},
    ensureBucket:{...scope,name:"media"},deleteBucket:{...scope,name:"media"},
    readRuntimeLogs:{project,resource:"web"},reconcileDomainRoute:{project,assignment:"demo",hostname:"app.example.test"},
    createProduct:{attemptKey:"create-product-0001",name:"Team",unitAmount:"1800",taxCode:"txcd_10000000",saleMode:1,checkoutUi:1},
    checkout:{billingAccount:"10001",attemptKey:"checkout-00000001",offer:"hosted",revision:1,invoiceCountry:"DE",buyerKind:1},
    portal:{billingAccount:"10001",attemptKey:"portal-000000001"},
    getAccount:{subject:"9007199254740994"},getOrganization:{externalId:installationId},
    listOrganizationMembers:{organizationId:installationId},listOrganizationGroups:{organizationId:installationId},
    getOperation:{operationId:"demo"},get:{resourceId:"demo"},getExport:{resourceId:"demo"},getDelivery:{resourceId:"demo"},
    resolve:m.parent.name==="SourceControl"?{repositoryBindingId:"demo",gitRef:"main"}:{repositoryBindingId:"demo",tag:"latest"},
  };
  if(Object.hasOwn(known,name))return known[name]!;
  return m.input.fields.some(f=>f.localName==="installationId")?scope:{};
}
