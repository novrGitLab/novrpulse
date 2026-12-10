'use client';
import {useEffect,useState,type FormEvent} from 'react';
import {api} from '@/lib/api';
async function send(method:string,id?:string,body?:Record<string,unknown>){return api('/collector/sources'+(id?'/'+encodeURIComponent(id):''),{method,body})}

type Source={sourceCode:string;name:string;endpointUrl:string|null;adapterKey:string;enabled:boolean;config:Record<string,unknown>;metadata:Record<string,unknown>;request:Record<string,unknown>;credentialId:string|null}
type ProbeDraft={sourceCode:string;name:string;endpointUrl:string;adapterKey:string;config:Record<string,unknown>;metadata:Record<string,unknown>;enabled:boolean}
type TraceStep={step:string;url:string;status?:number|null;outcome:string;detail?:string}
type ProbeResult={verdict:string;adapterKey:string;technique:string;endpointUrl:string;sampleCount:number;newestItemAt:string|null;robots:{status:string;url?:string}|null;licence:string;draft:ProbeDraft;draftValid:boolean;draftError:string|null;missing:string|null;candidates:string[];fieldMap:Record<string,string>|null;trace:TraceStep[]}
const empty={sourceCode:'',name:'',endpointUrl:'',adapterKey:'rss-v1',enabled:false,config:{},metadata:{},request:{method:'GET'},credentialId:null} satisfies Source
const adapters=['rss-v1','wordpress-v1','json-api-v1','html-v1','event-jsonld-v1','unsupported']

function relativeTime(iso:string|null){if(!iso)return '—';const ms=Date.now()-new Date(iso).getTime();if(Number.isNaN(ms))return iso;const mins=Math.floor(ms/60000);if(mins<1)return 'just now';if(mins<60)return mins+' minute'+(mins===1?'':'s')+' ago';const hours=Math.floor(mins/60);if(hours<24)return hours+' hour'+(hours===1?'':'s')+' ago';const days=Math.floor(hours/24);return days+' day'+(days===1?'':'s')+' ago'}
function verdictHelp(verdict:string){
 if(verdict.startsWith('USABLE'))return 'This feed works — the collector found items it can collect.'
 if(verdict==='EMPTY')return 'The feed exists but has no items right now. It can still be saved; if the first collection also finds nothing it will be flagged as needing attention.'
 if(verdict==='NEEDS-MANUAL')return 'The probe found content but cannot map it automatically — add the missing pieces manually.'
 if(verdict==='BLOCKED-ROBOTS')return 'The site\u2019s robots.txt does not allow this collector to fetch it, so it cannot be collected.'
 if(verdict==='UNSUPPORTED')return 'This kind of source cannot be collected yet (for example a PDF — there is no PDF parser).'
 if(verdict==='NOT-A-FEED')return 'Nothing at this URL looks like a feed or a list of items.'
 if(verdict==='BLOCKED')return 'The site blocked the probe (for example a bot check). Try again later, or add it manually.'
 return 'The probe could not read this URL. See what was tried below, or add the source manually.'
}
function sleep(ms:number){return new Promise((resolve)=>setTimeout(resolve,ms))}

