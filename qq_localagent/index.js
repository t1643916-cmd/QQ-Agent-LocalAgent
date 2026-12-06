
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(SKILL_DIR, '../..');
const DATA_DIR = path.resolve(process.env.QQ_AGENT_DATA_DIR || path.join(APP_ROOT, 'data'));
const TASK_DIR = path.join(DATA_DIR, 'localagent_tasks');
const TASK_DB = path.join(TASK_DIR, 'tasks.json');
const AUDIT_LOG = path.join(TASK_DIR, 'audit.jsonl');
const DEFAULTS = { ownerId:'', workspace:'localagent_workspace', maxFileBytes:262144, maxResults:100, taskTimeoutMs:60000, maxConcurrentTasks:1 };
const tasks = new Map();
const running = new Set();
let apiRef = null;

function cfg() { return { ...DEFAULTS, ...(apiRef?.config?.() || {}) }; }
function safeInt(v, d, min, max) { const n=Number(v); return Number.isFinite(n)?Math.max(min,Math.min(max,Math.floor(n))):d; }
function identity(ctx) {
  const kind=String(ctx?.kind||'unknown');
  // QQ-Agent 0.4.0 orchestrator.js 构造工具 ctx 时明确传入 chatId、kind，
  // 但没有传入群消息 sender.user_id。私聊 chatId 就是对端 QQ 号；群聊 chatId 是群号。
  const chatId=String(ctx?.chatId??'');
  return {kind,chatId,actorId:kind==='private'?chatId:null,actorSource:kind==='private'?'private_chatId':'not_available_in_skill_context'};
}
function ownerOnly(ctx) {
  const c=cfg(), owner=String(c.ownerId||'').trim();
  const who=identity(ctx);
  if (!owner) return {code:'OWNER_NOT_CONFIGURED',message:'尚未配置主人 QQ 号，请先在技能设置中填写 ownerId。'};
  if (who.kind !== 'private') return {code:'PRIVATE_ONLY',message:'安全策略：本地电脑工具只允许主人私聊使用，群聊一律拒绝。'};
  if (!who.actorId || who.actorId !== owner) return {code:'NOT_OWNER',message:'无权限：当前私聊账号不是配置的主人。'};
  if (ctx?.workMode !== true) return {code:'WORK_MODE_REQUIRED',message:'当前是日常聊天模式。请主人在私聊中使用正确暗号启动工作模式。'};
  return null;
}
function workspaceRoot() {
  const name=String(cfg().workspace||'localagent_workspace').trim();
  if (!name || path.isAbsolute(name) || name.includes('..') || /[<>:"|?*]/.test(name)) throw new Error('workspace 必须是安全的相对目录名');
  const root=path.resolve(DATA_DIR,name);
  if (!root.startsWith(DATA_DIR + path.sep)) throw new Error('工作区路径越界');
  return root;
}
function resolveInWorkspace(rel='.') {
  const root=workspaceRoot();
  const p=path.resolve(root,String(rel||'.'));
  if (p!==root && !p.startsWith(root+path.sep)) throw new Error('路径越界：只能访问工作区内部');
  return {root,path:p,rel:path.relative(root,p)};
}
async function checkedPath(rel='.', {mustExist=false}={}) {
  const item=resolveInWorkspace(rel);
  const realRoot=await fs.realpath(item.root);
  let probe=item.path;
  while (true) {
    try {
      const realProbe=await fs.realpath(probe);
      const relToRoot=path.relative(realRoot,realProbe);
      if (relToRoot.startsWith('..'+path.sep) || relToRoot==='..' || path.isAbsolute(relToRoot)) {
        throw new Error('路径通过符号链接/目录联接越出工作区');
      }
      if (mustExist && probe===item.path) return {...item,path:realProbe};
      return {...item,path:item.path};
    } catch (e) {
      if (e?.code!=='ENOENT') throw e;
      const parent=path.dirname(probe);
      if (parent===probe) throw new Error('无法验证路径安全性');
      probe=parent;
    }
  }
}
function configuredProjects() {
  const raw=String(cfg().projectRoots||'');
  const rows=[];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed=line.trim(); if(!trimmed || trimmed.startsWith('#')) continue;
    const i=trimmed.indexOf('='); if(i<1) continue;
    const name=trimmed.slice(0,i).trim(), root=trimmed.slice(i+1).trim();
    if(!/^[a-zA-Z0-9_-]{1,32}$/.test(name) || !path.isAbsolute(root)) continue;
    rows.push({name,root:path.resolve(root)});
  }
  return rows;
}
async function projectRoot(name) {
  const key=String(name||'').trim();
  const item=configuredProjects().find(x=>x.name===key);
  if(!item) throw new Error(`项目别名未配置：${key||'(空)'}。请在技能设置 projectRoots 中配置 name=绝对路径，每行一个。`);
  const real=await fs.realpath(item.root);
  const st=await fs.stat(real); if(!st.isDirectory()) throw new Error('配置的项目根目录不是文件夹');
  return {name:item.name,root:real};
}
async function projectPath(project, rel='.', {mustExist=false}={}) {
  const base=await projectRoot(project);
  const target=path.resolve(base.root,String(rel||'.'));
  const relative=path.relative(base.root,target);
  if(relative==='..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)) throw new Error('路径越界：只能访问已授权项目目录内部');
  let probe=target;
  while(true) {
    try {
      const real=await fs.realpath(probe), r=path.relative(base.root,real);
      if(r==='..' || r.startsWith('..'+path.sep) || path.isAbsolute(r)) throw new Error('路径通过符号链接/目录联接越出项目目录');
      if(mustExist && probe===target) return { ...base,path:real,rel:path.relative(base.root,real).split(path.sep).join('/') };
      return { ...base,path:target,rel:relative.split(path.sep).join('/') };
    } catch(e) {
      if(e?.code!=='ENOENT') throw e;
      const parent=path.dirname(probe); if(parent===probe) throw new Error('无法验证项目路径安全性'); probe=parent;
    }
  }
}
function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function previewDiff(oldText,newText) {
  const a=oldText.split(/\r?\n/), b=newText.split(/\r?\n/);
  const out=['--- 原文件','+++ 修改后'];
  for(const line of a) out.push('- '+line);
  for(const line of b) out.push('+ '+line);
  return out.join('\n').slice(0,12000);
}
async function ensureDirs() {
  await fs.mkdir(workspaceRoot(),{recursive:true});
  await fs.mkdir(TASK_DIR,{recursive:true});
}
function result(v) { return {content:typeof v==='string'?v:JSON.stringify(v,null,2)}; }
function error(e) { return {content:`错误：${e?.message||e}`,isError:true}; }
async function audit(entry) {
  try {
    await ensureDirs();
    await fs.appendFile(AUDIT_LOG, JSON.stringify({time:new Date().toISOString(), ...entry})+'\n', {encoding:'utf8', flag:'a'});
  } catch (e) { apiRef?.log?.('LocalAgent 审计日志写入失败：%s', e?.message||e); }
}
async function readAudit(limit=50) {
  await ensureDirs();
  try {
    const raw=await fs.readFile(AUDIT_LOG,'utf8');
    return raw.split(/\r?\n/).filter(Boolean).slice(-safeInt(limit,50,1,200)).map(line=>{try{return JSON.parse(line)}catch{return {malformed:true}}});
  } catch(e) { if(e?.code==='ENOENT') return []; throw e; }
}
async function loadTasks() {
  await ensureDirs();
  try {
    const rows=JSON.parse(await fs.readFile(TASK_DB,'utf8'));
    for (const t of rows) if (t && t.id) tasks.set(t.id,t);
  } catch {}
}
async function saveTasks() {
  await ensureDirs();
  const rows=[...tasks.values()].slice(-300);
  const tmp=TASK_DB+'.tmp';
  await fs.writeFile(tmp,JSON.stringify(rows,null,2),'utf8');
  await fs.rename(tmp,TASK_DB);
}
function newId() { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`; }
async function runTemplate(task) {
  const {template,inputPath,outputPath}=task.args;
  const src=await checkedPath(inputPath||'',{mustExist:true});
  const out=outputPath?await checkedPath(outputPath):null;
  const raw=await fs.readFile(src.path);
  if(raw.length>safeInt(cfg().maxFileBytes,262144,1024,10485760)) throw new Error('输入文件超过大小限制');
  let output='';
  if(template==='text_stats') {
    const s=raw.toString('utf8');
    output=JSON.stringify({characters:[...s].length,lines:s.length? s.split(/\r?\n/).length:0,words:(s.trim().match(/\S+/g)||[]).length,bytes:raw.length},null,2);
  } else if(template==='json_format') {
    const obj=JSON.parse(raw.toString('utf8'));
    output=JSON.stringify(obj,null,2)+'\n';
  } else if(template==='csv_summary') {
    const lines=raw.toString('utf8').split(/\r?\n/).filter(Boolean);
    if(!lines.length) throw new Error('CSV 文件为空');
    const headers=lines[0].split(',');
    output=JSON.stringify({columns:headers,rowCount:Math.max(0,lines.length-1),preview:lines.slice(1,6).map(x=>x.split(','))},null,2);
  } else {
    throw new Error('不支持的数据处理模板。可用：text_stats、json_format、csv_summary');
  }
  if(out) {
    if (path.resolve(out.path)===path.resolve(src.path)) throw new Error('输出文件不能与输入文件相同');
    await fs.mkdir(path.dirname(out.path),{recursive:true});
    await fs.writeFile(out.path,output,{encoding:'utf8',flag:'wx'});
  }
  return {template,input:src.rel,output:out?.rel||null,result:output.slice(0,12000)};
}
async function executeTask(task) {
  task.status='running'; task.startedAt=new Date().toISOString(); await saveTasks();
  try {
    // 固定模板运算：此版不执行用户提供的任意 Python 源码。
    task.result=await runTemplate(task);
    task.status='completed';
  } catch(e) { task.status='failed'; task.error=String(e?.message||e).slice(0,1000); }
  task.finishedAt=new Date().toISOString();
  await saveTasks();
  running.delete(task.id);
  apiRef?.log?.('任务 %s：%s',task.id,task.status);
}
async function enqueue(args) {
  await loadTasks();
  const active=[...tasks.values()].filter(t=>['queued','running'].includes(t.status)).length;
  if(active>=safeInt(cfg().maxConcurrentTasks,1,1,3)) throw new Error('任务队列已达到并发上限，请稍后再试');
  const task={id:newId(),type:'python_template',status:'queued',createdAt:new Date().toISOString(),args};
  tasks.set(task.id,task); await saveTasks();
  setImmediate(()=>{ if(!running.has(task.id)){running.add(task.id); executeTask(task);} });
  return task;
}

export async function setup(api) {
  apiRef=api;
  await loadTasks();
  // 统一审计/权限门：在每个工具真正执行前验证身份，避免只依赖模型自觉拒绝。
  const register=(def)=>api.registerTool({
    ...def,
    async execute(ctx,args={}) {
      const started=Date.now();
      const denied=ownerOnly(ctx);
      const who=identity(ctx);
      if (denied) {
        await audit({event:'tool_call',tool:def.id,...who,allowed:false,reasonCode:denied.code,reason:denied.message,durationMs:Date.now()-started});
        return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      }
      try {
        const out=await def.execute(ctx,args);
        await audit({event:'tool_call',tool:def.id,...who,allowed:true,outcome:out?.isError?'error':'returned',durationMs:Date.now()-started});
        return out;
      } catch(e) {
        await audit({event:'tool_call',tool:def.id,...who,allowed:true,outcome:'threw',durationMs:Date.now()-started});
        throw e;
      }
    }
  });
  register({
    id:'status',name:'本地工作区状态',category:'utility',icon:'🖥️',
    description:'检查 LocalAgent 工作区、主人权限配置和任务队列状态。',
    parameters:{type:'object',properties:{},required:[]},
    async execute(ctx) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      try { await ensureDirs(); return result({workspace:workspaceRoot(),taskCount:tasks.size,running:[...running],ownerConfigured:!!cfg().ownerId}); } catch(e){return error(e);}
    }
  });
  register({
    id:'list_files',name:'列出工作区文件',category:'utility',icon:'📁',
    description:'列出工作区内文件和目录。path 为相对路径。',
    parameters:{type:'object',properties:{path:{type:'string',description:'相对目录，默认根目录'}},required:[]},
    async execute(ctx,args={}) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      try { const p=await checkedPath(args.path||'.'); await fs.mkdir(p.path,{recursive:true}); const safe=await checkedPath(args.path||'.',{mustExist:true}); const entries=await fs.readdir(safe.path,{withFileTypes:true}); return result(entries.slice(0,safeInt(cfg().maxResults,100,1,500)).map(e=>({name:e.name,type:e.isDirectory()?'directory':'file'}))); } catch(e){return error(e);}
    }
  });
  register({
    id:'read_text',name:'读取工作区文本',category:'utility',icon:'📄',
    description:'读取工作区内 UTF-8 文本文件，禁止访问工作区外路径。',
    parameters:{type:'object',properties:{path:{type:'string',description:'文件相对路径'}},required:['path']},
    async execute(ctx,args) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      try { const p=await checkedPath(args.path,{mustExist:true}); const st=await fs.stat(p.path); if(!st.isFile())throw new Error('目标不是文件'); if(st.size>safeInt(cfg().maxFileBytes,262144,1024,10485760))throw new Error('文件超过读取大小限制'); return result(await fs.readFile(p.path,'utf8')); } catch(e){return error(e);}
    }
  });
  register({
    id:'write_new_text',name:'新建工作区文本文件',category:'utility',icon:'📝',
    description:'在工作区新建 UTF-8 文本文件。目标已存在时拒绝，不覆盖。',
    parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content']},
    async execute(ctx,args) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      try { const p=await checkedPath(args.path); const data=String(args.content??''); if(Buffer.byteLength(data,'utf8')>safeInt(cfg().maxFileBytes,262144,1024,10485760))throw new Error('内容超过大小限制'); await fs.mkdir(path.dirname(p.path),{recursive:true}); await fs.writeFile(p.path,data,{encoding:'utf8',flag:'wx'}); return result({created:p.rel,bytes:Buffer.byteLength(data,'utf8')}); } catch(e){return error(e);}
    }
  });
  register({
    id:'run_data_template',name:'运行安全数据处理任务',category:'utility',icon:'🐍',
    description:'后台运行固定模板数据处理任务（由内置实现执行，不调用 Python 解释器，也不是任意代码执行）。支持 text_stats、json_format、csv_summary。必须指定工作区内 inputPath，可选 outputPath；返回 taskId。',
    parameters:{type:'object',properties:{template:{type:'string',enum:['text_stats','json_format','csv_summary']},inputPath:{type:'string'},outputPath:{type:'string'}},required:['template','inputPath']},
    async execute(ctx,args) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      try { const t=await enqueue({template:args.template,inputPath:args.inputPath,outputPath:args.outputPath||''}); return result({taskId:t.id,status:t.status,message:'任务已加入后台队列。使用 task_status 查询结果。'}); } catch(e){return error(e);}
    }
  });
  register({
    id:'task_status',name:'查询后台任务',category:'utility',icon:'⏱️',
    description:'按 taskId 查询后台任务状态和结果。',
    parameters:{type:'object',properties:{taskId:{type:'string'}},required:['taskId']},
    async execute(ctx,args) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      try { await loadTasks(); const t=tasks.get(String(args.taskId)); if(!t)return error('任务不存在'); return result(t); } catch(e){return error(e);}
    }
  });
  register({
    id:'list_tasks',name:'列出最近后台任务',category:'utility',icon:'📋',
    description:'列出最近的后台任务及状态。',
    parameters:{type:'object',properties:{limit:{type:'integer',minimum:1,maximum:30}},required:[]},
    async execute(ctx,args={}) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      try { await loadTasks(); return result([...tasks.values()].slice(-safeInt(args.limit,10,1,30)).reverse()); } catch(e){return error(e);}
    }
  });
  register({
    id:'run_safe_command',name:'运行有限环境检查命令',category:'utility',icon:'⌨️',
    description:'只允许执行固定版本检查命令：python_version、node_version、git_version。禁止传入命令字符串、参数或 shell 语法。',
    parameters:{type:'object',properties:{command:{type:'string',enum:['python_version','node_version','git_version']}},required:['command']},
    async execute(ctx,args) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      const map={python_version:['python',['--version']],node_version:['node',['--version']],git_version:['git',['--version']]};
      const spec=map[args.command]; if(!spec)return error('命令不在白名单内');
      return await new Promise(resolve=>{
        const child=spawn(spec[0],spec[1],{cwd:workspaceRoot(),windowsHide:true,shell:false,timeout:10000,env:{PATH:process.env.PATH||'',SYSTEMROOT:process.env.SYSTEMROOT||'',WINDIR:process.env.WINDIR||'',TEMP:process.env.TEMP||'',TMP:process.env.TMP||''}});
        let out=''; let done=false;
        const finish=v=>{if(done)return;done=true;resolve(v);};
        child.stdout.on('data',b=>{out+=b.toString(); if(out.length>4000)child.kill();});
        child.stderr.on('data',b=>{out+=b.toString(); if(out.length>4000)child.kill();});
        child.on('error',e=>finish(error(e)));
        child.on('close',(code)=>finish(result({command:args.command,exitCode:code,output:out.slice(0,4000)})));
      });
    }
  });

  register({
    id:'project_tree',name:'扫描代码项目结构',category:'utility',icon:'🗂️',
    description:'递归查看工作区项目目录结构。忽略 node_modules、.git、.venv、__pycache__ 等目录；只返回路径和类型，不读取文件内容。',
    parameters:{type:'object',properties:{path:{type:'string',description:'项目相对目录，默认工作区根目录'},maxDepth:{type:'integer',minimum:1,maximum:8}},required:[]},
    async execute(ctx,args={}) {
      try {
        const start=await checkedPath(args.path||'.',{mustExist:true});
        if(!(await fs.stat(start.path)).isDirectory()) throw new Error('目标不是目录');
        const ignored=new Set(['node_modules','.git','.venv','venv','__pycache__','.idea','.vscode','dist','build']);
        const maxDepth=safeInt(args.maxDepth,4,1,8), limit=safeInt(cfg().maxResults,100,1,500);
        const rows=[]; let truncated=false;
        async function walk(dir,depth) {
          if(depth>maxDepth || rows.length>=limit){truncated=true;return;}
          const entries=await fs.readdir(dir,{withFileTypes:true}); entries.sort((a,b)=>a.name.localeCompare(b.name));
          for(const e of entries) {
            if(rows.length>=limit){truncated=true;break;}
            if(e.name.startsWith('.') && e.name!=='.env.example') continue;
            if(e.isDirectory() && ignored.has(e.name)) continue;
            const full=path.join(dir,e.name), rel=path.relative(start.path,full).split(path.sep).join('/');
            rows.push({path:rel,type:e.isDirectory()?'directory':'file'});
            if(e.isDirectory()) await walk(full,depth+1);
          }
        }
        await walk(start.path,1); return result({root:start.rel,entries:rows,truncated});
      } catch(e){return error(e);}
    }
  });
  register({
    id:'search_code',name:'搜索项目代码',category:'utility',icon:'🔎',
    description:'在工作区项目文本文件中搜索普通文本，不执行代码。默认跳过依赖、版本控制和虚拟环境目录。',
    parameters:{type:'object',properties:{query:{type:'string'},path:{type:'string'},maxMatches:{type:'integer',minimum:1,maximum:100}},required:['query']},
    async execute(ctx,args={}) {
      try {
        const query=String(args.query||''); if(!query || query.length>200) throw new Error('搜索词不能为空且不能超过200字符');
        const root=await checkedPath(args.path||'.',{mustExist:true});
        const ignored=new Set(['node_modules','.git','.venv','venv','__pycache__','dist','build']);
        const allowed=new Set(['.js','.mjs','.cjs','.ts','.tsx','.jsx','.py','.json','.md','.txt','.html','.css','.yml','.yaml','.toml','.ps1','.bat','.sh']);
        const matches=[]; const max=safeInt(args.maxMatches,50,1,100); let scanned=0;
        async function walk(dir) {
          if(matches.length>=max || scanned>=1000) return;
          for(const e of await fs.readdir(dir,{withFileTypes:true})) {
            if(matches.length>=max || scanned>=1000) break;
            if(e.isDirectory()){if(!ignored.has(e.name)) await walk(path.join(dir,e.name));continue;}
            if(!e.isFile() || !allowed.has(path.extname(e.name).toLowerCase())) continue;
            scanned++; const full=path.join(dir,e.name), st=await fs.stat(full);
            if(st.size>safeInt(cfg().maxFileBytes,1048576,1024,10485760)) continue;
            const lines=(await fs.readFile(full,'utf8')).split(/\r?\n/);
            for(let i=0;i<lines.length;i++) if(lines[i].toLowerCase().includes(query.toLowerCase())) {
              matches.push({path:path.relative(root.path,full).split(path.sep).join('/'),line:i+1,text:lines[i].slice(0,300)}); if(matches.length>=max) break;
            }
          }
        }
        if(!(await fs.stat(root.path)).isDirectory()) throw new Error('搜索起点不是目录');
        await walk(root.path); return result({query,scannedFiles:scanned,matches,truncated:matches.length>=max||scanned>=1000});
      } catch(e){return error(e);}
    }
  });
  register({
    id:'create_code_file',name:'创建代码文件',category:'utility',icon:'🧩',
    description:'在工作区项目内创建新的代码或配置文件。只允许新建，文件已存在时拒绝，不覆盖任何已有文件。',
    parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content']},
    async execute(ctx,args) {
      try {
        const p=await checkedPath(args.path||''), ext=path.extname(p.path).toLowerCase();
        const allowed=new Set(['.js','.mjs','.cjs','.ts','.tsx','.jsx','.py','.json','.md','.txt','.html','.css','.yml','.yaml','.toml','.ps1','.bat','.sh']);
        if(!allowed.has(ext)) throw new Error('不支持的代码/文本文件扩展名');
        const data=String(args.content??''); if(Buffer.byteLength(data,'utf8')>safeInt(cfg().maxFileBytes,1048576,1024,10485760)) throw new Error('文件内容超过大小限制');
        await fs.mkdir(path.dirname(p.path),{recursive:true}); await fs.writeFile(p.path,data,{encoding:'utf8',flag:'wx'});
        return result({created:p.rel,bytes:Buffer.byteLength(data,'utf8'),overwrote:false});
      } catch(e){return error(e);}
    }
  });
  register({
    id:'check_code_syntax',name:'检查代码语法',category:'utility',icon:'🧪',
    description:'只进行语法检查，不执行程序。支持 Node.js --check 和 Python py_compile；Python 检查可能生成 __pycache__ 字节码缓存。',
    parameters:{type:'object',properties:{path:{type:'string'},language:{type:'string',enum:['javascript','python']}},required:['path','language']},
    async execute(ctx,args) {
      try {
        const p=await checkedPath(args.path||'',{mustExist:true}), st=await fs.stat(p.path);
        if(!st.isFile()) throw new Error('目标不是文件');
        if(st.size>safeInt(cfg().maxFileBytes,1048576,1024,10485760)) throw new Error('文件超过语法检查大小限制');
        const lang=args.language;
        if(lang==='javascript' && !['.js','.mjs','.cjs'].includes(path.extname(p.path).toLowerCase())) throw new Error('JavaScript 检查仅支持 .js/.mjs/.cjs');
        if(lang==='python' && path.extname(p.path).toLowerCase()!=='.py') throw new Error('Python 检查仅支持 .py');
        const spec=lang==='javascript'?['node',['--check',p.path]]:['python',['-m','py_compile',p.path]];
        return await new Promise(resolve=>{
          const child=spawn(spec[0],spec[1],{cwd:workspaceRoot(),windowsHide:true,shell:false,timeout:15000,env:{PATH:process.env.PATH||'',SYSTEMROOT:process.env.SYSTEMROOT||'',WINDIR:process.env.WINDIR||'',TEMP:process.env.TEMP||'',TMP:process.env.TMP||''}});
          let output='',done=false; const finish=v=>{if(done)return;done=true;resolve(v);};
          child.stdout.on('data',b=>{output+=b.toString();if(output.length>4000)child.kill();});
          child.stderr.on('data',b=>{output+=b.toString();if(output.length>4000)child.kill();});
          child.on('error',e=>finish(error(e)));
          child.on('close',code=>finish(result({path:p.rel,language:lang,exitCode:code,syntaxOk:code===0,output:output.slice(0,4000),executedProgram:false})));
        });
      } catch(e){return error(e);}
    }
  });

  register({
    id:'permission_probe',name:'权限诊断探针',category:'utility',icon:'🔎',
    description:'仅用于诊断当前调用者的 LocalAgent 权限。无文件读写、无命令执行、无系统修改。请在需要验证权限时直接调用此工具。',
    parameters:{type:'object',properties:{},required:[]},
    async execute(ctx) {
      // 能执行到这里意味着外层统一权限门已放行；这里只回报身份信息，不自行判权。
      const who=identity(ctx);
      return result({code:'OWNER_ALLOWED',kind:who.kind,actorId:who.actorId,actorSource:who.actorSource,sideEffects:false});
    }
  });
  register({
    id:'audit_log',name:'查看本地工具审计记录',category:'utility',icon:'🛡️',
    description:'查看最近的本地工具调用审计记录。只包含时间、工具名、调用者 QQ 号、权限结果和耗时，不记录文件内容或工具参数。',
    parameters:{type:'object',properties:{limit:{type:'integer',minimum:1,maximum:200}},required:[]},
    async execute(ctx,args={}) {
      const denied=ownerOnly(ctx); if(denied)return {content:JSON.stringify({ok:false,code:denied.code,message:denied.message}),isError:true};
      try { return result(await readAudit(args.limit||50)); } catch(e) { return error(e); }
    }
  });
  register({
    id:'list_projects',name:'列出已授权项目',category:'utility',icon:'📁',
    description:'列出主人在技能设置中预先配置的项目目录别名。不会扫描未授权目录。',
    parameters:{type:'object',properties:{},required:[]},
    async execute(){ return result(configuredProjects().map(x=>({name:x.name,configuredPath:x.root}))); }
  });
  register({
    id:'project_tree_in_project',name:'扫描指定项目结构',category:'utility',icon:'🗂️',
    description:'扫描已授权项目目录结构；必须使用 list_projects 返回的项目别名。',
    parameters:{type:'object',properties:{project:{type:'string'},path:{type:'string'},maxDepth:{type:'integer',minimum:1,maximum:8}},required:['project']},
    async execute(ctx,args={}){
      const start=await projectPath(args.project,args.path||'.',{mustExist:true});
      if(!(await fs.stat(start.path)).isDirectory()) throw new Error('目标不是目录');
      const ignored=new Set(['node_modules','.git','.venv','venv','__pycache__','.idea','.vscode','dist','build']);
      const maxDepth=safeInt(args.maxDepth,5,1,8), limit=safeInt(cfg().maxResults,100,1,500), rows=[]; let truncated=false;
      async function walk(dir,depth){ if(depth>maxDepth||rows.length>=limit){truncated=true;return;} const es=await fs.readdir(dir,{withFileTypes:true}); es.sort((a,b)=>a.name.localeCompare(b.name)); for(const e of es){if(rows.length>=limit){truncated=true;break;} if(e.name.startsWith('.')&&e.name!=='.env.example')continue; if(e.isDirectory()&&ignored.has(e.name))continue; const full=path.join(dir,e.name), rel=path.relative(start.path,full).split(path.sep).join('/'); rows.push({path:rel,type:e.isDirectory()?'directory':'file'}); if(e.isDirectory())await walk(full,depth+1);}}
      await walk(start.path,1); return result({project:start.name,root:start.root,subpath:start.rel,entries:rows,truncated});
    }
  });
  register({
    id:'read_project_file',name:'读取指定项目文件',category:'utility',icon:'📄',
    description:'读取已授权项目中的文本文件；限制大小并拒绝明显二进制内容。',
    parameters:{type:'object',properties:{project:{type:'string'},path:{type:'string'}},required:['project','path']},
    async execute(ctx,args={}){ const p=await projectPath(args.project,args.path,{mustExist:true}); const st=await fs.stat(p.path); if(!st.isFile())throw new Error('目标不是文件'); if(st.size>safeInt(cfg().maxFileBytes,1048576,1024,10485760))throw new Error('文件超过读取大小限制'); const b=await fs.readFile(p.path); if(b.includes(0))throw new Error('疑似二进制文件，拒绝按文本读取'); return result({project:p.name,path:p.rel,bytes:b.length,content:b.toString('utf8')}); }
  });
  register({
    id:'search_project_code',name:'搜索指定项目代码',category:'utility',icon:'🔎',
    description:'在已授权项目中搜索普通文本；跳过依赖、构建产物和隐藏目录。',
    parameters:{type:'object',properties:{project:{type:'string'},query:{type:'string'},path:{type:'string'},maxMatches:{type:'integer',minimum:1,maximum:100}},required:['project','query']},
    async execute(ctx,args={}){ const q=String(args.query||''); if(!q||q.length>200)throw new Error('搜索词不能为空且不超过200字符'); const root=await projectPath(args.project,args.path||'.',{mustExist:true}); if(!(await fs.stat(root.path)).isDirectory())throw new Error('搜索起点不是目录'); const ignored=new Set(['node_modules','.git','.venv','venv','__pycache__','dist','build']); const allowed=new Set(['.js','.mjs','.cjs','.ts','.tsx','.jsx','.py','.json','.md','.txt','.html','.css','.yml','.yaml','.toml','.ps1','.bat','.sh']); const matches=[]; let scanned=0; const max=safeInt(args.maxMatches,50,1,100);
      async function walk(dir){if(matches.length>=max||scanned>=2000)return; for(const e of await fs.readdir(dir,{withFileTypes:true})){if(matches.length>=max||scanned>=2000)break; if(e.name.startsWith('.'))continue; const full=path.join(dir,e.name); if(e.isDirectory()){if(!ignored.has(e.name))await walk(full);continue;} if(!e.isFile()||!allowed.has(path.extname(e.name).toLowerCase()))continue; const st=await fs.stat(full); if(st.size>safeInt(cfg().maxFileBytes,1048576,1024,10485760))continue; scanned++; const lines=(await fs.readFile(full,'utf8')).split(/\r?\n/); for(let i=0;i<lines.length;i++)if(lines[i].toLowerCase().includes(q.toLowerCase())){matches.push({path:path.relative(root.path,full).split(path.sep).join('/'),line:i+1,text:lines[i].slice(0,300)});if(matches.length>=max)break;}}}
      await walk(root.path); return result({project:root.name,query:q,scannedFiles:scanned,matches,truncated:matches.length>=max||scanned>=2000}); }
  });
  register({
    id:'propose_project_edit',name:'提出项目代码修改方案',category:'utility',icon:'📝',
    description:'对指定文件做唯一精确文本替换，只生成待审批提案并展示差异，不会修改原文件。oldText 必须在文件中恰好出现一次。',
    parameters:{type:'object',properties:{project:{type:'string'},path:{type:'string'},oldText:{type:'string'},newText:{type:'string'},reason:{type:'string'}},required:['project','path','oldText','newText','reason']},
    async execute(ctx,args={}){ const p=await projectPath(args.project,args.path,{mustExist:true}); const st=await fs.stat(p.path); if(!st.isFile())throw new Error('目标不是文件'); if(st.size>safeInt(cfg().maxFileBytes,1048576,1024,10485760))throw new Error('文件超过修改大小限制'); const before=await fs.readFile(p.path,'utf8'), oldText=String(args.oldText), newText=String(args.newText); if(!oldText||oldText.length>50000||newText.length>100000)throw new Error('替换文本为空或超过限制'); const first=before.indexOf(oldText); if(first<0)throw new Error('原文未找到，文件未修改'); if(before.indexOf(oldText,first+oldText.length)>=0)throw new Error('原文出现多次，拒绝模糊修改；请提供更精确上下文'); const after=before.slice(0,first)+newText+before.slice(first+oldText.length); const id=newId(), proposal={id,project:p.name,path:p.rel,absolutePath:p.path,reason:String(args.reason).slice(0,500),createdAt:new Date().toISOString(),status:'pending',beforeHash:sha256(before),afterHash:sha256(after),before,after}; await ensureDirs(); await fs.writeFile(path.join(TASK_DIR,`edit-${id}.json`),JSON.stringify(proposal,null,2),{flag:'wx'}); return result({proposalId:id,status:'pending_approval',project:p.name,path:p.rel,reason:proposal.reason,preview:previewDiff(oldText,newText),confirmationInstruction:`主人检查差异后，明确回复“确认修改 ${id}”。在确认前不要调用 apply_project_edit。`}); }
  });
  register({
    id:'apply_project_edit',name:'应用已确认的项目修改',category:'utility',icon:'🛡️',
    description:'应用待审批提案。必须由主人明确确认后调用，并提供 proposalId 与 confirmText=APPLY:<proposalId>。会先备份原文件，并验证文件未被他人改动。',
    parameters:{type:'object',properties:{proposalId:{type:'string'},confirmText:{type:'string'}},required:['proposalId','confirmText']},
    async execute(ctx,args={}){ const id=String(args.proposalId||''); if(!/^[a-z0-9-]{8,80}$/i.test(id))throw new Error('提案编号格式无效'); if(String(args.confirmText||'')!==`APPLY:${id}`)throw new Error('确认口令不匹配；文件未修改'); const file=path.join(TASK_DIR,`edit-${id}.json`); const p=JSON.parse(await fs.readFile(file,'utf8')); if(p.status!=='pending')throw new Error('提案已处理或不可用'); const target=await projectPath(p.project,p.path,{mustExist:true}); if(path.resolve(target.path)!==path.resolve(p.absolutePath))throw new Error('提案路径与当前授权目录不一致'); const current=await fs.readFile(target.path,'utf8'); if(sha256(current)!==p.beforeHash)throw new Error('原文件已发生变化；为防止覆盖新内容，拒绝应用，请重新生成提案'); const backup=`${target.path}.localagent-backup-${id}`; await fs.copyFile(target.path,backup,fs.constants.COPYFILE_EXCL); const temp=`${target.path}.localagent-tmp-${id}`; try { await fs.writeFile(temp,p.after,{encoding:'utf8',flag:'wx'}); await fs.rename(temp,target.path); } catch(e){ try{await fs.unlink(temp)}catch{}; throw e; } p.status='applied'; p.appliedAt=new Date().toISOString(); p.backupPath=backup; await fs.writeFile(file,JSON.stringify(p,null,2),'utf8'); return result({applied:true,project:p.project,path:p.path,backup,proposalId:id}); }
  });

  api.log('LocalAgent 0.6.0 Project Coding Agent 已注册；仅访问预先配置项目目录，修改需提案及主人确认。');
}
