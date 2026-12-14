import {randomUUID} from 'node:crypto';
// Single-instance pass tracking. A restart returns 404 instead of claiming success.
export function createPassStore({ttlMs=30*60*1000}={}) {
 const jobs=new Map();let active=null;
 const prune=()=>{for(const[id,job]of jobs)if(job.finishedAt&&Date.now()-job.finishedAt>ttlMs)jobs.delete(id);};
 return {
  start(work){prune();if(active)return jobs.get(active);const job={id:randomUUID(),status:'running',result:null,error:null,finishedAt:null};jobs.set(job.id,job);active=job.id;
   void Promise.resolve().then(work).then(result=>{job.result=result;job.status='completed';},()=>{job.error='The pass could not finish. Check collection logs before retrying.';job.status='failed';}).finally(()=>{job.finishedAt=Date.now();active=null;});return job;
  },
  get(id){prune();return jobs.get(id);}
 };
}
export const passStore=createPassStore();
