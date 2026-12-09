'use client';
import {useEffect,useState,type FormEvent} from 'react';
import {api} from '@/lib/api';
async function send(method:string,id?:string,body?:Record<string,unknown>){return api('/collector/sources'+(id?'/'+encodeURIComponent(id):''),{method,body})}

type Source={sourceCode:string;name:string;endpointUrl:string|null;adapterKey:string;enabled:boolean;config:Record<string,unknown>;metadata:Record<string,unknown>;request:Record<string,unknown>;credentialId:string|null}
const empty={sourceCode:'',name:'',endpointUrl:'',adapterKey:'rss-v1',enabled:false,config:{},metadata:{},request:{method:'GET'},credentialId:null} satisfies Source
export default function SourcesPage(){
 const [sources,setSources]=useState<Source[]>([]),[draft,setDraft]=useState<Source>({...empty}),[editing,setEditing]=useState<string|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true)
 const [advanced,setAdvanced]=useState({config:'{}',metadata:'{}',request:'{"method":"GET"}'})
 async function load(){setLoading(true);try{const out=await send('GET');setSources(out.sources)}catch(e){setError(e instanceof Error?e.message:'Could not load sources')}finally{setLoading(false)}}
 useEffect(()=>{let active=true;void send('GET').then(out=>{if(active)setSources((out as {sources:Source[]}).sources)}).catch(e=>{if(active)setError(e instanceof Error?e.message:'Could not load sources')}).finally(()=>{if(active)setLoading(false)});return ()=>{active=false}},[])
 function edit(source:Source){setDraft({...source});setEditing(source.sourceCode);setAdvanced({config:JSON.stringify(source.config??{},null,2),metadata:JSON.stringify(source.metadata??{},null,2),request:JSON.stringify(source.request??{method:'GET'},null,2)});setError('')}
 function reset(){setDraft({...empty});setEditing(null);setAdvanced({config:'{}',metadata:'{}',request:'{"method":"GET"}'})}
 async function save(event:FormEvent){event.preventDefault();setBusy(true);setError('');try{
  const body:Record<string,unknown>={name:draft.name,endpointUrl:draft.endpointUrl||null,adapterKey:draft.adapterKey,enabled:draft.enabled,credentialId:draft.credentialId||null,config:JSON.parse(advanced.config),metadata:JSON.parse(advanced.metadata),request:JSON.parse(advanced.request)}
  if(!editing)body.sourceCode=draft.sourceCode
  await send(editing?'PATCH':'POST',editing??undefined,body);reset();await load()
 }catch(e){setError(e instanceof Error?e.message:'Could not save source')}finally{setBusy(false)}}
 async function remove(source:Source){if(!window.confirm('Delete '+source.name+'? Future collection runs will no longer use this source.'))return;setBusy(true);setError('');try{await send('DELETE',source.sourceCode);if(editing===source.sourceCode)reset();await load()}catch(e){setError(e instanceof Error?e.message:'Could not delete source')}finally{setBusy(false)}}
 return <main className="mx-auto max-w-6xl space-y-6 p-6"><h1 className="text-2xl font-semibold">Collection sources</h1><p>Manage the sources used by this application. Disable a source to pause collection, or delete it to remove it.</p>
 {error&&<p role="alert" className="rounded border p-3 text-red-700">{error}</p>}
 <button disabled={busy||loading} onClick={()=>void load()} className="rounded border px-4 py-2">Refresh sources</button>
 {loading?<p role="status">Loading sources…</p>:<div className="overflow-x-auto"><table className="w-full text-left"><thead><tr><th>Name</th><th>Code</th><th>Adapter</th><th>Status</th><th>Actions</th></tr></thead><tbody>{sources.map(s=><tr key={s.sourceCode} className="border-b"><td className="py-3">{s.name}</td><td>{s.sourceCode}</td><td>{s.adapterKey}</td><td>{s.enabled?'Enabled':'Disabled'}</td><td><button disabled={busy} className="mr-3 underline" onClick={()=>edit(s)}>Edit</button><button disabled={busy} className="underline" onClick={()=>void remove(s)}>Delete</button></td></tr>)}</tbody></table>{!sources.length&&<p>No sources configured.</p>}</div>}
 <form onSubmit={save} className="space-y-4 rounded border p-5"><h2 className="text-xl font-semibold">{editing?'Edit source':'Add source'}</h2>
 {(['sourceCode','name','endpointUrl'] as const).map(field=><label className="block" key={field}>{({sourceCode:'Source code',name:'Name',endpointUrl:'Public endpoint URL'})[field]}<input className="mt-1 block w-full rounded border bg-transparent p-2" required={field!=='endpointUrl'||draft.enabled} type={field==='endpointUrl'?'url':'text'} disabled={field==='sourceCode'&&!!editing} value={draft[field]??''} onChange={e=>setDraft({...draft,[field]:e.target.value})}/></label>)}
 <label className="block">Collection method<select className="ml-3 rounded border bg-transparent p-2" value={draft.adapterKey} onChange={e=>setDraft({...draft,adapterKey:e.target.value})}>{['rss-v1','wordpress-v1','json-api-v1','html-v1','event-jsonld-v1','unsupported'].map(a=><option key={a}>{a}</option>)}</select></label>
 <label className="block"><input type="checkbox" checked={draft.enabled} onChange={e=>setDraft({...draft,enabled:e.target.checked})}/> Enabled</label>
 <details><summary>Advanced configuration</summary><p>Use JSON field mappings and query parameters. Provider secrets belong in provider credentials.</p>
 {(['config','request','metadata'] as const).map(field=><label className="mt-3 block" key={field}>{field}<textarea className="mt-1 block min-h-32 w-full rounded border bg-transparent p-2 font-mono" value={advanced[field]} onChange={e=>setAdvanced({...advanced,[field]:e.target.value})}/></label>)}
 <label className="block">Provider credential ID (optional)<input className="block w-full rounded border bg-transparent p-2" value={draft.credentialId??''} onChange={e=>setDraft({...draft,credentialId:e.target.value||null})}/></label></details>
 <button disabled={busy||loading} className="rounded border px-4 py-2" type="submit">{busy?'Saving…':editing?'Save changes':'Add source'}</button><button type="button" disabled={busy} onClick={reset} className="ml-3 underline">Cancel</button>
 </form></main>
}
