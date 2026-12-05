// Isolated sidecar workload parent, invoked only by bench-native-sidecar.ts.
// Runs outside the measured process in either Node 24 or Electron main.
// All requests use a synthetic workspace, fresh DB and loopback fake provider.
const { fork } = require("node:child_process")
const { createServer } = require("node:http")
const net = require("node:net")
const fs = require("node:fs")
const path = require("node:path")
const { randomBytes, createHash } = require("node:crypto")
const { DatabaseSync } = require("node:sqlite")
const { createInterface } = require("node:readline")
const host = process.env.OPENFORK_NATIVE_LOAD_HOST
const entry = process.env.OPENFORK_NATIVE_LOAD_ENTRY
const sessions = Number(process.env.OPENFORK_NATIVE_LOAD_SESSIONS)
const history = Number(process.env.OPENFORK_NATIVE_LOAD_HISTORY)
const holdMs = Number(process.env.OPENFORK_NATIVE_LOAD_HOLD_MS)
const toolBytes = Number(process.env.OPENFORK_NATIVE_LOAD_TOOL_BYTES)
const requests = Number(process.env.OPENFORK_NATIVE_LOAD_REQUESTS)
const cycles = Number(process.env.OPENFORK_NATIVE_LOAD_CYCLES ?? 1)
const streamBytes = Number(process.env.OPENFORK_NATIVE_LOAD_STREAM_BYTES ?? 0)
const liveRead = Number(process.env.OPENFORK_NATIVE_LOAD_LIVE_READ ?? 0)
const recovery = Number(process.env.OPENFORK_NATIVE_LOAD_RECOVERY ?? 0)
const cooldownMs = Number(process.env.OPENFORK_NATIVE_LOAD_COOLDOWN_MS ?? 10000)
const sealGroups = Number(process.env.OPENFORK_NATIVE_LOAD_SEAL_GROUPS ?? 0)
const sealRows = 32
const sealPayloadBytes = 192 * 1024
const electron = process.versions.electron ? require("electron") : undefined
const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max
if ((host !== "node" && host !== "electron") || (!!electron !== (host === "electron")) ||
    !String(process.versions.node).startsWith("24.") || !entry || !path.isAbsolute(entry) ||
    !bounded(sessions,1,6) || !bounded(history,100,20000) || !bounded(holdMs,10000,120000) ||
    !bounded(toolBytes,0,1048576) || !bounded(requests,3,100) || !bounded(cycles,1,6) || !bounded(streamBytes,0,8192) ||
    !bounded(liveRead,0,1) || !bounded(recovery,0,1) || !bounded(cooldownMs,10000,30000) || !bounded(sealGroups,0,12)) throw new Error("Invalid native-load invocation")