export default function SourcesPage(){
 const [sources,setSources]=useState<Source[]>([]),[draft,setDraft]=useState<Source>({...empty}),[editing,setEditing]=useState<string|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true)
 const [advanced,setAdvanced]=useState({config:'{}',metadata:'{}',request:'{"method":"GET"}'})
 const [showManual,setShowManual]=useState(false)
 const [detectUrl,setDetectUrl]=useState(''),[detectName,setDetectName]=useState(''),[detectNote,setDetectNote]=useState('')
 const [probe,setProbe]=useState<ProbeResult|null>(null),[probing,setProbing]=useState(false),[probeError,setProbeError]=useState('')
 const [jsonItemPath,setJsonItemPath]=useState(''),[jsonFields,setJsonFields]=useState<Record<string,string>>({})
 const [runStatus,setRunStatus]=useState('')
 const [localFlags,setLocalFlags]=useState<Record<string,'provisional'|'needs-attention'>>({})
 async function load(){setLoading(true);try{const out=await send('GET');setSources(out.sources)}catch(e){setError(e instanceof Error?e.message:'Could not load sources')}finally{setLoading(false)}}
 useEffect(()=>{let active=true;void send('GET').then(out=>{if(active)setSources((out as {sources:Source[]}).sources)}).catch(e=>{if(active)setError(e instanceof Error?e.message:'Could not load sources')}).finally(()=>{if(active)setLoading(false)});return ()=>{active=false}},[])
 function edit(source:Source){setDraft({...source});setEditing(source.sourceCode);setShowManual(true);setAdvanced({config:JSON.stringify(source.config??{},null,2),metadata:JSON.stringify(source.metadata??{},null,2),request:JSON.stringify(source.request??{method:'GET'},null,2)});setError('')}
 function resetManual(){setDraft({...empty});setEditing(null);setShowManual(false);setAdvanced({config:'{}',metadata:'{}',request:'{"method":"GET"}'})}
 function openManual(prefill?:ProbeResult|null){
  const fromProbe=prefill?.draft
  if(fromProbe){setDraft({sourceCode:fromProbe.sourceCode,name:fromProbe.name,endpointUrl:fromProbe.endpointUrl,adapterKey:fromProbe.adapterKey,enabled:true,config:fromProbe.config??{},metadata:fromProbe.metadata??{},request:{method:'GET'},credentialId:null});
   setAdvanced({config:JSON.stringify(fromProbe.config??{},null,2),metadata:JSON.stringify(fromProbe.metadata??{},null,2),request:'{"method":"GET"}'})}
  else resetManual()
  setEditing(null);setShowManual(true);setError('')
 }
 async function detect(event:FormEvent){event.preventDefault();setProbing(true);setProbeError('');setProbe(null);setRunStatus('');try{
  const body:Record<string,unknown>={url:detectUrl.trim()};if(detectName.trim())body.name=detectName.trim()
  const out=await api('/collector/sources/probe',{method:'POST',body}) as ProbeResult
  setProbe(out)
  if(out.verdict==='USABLE (JSON)'){const config=out.draft.config??{};setJsonItemPath(typeof config.itemPath==='string'?config.itemPath:'');setJsonFields((config.fields as Record<string,string>)??out.fieldMap??{})}
 }catch(e){setProbeError(e instanceof Error?e.message:'The probe could not run. Check the collector is running and try again.')}finally{setProbing(false)}}
 async function pollFirstRun(runId:string,sourceCode:string,metadata:Record<string,unknown>){
  setRunStatus('First collection is running…')
  let final:{status:string;itemCount?:number}|null=null
  for(let i=0;i<45;i+=1){await sleep(2000);try{
   const out=await api('/collector/runs/'+encodeURIComponent(runId)) as {status:string;itemCount:number}
   if(out.status!=='running'){final=out;break}
  }catch{break}}
  if(!final){setRunStatus('The first collection is still running — the source is marked provisional. Refresh the list to check it.');return}
  if((final.itemCount??0)>0){
   const rest={...metadata} as Record<string,unknown>;delete rest.provisional;delete rest.needsAttention
   try{await send('PATCH',sourceCode,{metadata:rest})}catch{/* flag clears locally even if the metadata write fails */}
   setLocalFlags((flags)=>{const next={...flags};delete next[sourceCode];return next})
   setRunStatus('First collection finished — '+final.itemCount+' item'+(final.itemCount===1?'':'s')+' collected. The source is live.')
  }else{
   const rest={...metadata} as Record<string,unknown>;delete rest.provisional
   try{await send('PATCH',sourceCode,{metadata:{...rest,needsAttention:true}})}catch{/* flag is still shown locally */}
   setLocalFlags((flags)=>({...flags,[sourceCode]:'needs-attention'}))
   setRunStatus('First collection finished but found no items — the source is flagged as needing attention below.')
  }
  await load()
 }
 async function confirmSave(){
  if(!probe||!probe.draftValid)return;setBusy(true);setError('')
  const d=probe.draft
  const config=probe.verdict==='USABLE (JSON)'?{itemPath:jsonItemPath,fields:jsonFields}:d.config
  const metadata:Record<string,unknown>={...(d.metadata??{}),provisional:true}
  if(detectNote.trim())metadata.note=detectNote.trim()
  try{
   const body:Record<string,unknown>={sourceCode:d.sourceCode,name:d.name,endpointUrl:d.endpointUrl,adapterKey:d.adapterKey,enabled:true,config,metadata,credentialId:null,request:{method:'GET'}}
   await send('POST',undefined,body)
   setLocalFlags((flags)=>({...flags,[d.sourceCode]:'provisional'}))
   setProbe(null);setDetectUrl('');setDetectName('');setDetectNote('')
   await load()
   const run=await api('/collector/collections',{method:'POST',body:{sourceIds:[d.sourceCode]}}) as {runId:string}
   await pollFirstRun(run.runId,d.sourceCode,metadata)
  }catch(e){setError(e instanceof Error?e.message:'Could not save source')}finally{setBusy(false)}
 }
 async function save(event:FormEvent){event.preventDefault();setBusy(true);setError('');try{
  const body:Record<string,unknown>={name:draft.name,endpointUrl:draft.endpointUrl||null,adapterKey:draft.adapterKey,enabled:draft.enabled,credentialId:draft.credentialId||null,config:JSON.parse(advanced.config),metadata:JSON.parse(advanced.metadata),request:JSON.parse(advanced.request)}
  if(!editing)body.sourceCode=draft.sourceCode
  await send(editing?'PATCH':'POST',editing??undefined,body);resetManual();await load()
 }catch(e){setError(e instanceof Error?e.message:'Could not save source')}finally{setBusy(false)}}
 async function remove(source:Source){if(!window.confirm('Delete '+source.name+'? Future collection runs will no longer use this source.'))return;setBusy(true);setError('');try{await send('DELETE',source.sourceCode);if(editing===source.sourceCode)resetManual();await load()}catch(e){setError(e instanceof Error?e.message:'Could not delete source')}finally{setBusy(false)}}
 function flagFor(source:Source){return localFlags[source.sourceCode]??(source.metadata?.needsAttention?'needs-attention':source.metadata?.provisional?'provisional':null)}
 return <main className="mx-auto max-w-6xl space-y-6 p-6"><h1 className="text-2xl font-semibold">Collection sources</h1><p>Manage the sources used by this application. Disable a source to pause collection, or delete it to remove it.</p>
 {error&&<p role="alert" className="rounded border p-3 text-red-700">{error}</p>}
 {runStatus&&<p role="status" className="rounded border p-3">{runStatus}</p>}
 <button disabled={busy||loading} onClick={()=>void load()} className="rounded border px-4 py-2">Refresh sources</button>
 {loading?<p role="status">Loading sources…</p>:<div className="overflow-x-auto"><table className="w-full text-left"><thead><tr><th>Name</th><th>Code</th><th>Adapter</th><th>Status</th><th>Actions</th></tr></thead><tbody>{sources.map(s=>{const flag=flagFor(s);return <tr key={s.sourceCode} className="border-b"><td className="py-3">{s.name}{flag==='provisional'&&<span className="ml-2 rounded border px-2 py-0.5 text-xs">Provisional — first collection pending</span>}{flag==='needs-attention'&&<span className="ml-2 rounded border px-2 py-0.5 text-xs text-red-700">Needs attention — first collection found no items</span>}</td><td>{s.sourceCode}</td><td>{s.adapterKey}</td><td>{s.enabled?'Enabled':'Disabled'}</td><td><button disabled={busy} className="mr-3 underline" onClick={()=>edit(s)}>Edit</button><button disabled={busy} className="underline" onClick={()=>void remove(s)}>Delete</button></td></tr>})}</tbody></table>{!sources.length&&<p>No sources configured.</p>}</div>}
 {!editing&&<section className="space-y-4 rounded border p-5"><h2 className="text-xl font-semibold">Add source</h2><p>Paste the source\u2019s URL and the collector will work out how to collect it. Nothing is saved until you confirm.</p>
 <form onSubmit={detect} className="space-y-4"><label className="block">Source URL<input className="mt-1 block w-full rounded border bg-transparent p-2" required type="text" placeholder="techcabal.com or https://techcabal.com/feed" value={detectUrl} onChange={e=>setDetectUrl(e.target.value)}/></label>
 <label className="block">Name (optional)<input className="mt-1 block w-full rounded border bg-transparent p-2" type="text" placeholder="Left blank, the feed title or site name is used" value={detectName} onChange={e=>setDetectName(e.target.value)}/></label>
 <label className="block">What is this for? (optional)<input className="mt-1 block w-full rounded border bg-transparent p-2" type="text" placeholder="e.g. Nigerian tech news for the daily brief" value={detectNote} onChange={e=>setDetectNote(e.target.value)}/></label>
 <button disabled={probing||busy} className="rounded border px-4 py-2" type="submit">{probing?'Detecting…':'Detect'}</button></form>
 {probeError&&<p role="alert" className="rounded border p-3 text-red-700">{probeError} If the site is up, the probe may have been blocked — check the collector is running and try again.</p>}
 {probe&&<div className="space-y-3 rounded border p-4"><h3 className="text-lg font-semibold">{probe.verdict}</h3><p>{verdictHelp(probe.verdict)}</p>
 <dl className="grid gap-1 sm:grid-cols-2"><dt className="font-semibold">Method</dt><dd>{probe.technique} · {probe.adapterKey}</dd><dt className="font-semibold">Items found</dt><dd>{probe.sampleCount}</dd><dt className="font-semibold">Newest item</dt><dd>{relativeTime(probe.newestItemAt)}</dd><dt className="font-semibold">Feed URL used</dt><dd className="break-all">{probe.endpointUrl}</dd><dt className="font-semibold">robots.txt</dt><dd>{probe.robots?.status??'unknown'}{probe.robots?.url?` (${probe.robots.url})`:''}</dd><dt className="font-semibold">Licence</dt><dd>{probe.licence}</dd></dl>
 {probe.missing&&<p>Still needed: {probe.missing}</p>}
 {probe.draftError&&<p role="alert" className="text-red-700">{probe.draftError}</p>}
 {probe.verdict==='USABLE (JSON)'&&<div className="space-y-3"><p>Check the field map below before confirming — the probe guessed it from the feed, and it is not saved until you confirm.</p>
 <label className="block">Items path<input className="mt-1 block w-full rounded border bg-transparent p-2 font-mono" value={jsonItemPath} onChange={e=>setJsonItemPath(e.target.value)}/></label>
 {Object.entries(jsonFields).map(([key,value])=><label className="block" key={key}>{key} field<input className="mt-1 block w-full rounded border bg-transparent p-2 font-mono" value={value} onChange={e=>setJsonFields({...jsonFields,[key]:e.target.value})}/></label>)}
 </div>}
 {probe.verdict==='EMPTY'&&<p>This feed will be saved as provisional and flagged as needing attention if its first collection also finds nothing.</p>}
 {probe.draftValid&&<div><p className="mb-2">Saving as <strong>{probe.draft.name}</strong> (<code>{probe.draft.sourceCode}</code>) from <span className="break-all">{probe.draft.endpointUrl}</span>.</p><button disabled={busy||probing} className="rounded border px-4 py-2" onClick={()=>void confirmSave()}>{busy?'Saving…':'Confirm & save'}</button></div>}
 {!probe.draftValid&&<p>No save is offered for this result — the draft would not pass validation. You can still add the source manually with what the probe learned.</p>}
 {probe.candidates?.length>0&&<p>Other URLs tried: {probe.candidates.join(', ')}</p>}
 {probe.trace?.length>0&&<details><summary>What the probe tried</summary><ul className="mt-2 space-y-1">{probe.trace.map((step,i)=><li key={i} className="font-mono text-sm">{step.step} — {step.url} — {step.status??'—'} — {step.outcome}{step.detail?` — ${step.detail}`:''}</li>)}</ul></details>}
 </div>}
 <p><button type="button" className="underline" onClick={()=>openManual(probe)}>Add manually instead</button>{probe&&' — prefilled with what the probe learned.'}</p>
 </section>}
 {(showManual||editing)&&<form onSubmit={save} className="space-y-4 rounded border p-5"><h2 className="text-xl font-semibold">{editing?'Edit source':'Add source manually'}</h2>
 {(['sourceCode','name','endpointUrl'] as const).map(field=><label className="block" key={field}>{({sourceCode:'Source code',name:'Name',endpointUrl:'Public endpoint URL'})[field]}<input className="mt-1 block w-full rounded border bg-transparent p-2" required={field!=='endpointUrl'||draft.enabled} type={field==='endpointUrl'?'url':'text'} disabled={field==='sourceCode'&&!!editing} value={draft[field]??''} onChange={e=>setDraft({...draft,[field]:e.target.value})}/></label>)}
 <label className="block">Collection method<select className="ml-3 rounded border bg-transparent p-2" value={draft.adapterKey} onChange={e=>setDraft({...draft,adapterKey:e.target.value})}>{adapters.map(a=><option key={a}>{a}</option>)}</select></label>
 <label className="block"><input type="checkbox" checked={draft.enabled} onChange={e=>setDraft({...draft,enabled:e.target.checked})}/> Enabled</label>
 <details><summary>Advanced configuration</summary><p>Use JSON field mappings and query parameters. Provider secrets belong in provider credentials.</p>
 {(['config','request','metadata'] as const).map(field=><label className="mt-3 block" key={field}>{field}<textarea className="mt-1 block min-h-32 w-full rounded border bg-transparent p-2 font-mono" value={advanced[field]} onChange={e=>setAdvanced({...advanced,[field]:e.target.value})}/></label>)}
 <label className="block">Provider credential ID (optional)<input className="block w-full rounded border bg-transparent p-2" value={draft.credentialId??''} onChange={e=>setDraft({...draft,credentialId:e.target.value||null})}/></label></details>
 <button disabled={busy||loading} className="rounded border px-4 py-2" type="submit">{busy?'Saving…':editing?'Save changes':'Add source'}</button><button type="button" disabled={busy} onClick={resetManual} className="ml-3 underline">Cancel</button>
 </form>}</main>
}
