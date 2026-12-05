"use strict";
const fs = require("node:fs/promises"), path = require("node:path"), esbuild = require("esbuild");
async function main() {
  const root=path.resolve(__dirname,".."), source=path.join(root,"android/app/src/main/agent"), output=path.join(root,"android/app/build/generated/androidAssets/agent");
  await fs.mkdir(output,{recursive:true});
  await esbuild.build({entryPoints:[path.join(source,"agent.js")],outfile:path.join(output,"agent.js"),bundle:true,platform:"browser",format:"iife",target:"chrome89",legalComments:"eof",minify:true});
  for(const name of ["index.html","agent.css"])await fs.copyFile(path.join(source,name),path.join(output,name));
  const assistant=path.join(output,"../assistant");await fs.mkdir(assistant,{recursive:true});
  await esbuild.build({entryPoints:[path.join(source,"assistant.js")],outfile:path.join(assistant,"assistant.js"),bundle:true,platform:"browser",format:"iife",target:"chrome89",legalComments:"eof",minify:true});
  await fs.copyFile(path.join(source,"assistant.html"),path.join(assistant,"index.html"));await fs.copyFile(path.join(source,"assistant.css"),path.join(assistant,"assistant.css"));
  const schedules=path.join(output,"../schedules");await fs.mkdir(schedules,{recursive:true});
  await esbuild.build({entryPoints:[path.join(source,"schedules.js")],outfile:path.join(schedules,"schedules.js"),bundle:true,platform:"browser",format:"iife",target:"chrome89",legalComments:"eof",minify:true});
  const desktopHtml=await fs.readFile(path.join(root,"src/renderer/index.html"),"utf8");
  const fragment=desktopHtml.match(/<dialog id="schedulesDialog"[\s\S]*?<\/dialog>/)?.[0];if(!fragment)throw Error("缺少共用定时任务界面");
  await fs.writeFile(path.join(schedules,"index.html"),'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="base.css"><link rel="stylesheet" href="schedules.css"></head><body>'+fragment.replace(/<dialog[^>]+>/,'<main id="schedulesDialog">').replace('</dialog>','</main>')+'<script src="schedules.js"></script></body></html>');
  await fs.copyFile(path.join(root,"src/renderer/schedules.css"),path.join(schedules,"schedules.css"));
  await fs.writeFile(path.join(schedules,"base.css"),'*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:#f5f8f6;color:#173c31;font:16px system-ui,sans-serif}input,select,textarea,button{font:inherit;border:1px solid #cbd9d2;border-radius:10px;padding:11px;background:#fff;color:inherit}button{cursor:pointer}button:disabled{opacity:.5}.primaryButton{background:#285e4c;color:white}.modalHeader{display:flex;justify-content:space-between;align-items:center}.modalHeader h2{margin:0}.eyebrow,.modalIntro{color:#577268;font-size:14px}.eyebrow{margin:0 0 5px}.closeButton{font-size:22px}.inlineStatus{white-space:pre-wrap}');
  const {WorkbenchAssistantService}=require("../src/main/workbench-assistant-service.cjs");
  const tools=new WorkbenchAssistantService({roomStore:{dataRoot:""},actions:{}}).tools({}).map(({name,description,parameters})=>({name,description,parameters}));
  await fs.writeFile(path.join(assistant,"tools.json"),JSON.stringify(tools));
  const {ROOM_MODULE_CATALOG}=require("../src/main/room-module-catalog.cjs");
  const moduleDirectories=await fs.readdir(path.join(root,"android/app/build/generated/androidAssets/android-modules"));
  const modules=ROOM_MODULE_CATALOG.filter(m=>moduleDirectories.includes(m.id)).map(m=>({id:m.id,name:m.name,description:m.description,version:m.packageVersion,requires:m.requires,assets:m.assets.map(a=>({url:`/_modules/${m.id}/${a.publicName}`,type:a.type,global:a.global||null}))}));
  await fs.writeFile(path.join(output,"module-api.json"),JSON.stringify(modules));
  // The runtime is now shipped in the APK; register every bundled package license.
  const result=await esbuild.build({entryPoints:[path.join(source,"agent.js"),path.join(source,"assistant.js")],outdir:"unused",bundle:true,platform:"browser",format:"iife",target:"chrome89",write:false,metafile:true,logLevel:"silent"});
  const packages=new Set();for(const file of Object.keys(result.metafile.inputs)){const match=file.replaceAll("\\","/").match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);if(match)packages.add(match[1]);}
  const compliance=path.join(output,"../compliance/agent");await fs.mkdir(compliance,{recursive:true});
  const index=[];
  for(const name of packages){const dir=path.join(root,"node_modules",name),metadata=JSON.parse(await fs.readFile(path.join(dir,"package.json"),"utf8"));
    const registered=path.join(root,"resources/compliance/licenses/npm",name,metadata.version);
    async function find(dir,archive=false){let items;try{items=await fs.readdir(dir,{withFileTypes:true});}catch{return null;}for(const entry of items){if(entry.isFile()&&/(?:^|[-_.])(licen[cs]e|copying)([-_.]|$)/i.test(entry.name))return path.join(dir,entry.name);}if(archive)for(const entry of items){if(entry.isDirectory()&&entry.name!=="node_modules"){const result=await find(path.join(dir,entry.name),true);if(result)return result;}}return null;}
    const license=await find(registered,true)||await find(dir);if(!license)throw Error(`Agent 缺少许可证：${name}`);
    const filename=name.replaceAll("/","_")+"-LICENSE.txt";await fs.copyFile(license,path.join(compliance,filename));index.push({name,version:metadata.version,license:metadata.license,file:filename});
  }await fs.writeFile(path.join(compliance,"index.json"),JSON.stringify(index,null,2));console.log(`ANDROID_AGENT_OK ${packages.size} licensed packages`);
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});module.exports={main};