// The outer supervisor owns the fresh fixture directory. On Windows the
// Electron main process can still hold Chromium profile handles until exit.
// Removing its own profile here races those handles even after the utility
// sidecar has shut down. The supervisor removes the fixture after host exit.
const root = process.env.OPENFORK_NATIVE_LOAD_ROOT
if (!root || !path.isAbsolute(root) || !fs.statSync(root).isDirectory() || fs.readdirSync(root).length) throw new Error("Expected empty supervisor-owned fixture directory")
const sub = name => { const p = path.join(root,name); fs.mkdirSync(p,{recursive:true}); return p }
const workspace = sub("workspace")
const data = sub("data")
const config = sub("config")
const cache = sub("cache")
const state = sub("state")
const temp = sub("temp")
const home = sub("home")
const dbFile = path.join(root,"sidecar.sqlite")
if (electron) {
  electron.app.setPath("userData", sub("electron"))
  electron.app.setPath("sessionData", sub("electron-session"))
}
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms))
const check = (condition, reason) => { if (!condition) throw new GateFailure(reason) }
class GateFailure extends Error {}
const waitFor = async (predicate, timeout, reason) => {
  const deadline = performance.now()+timeout
  while (performance.now()<deadline) {
    const value=predicate()
    if(value) return value
    await sleep(100)
  }
  throw new GateFailure(reason)
}
const round = n => Math.round(n*1000)/1000
const stats = values => {
  const a=[...values].sort((a,b)=>a-b)
  const percentile = p => {
    if (!a.length) return null
    const i=(a.length-1)*p, lo=Math.floor(i), hi=Math.ceil(i)
    return round(a[lo]+(a[hi]-a[lo])*(i-lo))
  }
  return {count:a.length,p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99),maxMs:percentile(1)}
}
const finite = v => typeof v === "number" && Number.isFinite(v) && v>=0
const samples=[]
const slowWorkers=[]
const scalarFields = ["timeUnixMs","windowStartUnixMs","rssBytes","heapUsedBytes","heapTotalBytes","externalBytes","arrayBufferBytes","gcCount","gcMajorCount","gcPauseTotalMs","gcPauseMaxMs","eventLoopDelayP95Ms","eventLoopDelayMaxMs","effectiveHeapLimitBytes"]
const ownerFields = ["v1ActiveDrains","v1HydratedMessages","v1HydratedParts","v1ResidentMessages","v1ResidentParts","v1ResidentPayloadCodeUnits","v1CompactedMessages","v1BufferedEvents","v1PendingEvents","v1StaleDrains","v1LoadingDrains","compressionQueuedJobs","compressionInFlightJobs","compressionQueuedInputEstimatedBytes","compressionInFlightInputEstimatedBytes","compressionWaitingInputEstimatedBytes","decompressionQueuedJobs","decompressionInFlightJobs","decompressionParseQueuedJobs","decompressionWaitingJobs","decompressionWaitingInputBytes","decompressionRetainedEstimatedBytes","cachedInstanceProjects","retainedInstanceWarmupFibers","activeInstanceScopedCaches","residentInstanceServiceValues"]
let startup
let observationGeneration=0
let logBytes=0
let workerWarningCount=0
function observe(stream) {
  if(!stream) return
  const generation=observationGeneration
  stream.on("data", chunk => {if(generation===observationGeneration)logBytes+=chunk.length})
  const lines=createInterface({input:stream,crlfDelay:Infinity})
  let worker
  lines.on("line",line=>{
    if(generation!==observationGeneration)return
    const prefix="[openfork:sidecar-memory] "
    if(line.startsWith(prefix)){
      try{
        const value=JSON.parse(line.slice(prefix.length))
        if(value.event==="startup"){
          startup={role:value.role,node:value.node,electron:value.electron,effectiveHeapLimitBytes:value.effectiveHeapLimitBytes,diagnosticsMode:value.diagnosticsMode}
        }else if(value.event==="sample"){
          const row={role:value.role,gcObservationSupported:value.gcObservationSupported===true}
          for(const key of scalarFields) if(finite(value[key])) row[key]=value[key]
          row.owners={}
          for(const key of ownerFields) if(finite(value.owners?.[key])) row.owners[key]=value.owners[key]
          for(const key of ["compressionCompletedJobs","compressionAdmissionBypasses","compressionWorkerPoolDisabled","compressionInlineFallbacks","decompressionParsedJobs","decompressionCapacityErrors","decompressionInfrastructureErrors","decompressionWorkerRetries","decompressionPeakRetainedEstimatedBytes","decompressionPoolDisabled","decompressionInlineFallbacks","decompressionParseMaxMs","toolOutputsObserved","maxToolTextEstimatedBytes"])if(finite(value.owners?.[key]))row.owners[key]=value.owners[key]
          for(const key of ["v1ToolOutputsSettled","v1LargeToolOutputsSettled","v1MaxToolTextEstimatedBytes","v1MaxToolMediaUriEstimatedBytes"])if(finite(value.owners?.[key]))row.owners[key]=value.owners[key]
          samples.push(row)
        }
      }catch{}
    }
    if(line.includes("[openfork:sqlite-worker-timing]")){
      workerWarningCount++
      worker=""
    }
    if(worker!==undefined){
      worker+=line.slice(0,1024)+"\n"
      if(line.trim().endsWith("}") || worker.length>4096){
        const result={}
        const lane=worker.match(/lane:\s*['"]([a-z0-9_-]{1,32})['"]/i)
        if(lane) result.lane=lane[1]
        for(const key of ["roundTripMs","workerQueueMs","nativePrepareMs","nativeExecuteMs","deliveryMs","workerPending"]){
          const match=worker.match(new RegExp(key+":\\s*([0-9]+(?:\\.[0-9]+)?)"))
          if(match) result[key]=Number(match[1])
        }
        if(finite(result.roundTripMs)) slowWorkers.push(result)
        worker=undefined
      }
    }
  })
}
async function freePort(){
  const s=net.createServer()
  await new Promise((resolve,reject)=>{s.once("error",reject);s.listen(0,"127.0.0.1",resolve)})
  const port=s.address().port
  await new Promise((resolve,reject)=>s.close(error=>error?reject(error):resolve()))
  return port
}
function writeChunk(response,delta,finish=null){
  response.write("data: "+JSON.stringify({id:"native-load",object:"chat.completion.chunk",model:"test-model",choices:[{index:0,delta,finish_reason:finish}]})+"\n\n")
}
const waiting=new Map()
const turns=new Map()
let currentCycle=0, providerAdmissions=0, duplicateAdmissions=0, providerRequests=0, providerFailure
const toolFixture="native-load-tool-fixture"
function emitText(turn,res,content){
  writeChunk(res,{content})
  turn.digest.update(content,"utf8")
  turn.textBytes+=Buffer.byteLength(content)
}
function beginCycle(cycle){
  currentCycle=cycle
  turns.clear()
  for(let index=0;index<sessions;index++)turns.set(index,{index,cycle,phase:"new",callID:"native-read-"+cycle+"-"+index,digest:createHash("sha256"),textBytes:0,chunks:0,skipped:0,toolResultBytes:0})
}
function pulse(){
  if(!streamBytes)return
  for(const [index,res] of waiting){
    const turn=turns.get(index)
    if(res.destroyed||res.writableEnded)continue
    if(res.writableNeedDrain){turn.skipped++;continue}
    const prefix="native-load-chunk-"+currentCycle+"-"+index+"-"+turn.chunks+":"
    // ASCII gives an exact UTF-8 byte count without allocating an oracle
    // copy of the emitted transcript; the hash commits every emitted chunk.
    emitText(turn,res,(prefix+"0123456789abcdef".repeat(Math.ceil(streamBytes/16))).slice(0,streamBytes))
    turn.chunks++
  }
}
const model=createServer((req,res)=>{
  if(req.method==="GET" && req.url?.endsWith("/models")){
    res.writeHead(200,{"content-type":"application/json"})
    res.end(JSON.stringify({data:[{id:"test-model",object:"model"}]}));return
  }
  if(req.method!=="POST" || !req.url?.endsWith("/chat/completions")){res.writeHead(404);res.end();return}
  let raw="",size=0
  req.setEncoding("utf8")
  req.on("data",chunk=>{
    size+=Buffer.byteLength(chunk)
    if(size>128*1024*1024){req.destroy();return}
    raw+=chunk
  })
  req.on("error",()=>res.destroy())
  req.on("end",()=>{
    providerRequests++
    let body
    try{body=JSON.parse(raw)}catch{res.writeHead(400);res.end();return}
    const title=Array.isArray(body.tools)&&body.tools.some(tool=>tool?.function?.name==="generated_title")
    // Select the latest user message, not the first marker anywhere in the
    // request body (historical prompts recur on every later turn).
    const latestUser=Array.isArray(body.messages)?body.messages.filter(m=>m.role==="user").at(-1):undefined
    const marker=JSON.stringify(latestUser?.content??"").match(/native-load-work-(\d+)-(\d+)\b/)
    const index=marker?Number(marker[1]):-1
    const cycle=marker?Number(marker[2]):-1
    res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache",connection:"keep-alive"})
    writeChunk(res,{role:"assistant"})
    if(!title && index>=0 && index<sessions && cycle===currentCycle){
      const turn=turns.get(index)
      if(liveRead && turn.phase==="new"){
        if(!body.tools?.some(tool=>tool?.function?.name==="read")){
          providerFailure="read-tool-unavailable";writeChunk(res,{},"stop");res.end("data: [DONE]\n\n");return
        }
        turn.phase="tool"
        writeChunk(res,{tool_calls:[{index:0,id:turn.callID,type:"function",function:{name:"read",arguments:""}}]})
        writeChunk(res,{tool_calls:[{index:0,function:{arguments:JSON.stringify({filePath:path.join(workspace,"fixture.txt"),offset:1,limit:200})}}]})
        writeChunk(res,{},"tool_calls");res.end("data: [DONE]\n\n");return
      }
      if(liveRead && turn.phase==="tool"){
        const result=body.messages.find(m=>m.role==="tool"&&m.tool_call_id===turn.callID)
        const content=typeof result?.content==="string"?result.content:JSON.stringify(result?.content??"")
        if(!content.includes(toolFixture)){
          providerFailure="read-tool-result-missing";writeChunk(res,{},"stop");res.end("data: [DONE]\n\n");return
        }
        turn.toolResultBytes=Buffer.byteLength(content)
      }else if(turn.phase!=="new"){
        duplicateAdmissions++;providerFailure="duplicate-admission";writeChunk(res,{},"stop");res.end("data: [DONE]\n\n");return
      }
      turn.phase="stream"
      providerAdmissions++
      waiting.set(index,res)
      res.once("close",()=>{if(waiting.get(index)===res)waiting.delete(index)})
      emitText(turn,res,"native-load-start")
    }else{
      writeChunk(res,{content:"native-load auxiliary"});writeChunk(res,{},"stop");res.end("data: [DONE]\n\n")
    }
  })
})
function release(){
  for(const [index,res] of waiting){
    const turn=turns.get(index)
    if(res.destroyed||res.writableEnded)continue
    emitText(turn,res," native-load-complete")
    turn.phase="complete"
    turn.sha256=turn.digest.digest("hex")
    writeChunk(res,{},"stop")
    res.end("data: [DONE]\n\n")
  }
  waiting.clear()
}
function seed(ids){
  check(fs.existsSync(dbFile),"isolated-database-missing")
  const db=new DatabaseSync(dbFile)
  let rows=0,parts=0
  try{
    db.exec("PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE")
    const m=db.prepare("INSERT INTO message (id,session_id,time_created,time_updated,data,context_summary,context_opaque,recovery_state) VALUES (?,?,?,?,?,0,0,?)")
    const p=db.prepare("INSERT INTO part (id,message_id,session_id,time_created,time_updated,data,context_compaction,context_opaque,context_projection_version,tool_identity_version,search_text) VALUES (?,?,?,?,?,?,0,0,0,0,?)")
    const base=Date.now()-history*2-1000
    for(let s=0;s<ids.length;s++){
      const sid=ids[s], mid=i=>"msg_native_"+s+"_"+String(i).padStart(6,"0")
      for(let i=0;i<history;i++){
        const id=mid(i), assistant=i%2===1, time=base+i*2
        const info=assistant?{role:"assistant",time:{created:time,completed:time+1},parentID:mid(i-1),modelID:"test-model",providerID:"test",mode:"",agent:"build",path:{cwd:workspace,root:workspace},cost:.001,tokens:{input:10,output:5,reasoning:0,cache:{read:0,write:0}},finish:"stop"}:{role:"user",time:{created:time},agent:"build",model:{providerID:"test",modelID:"test-model"},tools:{},mode:""}
        m.run(id,sid,time,time,JSON.stringify(info),assistant?"assistant_closed":"user");rows++
        const text=assistant&&i>=history-3?"bench large "+i+" "+"0123456789abcdef".repeat(16384):"bench message "+i+" "+"~".repeat(24)
        p.run("prt_native_"+s+"_"+String(i).padStart(6,"0")+"_0",id,sid,time,time,JSON.stringify({type:"text",text}),"bench message "+i);parts++
        if(toolBytes&&assistant&&i%2000===1999){
          const output="x".repeat(toolBytes)
          const part={type:"tool",tool:"read",callID:"native-call-"+s+"-"+i,state:{status:"completed",input:{filePath:"fixture.txt"},output,title:"fixture",metadata:{},time:{start:time,end:time+1}}}
          p.run("prt_native_"+s+"_"+String(i).padStart(6,"0")+"_1",id,sid,time,time,JSON.stringify(part),"fixture");parts++
        }
      }
    }
    db.exec("COMMIT")
  }catch(e){try{db.exec("ROLLBACK")}catch{}throw e}finally{db.close()}
  return {rows,parts}
}
const coldAggregate = group => "native_load_cold_"+String(group).padStart(2,"0")
function coldPayload(group,seq){
  return {group,seq,text:("cold-fixture-"+group+"-"+seq+":"+"0123456789abcdef".repeat(sealPayloadBytes/16)).slice(0,sealPayloadBytes)}
}
function seedCold(){
  // A fixture-only legacy unsealed prefix, populated while the disposable
  // bootstrap sidecar is stopped. No changes to production cooling policy.
  const db=new DatabaseSync(dbFile)
  try{
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE")
    const frontier=db.prepare("INSERT INTO event_sequence(aggregate_id,seq,owner_id) VALUES (?,?,NULL)")
    const event=db.prepare("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES (?,?,?,?,?)")
    for(let group=0;group<sealGroups;group++){
      const id=coldAggregate(group)
      frontier.run(id,sealRows-1)
      for(let seq=0;seq<sealRows;seq++)event.run("evt_native_cold_"+group+"_"+seq,id,seq,"native-load.fixture.1",JSON.stringify(coldPayload(group,seq)))
    }
    db.exec("COMMIT")
  }catch(e){try{db.exec("ROLLBACK")}catch{}throw e}finally{db.close()}
}
function coldStats(){
  const db=new DatabaseSync(dbFile,{readOnly:true,timeout:500})
  try{
    const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='event_value'").get()
    if(!tables)return {values:0,rawBytes:0,storedBytes:0,refs:0}
    return db.prepare("SELECT COUNT(*) AS 'values',coalesce(sum(raw_len),0) AS rawBytes,coalesce(sum(length(bytes)),0) AS storedBytes,coalesce(sum(refs),0) AS refs FROM event_value WHERE aggregate_id GLOB 'native_load_cold_*'").get()
  }finally{db.close()}
}
function syncFrontier(except){
  const db=new DatabaseSync(dbFile,{readOnly:true,timeout:500})
  try{return Object.fromEntries(db.prepare("SELECT aggregate_id,seq FROM event_sequence").all().filter(row=>row.aggregate_id!==except).map(row=>[row.aggregate_id,row.seq]))}
  finally{db.close()}
}
async function main(){
  let child,exited=false,exitCode,send,stage="start",failure,forcedStop=false
  const report={host,sessions,history,holdMs,toolBytes,requests,cycles,streamBytes,liveRead,recovery,cooldownMs,sealGroups,isolated:true,cycleReports:[]}
  async function stopSidecar(){
    if(!child||exited)return
    try{send({type:"stop"})}catch{}
    for(let i=0;i<80&&!exited;i++)await sleep(100)
    if(!exited){forcedStop=true;try{child.kill()}catch{};for(let i=0;i<30&&!exited;i++)await sleep(100)}
  }
  try{
    if(electron) await electron.app.whenReady()
    await new Promise((resolve,reject)=>{model.once("error",reject);model.listen(0,"127.0.0.1",resolve)})
    const modelPort=model.address().port
    if(liveRead)fs.writeFileSync(path.join(workspace,"fixture.txt"),Array.from({length:200},(_,i)=>toolFixture+" "+i+" "+"0123456789abcdef".repeat(10)).join("\n"))
    fs.writeFileSync(path.join(workspace,"openfork.json"),JSON.stringify({
      formatter:false,lsp:false,share:"disabled",enabled_providers:["test"],model:"test/test-model",
      ...(liveRead?{permission:{read:"allow",external_directory:"deny"}}:{}),
      provider:{test:{name:"Test",id:"test",env:[],npm:"@ai-sdk/openai-compatible",options:{apiKey:"test-key",baseURL:"http://127.0.0.1:"+modelPort+"/v1"},models:{"test-model":{id:"test-model",name:"Test Model",tool_call:true,limit:{context:20000000,output:10000},cost:{input:0,output:0}}}}}
    }))
    const port=await freePort(), password=randomBytes(24).toString("hex")
    const env={...process.env,OPENCODE_DB:dbFile,OPENCODE_DISABLE_CHANNEL_DB:"1",OPENCODE_DISABLE_MODELS_FETCH:"1",OPENCODE_DISABLE_AUTOUPDATE:"1",OPENCODE_DISABLE_EMBEDDED_WEB_UI:"1",OPENCODE_CLIENT:"desktop",OPENCODE_CONFIG_DIR:config,OPENCODE_TEST_HOME:home,OPENCODE_SEAL_ENABLED:"0",OPENCODE_SEAL_DEDUP:"0",OPENCODE_SEAL_WORKERS:"0",OPENCODE_SEAL_PRUNE:"0",OPENCODE_OPCL:"0",OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS:"1",OPENFORK_SQLITE_WORKER_TIMING:"1",HOME:home,USERPROFILE:home,APPDATA:sub("appdata"),LOCALAPPDATA:sub("localappdata"),XDG_DATA_HOME:data,XDG_CONFIG_HOME:config,XDG_CACHE_HOME:cache,XDG_STATE_HOME:state,TMP:temp,TEMP:temp}
    delete env.NODE_OPTIONS;delete env.ELECTRON_RUN_AS_NODE
    async function startSidecar(sealed){
    check(!child||exited,"previous-sidecar-still-owned")
    const runEnv={...env,OPENCODE_SEAL_ENABLED:sealed?"1":"0",OPENCODE_SEAL_DEDUP:sealed?"1":"0",OPENCODE_SEAL_WORKERS:sealed?"1":"0"}
    exited=false;exitCode=undefined;startup=undefined;observationGeneration++
    stage="sidecar-startup"
    child=electron?electron.utilityProcess.fork(entry,[],{cwd:workspace,env:runEnv,serviceName:"OpenFork isolated load gate",stdio:"pipe"}):fork(entry,[],{cwd:workspace,env:runEnv,execArgv:["--max-old-space-size=4096"],stdio:["ignore","pipe","pipe","ipc"],serialization:"advanced",windowsHide:true})
    send=message=>electron?child.postMessage(message):child.send(message)
    child.once("exit",code=>{exited=true;exitCode=code})
    observe(child.stdout);observe(child.stderr)
    let ready=false,startFailed=false
    child.on("message",message=>{if(message?.type==="ready")ready=true;if(message?.type==="error")startFailed=true})
    child.on("error",()=>{startFailed=true})
    send({type:"start",hostname:"127.0.0.1",port,password,userDataPath:state})
    await waitFor(()=>{check(!startFailed&&!exited,"sidecar-startup-failure");return ready&&startup},90000,"sidecar-readiness-deadline")
    check(startup.role===(electron?"electron-utility-sidecar":"external-node-sidecar")&&startup.diagnosticsMode==="full","runtime-identity")
    }
    await startSidecar(false)
    const baseURL="http://127.0.0.1:"+port
    const headers={authorization:"Basic "+Buffer.from("opencode:"+password).toString("base64"),"content-type":"application/json","x-opencode-directory":workspace}
    async function request(route,init={}){
      const start=performance.now()
      const res=await fetch(baseURL+route,{...init,headers,signal:AbortSignal.timeout(holdMs+120000)})
      const raw=await res.text()
      return {status:res.status,raw,ms:performance.now()-start,endedAt:Date.now(),bytes:Buffer.byteLength(raw),cursor:res.headers.get("x-next-cursor")}
    }
    const health=await request("/global/health")
    check(health.status===200,"health-failed")
    stage="create"
    const ids=[]
    for(let i=0;i<sessions;i++){
      const created=await request("/session?directory="+encodeURIComponent(workspace),{method:"POST",body:JSON.stringify({title:"Native load fixture "+i})})
      check(created.status===200,"session-create-"+created.status)
      const id=JSON.parse(created.raw).id
      check(typeof id==="string"&&id.startsWith("ses_"),"session-identity")
      ids.push(id)
    }
    stage="seed"
    report.seed=seed(ids)
    if(sealGroups){
      stage="bootstrap-stop"
      await stopSidecar()
      check(exited&&exitCode===0&&!forcedStop,"bootstrap-stop-failed")
      stage="cold-seed"
      seedCold()
      samples.length=0;slowWorkers.length=0;workerWarningCount=0;logBytes=0
      const startedAt=Date.now()
      await startSidecar(true)
      stage="sealer-witness"
      // Require stored ref/value evidence, not just a startup flag. All
      // groups have unique values and exceed the 64KiB externalization gate.
      const expected=sealGroups*sealRows
      report.seal=await waitFor(()=>{const stored=coldStats();return stored.values===expected&&stored.refs===expected?stored:undefined},90000,"cold-seal-incomplete")
      report.seal.durationMs=Date.now()-startedAt
      report.seal.groups=sealGroups
      check(report.seal.rawBytes>=expected*sealPayloadBytes,"cold-seal-raw-bytes")
    }
    async function timeline(index){
      const id=ids[index%ids.length]
      const res=await request("/session/"+id+"/message?limit=50")
      check(res.status===200,"timeline-status-"+res.status)
      const rows=JSON.parse(res.raw)
      check(Array.isArray(rows)&&rows.length===50&&rows.every(row=>row.info?.sessionID===id)&&!!res.cursor,"timeline-content")
      return res
    }
    async function recoverParts(index,messageIDs){
      const id=ids[index%ids.length], seen=new Set(), completed=new Set(), parts=[]
      const query=new URLSearchParams()
      for(const messageID of messageIDs)query.append("messageIDs",messageID)
      let next, totalBytes=0, totalMs=0, pages=0
      do{
        if(next)query.set("cursor",next)
        const res=await request("/session/"+id+"/timeline-parts?"+query)
        check(res.status===200,"recovery-status-"+res.status)
        const body=JSON.parse(res.raw)
        check(Array.isArray(body.data)&&Array.isArray(body.completeMessageIDs),"recovery-shape")
        for(const entry of body.data){
          check(messageIDs.includes(entry.messageID)&&entry.part?.messageID===entry.messageID&&entry.part?.sessionID===id&&!seen.has(entry.part.id),"recovery-owner-or-duplicate")
          seen.add(entry.part.id);parts.push(entry.part)
        }
        for(const owner of body.completeMessageIDs){check(messageIDs.includes(owner),"recovery-completion-owner");completed.add(owner)}
        check(!body.nextCursor||body.nextCursor!==next,"recovery-cursor-stalled")
        next=body.nextCursor;totalBytes+=res.bytes;totalMs+=res.ms;pages++
        check(pages<=32,"recovery-page-bound")
      }while(next)
      check(completed.size===new Set(messageIDs).size,"recovery-incomplete")
      return {parts,totalBytes,totalMs,pages}
    }
    async function recoverSeed(index){
      const n=index%ids.length, last=history%2===0?history-1:history-2
      const messageID="msg_native_"+n+"_"+String(last).padStart(6,"0")
      const result=await recoverParts(n,[messageID])
      const expected="bench large "+last+" "+"0123456789abcdef".repeat(16384)
      check(result.parts.some(part=>part.type==="text"&&part.text===expected),"recovery-seed-content")
      return result
    }
    async function recoverCold(group){
      const aggregate=coldAggregate(group%sealGroups)
      const res=await request("/sync/history",{method:"POST",body:JSON.stringify(syncFrontier(aggregate))})
      check(res.status===200,"sealed-history-status-"+res.status)
      const rows=JSON.parse(res.raw).filter(row=>row.aggregate_id===aggregate)
      check(rows.length===sealRows,"sealed-history-count")
      for(let seq=0;seq<sealRows;seq++){
        const row=rows[seq], expected=coldPayload(group%sealGroups,seq)
        check(row.seq===seq&&row.type==="native-load.fixture.1"&&row.data?.group===expected.group&&row.data?.seq===seq&&row.data?.text===expected.text,"sealed-history-content")
      }
      return {ms:res.ms,bytes:res.bytes}
    }
    async function sweep(count){
      const times=[],bytes=[],healthTimes=[]
      for(let i=0;i<count;i++){
        const result=await timeline(i);times.push(result.ms);bytes.push(result.bytes)
        const h=await request("/global/health");check(h.status===200,"health-during-load");healthTimes.push(h.ms)
      }
      return {timeline:stats(times),health:stats(healthTimes),responseBytes:{min:Math.min(...bytes),max:Math.max(...bytes)}}
    }
    stage="idle"
    const cold=await timeline(0)
    report.coldTimelineMs=round(cold.ms)
    report.idle=await sweep(requests)
    const baselineAt=Date.now()
    report.baseline=await waitFor(()=>samples.find(s=>s.windowStartUnixMs>=baselineAt),15000,"baseline-sample")
    let coldReadIndex=0
    const coldGroupsRead=new Set()
    const releasedOwners=s=>["v1ActiveDrains","v1ResidentMessages","v1ResidentParts","v1ResidentPayloadCodeUnits","v1BufferedEvents","v1PendingEvents"].every(key=>s.owners[key]===0)
    for(let cycle=1;cycle<=cycles;cycle++){
    beginCycle(cycle)
    const result={cycle}
    report.cycleReports.push(result)
    const admittedBefore=providerAdmissions
    stage="admission"
    const started=Date.now()
    const prompts=ids.map((id,i)=>request("/session/"+id+"/message",{method:"POST",body:JSON.stringify({agent:"build",model:{providerID:"test",modelID:"test-model"},parts:[{type:"text",text:"native-load-work-"+i+"-"+cycle}]})}).then(r=>({status:r.status,ms:r.ms,raw:r.raw}),()=>({status:0,ms:0})))
    await waitFor(()=>{check(!providerFailure,providerFailure);return waiting.size===sessions},90000,"provider-admission-deadline")
    result.providerAdmissionMs=Date.now()-started
    const heldAt=Date.now()
    stage="held-navigation"
    const times=[],healthTimes=[],bytes=[],traces=[],recoveryTimes=[],sealedHistoryTimes=[]
    let recoveryBytes=0,recoveryPages=0,sealedHistoryBytes=0
    const end=performance.now()+holdMs
    let i=0
    const timer=setInterval(pulse,250)
    try{
    while(performance.now()<end){
      check(waiting.size===sessions&&!providerFailure,providerFailure||"provider-hold-lost")
      const index=i++
      // Start the background history reads first; probe navigation and health
      // independently while those responses are still outstanding. Sequential
      // measurement would systematically miss shared-runtime contention.
      const [result,h,recovered,sealed]=await Promise.all([
        (async()=>{if(recovery||sealGroups)await sleep(10);return timeline(index)})(),
        (async()=>{if(recovery||sealGroups)await sleep(10);return request("/global/health")})(),
        recovery?recoverSeed(index):undefined,
        sealGroups?recoverCold(coldReadIndex++%sealGroups):undefined,
      ])
      times.push(result.ms);bytes.push(result.bytes)
      traces.push({family:"timeline",endedAt:result.endedAt,ms:result.ms})
      check(h.status===200,"health-during-hold");healthTimes.push(h.ms)
      traces.push({family:"health",endedAt:h.endedAt,ms:h.ms})
      if(recovered){recoveryTimes.push(recovered.totalMs);recoveryBytes+=recovered.totalBytes;recoveryPages+=recovered.pages}
      if(sealed){sealedHistoryTimes.push(sealed.ms);sealedHistoryBytes+=sealed.bytes;coldGroupsRead.add((coldReadIndex-1)%sealGroups)}
      await sleep(Math.min(Math.max(0,end-performance.now()),Math.max(50,Math.floor(holdMs/requests))))
    }
    }finally{clearInterval(timer)}
    const heldUntil=Date.now()
    result.held={durationMs:heldUntil-heldAt,timeline:stats(times),health:stats(healthTimes),responseBytes:{min:Math.min(...bytes),max:Math.max(...bytes)},recovery:stats(recoveryTimes),recoveryBytes,recoveryPages}
    result.held.sealedHistory=stats(sealedHistoryTimes);result.held.sealedHistoryBytes=sealedHistoryBytes
    const heldSamples=samples.filter(s=>s.timeUnixMs>=heldAt&&s.timeUnixMs<=heldUntil)
    // The first completed sample can cover startup or provider admission. Do
    // not attribute that mixed window's delays to sustained navigation.
    result.heldSamples=heldSamples.map(s=>({ ...s, fullHeldWindow:s.windowStartUnixMs>=heldAt,
      navigation:stats(traces.filter(t=>t.family==="timeline"&&t.endedAt>=s.windowStartUnixMs&&t.endedAt<s.timeUnixMs).map(t=>t.ms)),
      health:stats(traces.filter(t=>t.family==="health"&&t.endedAt>=s.windowStartUnixMs&&t.endedAt<s.timeUnixMs).map(t=>t.ms)) }))
    const fullWindows=heldSamples.filter(s=>s.windowStartUnixMs>=heldAt)
    check(fullWindows.length>=1&&fullWindows.every(s=>s.owners.v1ActiveDrains===sessions&&s.owners.v1ResidentMessages>=sessions*history),"held-owner-observation")
    check(times.length>=3,"insufficient-navigation-samples")
    check(duplicateAdmissions===0&&providerAdmissions-admittedBefore===sessions,"exact-provider-admission")
    check(!streamBytes||[...turns.values()].every(turn=>turn.chunks>=3),"insufficient-stream-chunks")
    stage="completion"
    release()
    const completed=await Promise.all(prompts)
    result.promptStatuses=completed.map(r=>r.status)
    check(completed.every(r=>r.status===200),"prompt-completion")
    stage="completion-content"
    result.stream=[]
    for(let index=0;index<sessions;index++){
      const turn=turns.get(index), message=JSON.parse(completed[index].raw)
      check(message.info?.sessionID===ids[index]&&Array.isArray(message.parts),"prompt-response-shape")
      const verify=parts=>{
        const hash=createHash("sha256");let bytes=0
        for(const part of parts){if(part.type!=="text")continue;hash.update(part.text);bytes+=Buffer.byteLength(part.text)}
        check(bytes===turn.textBytes&&hash.digest("hex")===turn.sha256,"stream-content-mismatch")
      }
      verify(message.parts)
      if(recovery)verify((await recoverParts(index,[message.info.id])).parts)
      result.stream.push({bytes:turn.textBytes,chunks:turn.chunks,skipped:turn.skipped,toolResultBytes:turn.toolResultBytes,verified:true})
    }
    const completedAt=Date.now()
    stage="owner-release"
    const released=await waitFor(()=>samples.find(s=>s.timeUnixMs>=completedAt&&releasedOwners(s)),20000,"owner-release-deadline")
    result.released=released
    stage="cooldown"
    const cooldownAt=Date.now()
    await sleep(cooldownMs)
    const after=await waitFor(()=>samples.find(s=>s.windowStartUnixMs>=cooldownAt&&s.timeUnixMs>=cooldownAt+cooldownMs),15000,"cooldown-sample")
    result.cooldown=samples.filter(s=>s.windowStartUnixMs>=cooldownAt&&s.timeUnixMs<=after.timeUnixMs)
    check(result.cooldown.length>0&&result.cooldown.every(releasedOwners),"released-owners-regrew")
    if(liveRead)check((after.owners.v1ToolOutputsSettled??0)-(report.baseline.owners.v1ToolOutputsSettled??0)===cycle*sessions,"v1-tool-settlement-coverage")
    if(cycles===1)Object.assign(report,{held:result.held,heldSamples:result.heldSamples,released:result.released,promptStatuses:result.promptStatuses,providerAdmissionMs:result.providerAdmissionMs})
    }
    if(sealGroups){
      report.seal.final=coldStats()
      report.seal.compressedJobs=Math.max(...samples.map(s=>s.owners.compressionCompletedJobs??0),0)
      report.seal.parsedJobs=Math.max(...samples.map(s=>s.owners.decompressionParsedJobs??0),0)
      report.seal.groupsRecovered=coldGroupsRead.size
      check(report.seal.compressedJobs>=sealGroups*sealRows&&report.seal.parsedJobs>0,"codec-worker-coverage")
      check(coldGroupsRead.size===sealGroups,"sealed-group-coverage")
    }
    stage="done"
  }catch(error){
    failure=error instanceof GateFailure?error.message:error?.name||"unknown"
    if(typeof error?.code==="string"&&/^[A-Z0-9_]{1,64}$/.test(error.code))report.failureCode=error.code
    // Only known synthetic SQLite schema/locking diagnostics may leave the
    // fixture. Never reflect arbitrary runtime exceptions or request bodies.
    if(stage==="seed"&&typeof error?.message==="string"){
      const known=error.message.match(/^(?:no such (?:table|function|column): [A-Za-z0-9_.]+|database is locked|database table is locked|SQL logic error|FOREIGN KEY constraint failed|NOT NULL constraint failed: [A-Za-z0-9_.]+|UNIQUE constraint failed: [A-Za-z0-9_.]+|unsafe use of [A-Za-z0-9_()]+|table [A-Za-z0-9_]+ has no column named [A-Za-z0-9_]+)$/)
      if(known)report.seedFailure=known[0]
      else if(/^\d+ values for \d+ columns$/.test(error.message))report.seedFailure=error.message
    }
  }finally{
    release()
    model.closeAllConnections?.()
    if(model.listening)await new Promise(resolve=>model.close(()=>resolve()))
    await stopSidecar()
    report.startup=startup
    report.samples=samples.length
    report.gcSupported=samples.some(s=>s.gcObservationSupported)
    report.peakSampledHeapBytes=Math.max(0,...samples.map(s=>s.heapUsedBytes??0))
    report.peakSampledRssBytes=Math.max(0,...samples.map(s=>s.rssBytes??0))
    report.maxGcPauseMs=Math.max(0,...samples.map(s=>s.gcPauseMaxMs??0))
    report.maxLoopDelayMs=Math.max(0,...samples.map(s=>s.eventLoopDelayMaxMs??0))
    report.workerWarningCount=workerWarningCount
    report.slowWorkers=slowWorkers.slice(0,32)
    report.providerRequests=providerRequests
    report.providerAdmissions=providerAdmissions
    report.duplicateAdmissions=duplicateAdmissions
    report.logBytes=logBytes
    report.exited=exited
    report.exitCode=exitCode
    report.forcedStop=forcedStop
    report.stage=stage
    report.passed=!failure&&stage==="done"&&exited&&!forcedStop&&exitCode===0&&report.gcSupported
    if(failure)report.failure=failure
    console.log("OPENFORK_NATIVE_LOAD_RESULT "+JSON.stringify(report))
    if(electron)electron.app.exit(report.passed?0:1)
    else process.exitCode=report.passed?0:1
  }
}
void main()
