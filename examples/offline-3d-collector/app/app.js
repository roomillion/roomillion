(function(root,factory){"use strict";if(typeof module==="object"&&module.exports)module.exports=factory();else root.CrystalGame=factory();})(typeof globalThis==="object"?globalThis:this,function(){
  "use strict";
  const clone=value=>JSON.parse(JSON.stringify(value));
  const defaults=difficulty=>({sound:true,motion:true,quality:"auto",difficulty});
  const stats=()=>({started:0,wins:0,losses:0,abandoned:0,bestSeconds:null});
  const signature=definition=>JSON.stringify(["layout-v2",definition.seed,definition.genre,definition.player,definition.level]);
  function settings(input, prior){
    if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some(k=>!["sound","motion","quality","difficulty"].includes(k)))throw Error("游戏设置含未知项目");
    const result={...prior,...input};
    if(typeof result.sound!=="boolean"||typeof result.motion!=="boolean"||!["auto","low","high"].includes(result.quality)||!["easy","normal","hard"].includes(result.difficulty))throw Error("游戏设置无效");
    return result;
  }
  function create({storage,definition,now=()=>new Date().toISOString(),id=()=>crypto.randomUUID().replaceAll("-","")}){
    let data={version:1,signature:signature(definition),settings:defaults(definition.difficulty),stats:stats(),history:[],current:null},queue=Promise.resolve(),savingError="";
    const serial=fn=>{const result=queue.then(fn);queue=result.catch(()=>{});return result;};
    async function write(next){try{await storage.set("crystal-game-v1",clone(next));savingError="";}catch(error){savingError=error.message;throw error;}}
    const mutate=fn=>serial(async()=>{const next=clone(data),result=fn(next);await write(next);data=next;return result===undefined?api.snapshot():clone(result);});
    const active=state=>state.current&&["running","paused"].includes(state.current.status);
    function archive(next,status,reason=""){
      const game=next.current;if(!game)return;
      game.status=status;game.reason=reason;game.finishedAt=now();
      if(status==="won"){next.stats.wins++;next.stats.bestSeconds=next.stats.bestSeconds===null?game.elapsed:Math.min(next.stats.bestSeconds,game.elapsed);}
      else if(status==="lost")next.stats.losses++;else if(status==="abandoned")next.stats.abandoned++;
      next.history.unshift(clone(game));next.history=next.history.slice(0,20);
    }
    const api={
      async init(){const raw=await storage.get("crystal-game-v1");if(raw){
        if(raw.version!==1||!raw.stats||!Array.isArray(raw.history)||raw.history.length>20)throw Error("游戏存档格式无效，请先备份房间数据后再重置记录");
        raw.settings=settings(raw.settings,defaults(definition.difficulty));
        for(const key of ["started","wins","losses","abandoned"])if(!Number.isSafeInteger(raw.stats[key])||raw.stats[key]<0)throw Error("游戏统计存档无效");
        if(raw.current){const game=raw.current;
          if(!["running","paused","won","lost","abandoned"].includes(game.status)||!Number.isFinite(game.elapsed)||game.elapsed<0||!Number.isFinite(game.limit)||game.limit<=0||!Array.isArray(game.collected)||new Set(game.collected).size!==game.collected.length||game.collected.some(n=>!Number.isInteger(n)||n<0||(raw.signature===signature(definition)&&n>=definition.level.collectibleCount))||!game.position||["x","y","z"].some(k=>!Number.isFinite(game.position[k])))throw Error("游戏进度存档无效");
        }
        data=clone(raw);
        if(data.signature!==signature(definition)){if(active(data))archive(data,"abandoned","关卡已更新，旧进度无法套用");data.current=null;data.signature=signature(definition);}
        if(active(data)){data.current.status="paused";data.current.reason="已恢复上次进度";}
        await write(data);
      }return api;},
      snapshot:()=>({...clone(data),savingError}),
      live:()=>({current:clone(data.current),settings:{...data.settings},savingError}),
      flush:()=>serial(()=>write(data)),
      configure:input=>mutate(next=>{next.settings=settings(input,next.settings);}),
      start:(position,restart=false)=>mutate(next=>{
        if(active(next)){if(!restart)throw Error("已有未完成挑战，请继续或明确重新开始");archive(next,"abandoned","重新开始");}
        const factor={easy:1.5,normal:1,hard:.75}[next.settings.difficulty];
        next.current={id:id(),status:"running",startedAt:now(),elapsed:0,limit:Math.round(definition.level.timeLimitSeconds*factor),difficulty:next.settings.difficulty,position:clone(position),collected:[],reason:""};next.stats.started++;
      }),
      pause:reason=>serial(async()=>{if(data.current?.status==="running"){data.current.status="paused";data.current.reason=reason||"手动暂停";}await write(data);return api.snapshot();}),
      resume:()=>mutate(next=>{if(next.current?.status!=="paused")throw Error("没有暂停中的挑战");next.current.status="running";next.current.reason="";}),
      progress({elapsed,position,collected}){const game=data.current;if(game?.status!=="running")return;
        if(!Number.isFinite(elapsed)||elapsed<game.elapsed||!position||["x","y","z"].some(k=>!Number.isFinite(position[k]))||!Array.isArray(collected)||collected.some(n=>!Number.isInteger(n)||n<0||n>=definition.level.collectibleCount))throw Error("游戏进度无效");
        game.elapsed=Math.min(game.limit,elapsed);game.position=clone(position);game.collected=[...new Set(collected)];
      },
      finish:won=>mutate(next=>{if(!active(next))return;if(won&&next.current.collected.length!==definition.level.collectibleCount)throw Error("尚未收集全部晶体");archive(next,won?"won":"lost");}),
      clearRecords:()=>mutate(next=>{next.history=[];next.stats=stats();if(active(next))next.stats.started=1;}),
      async settled(){await queue;}
    };return api;
  }
  return {create,settings,signature};
});

(() => {
  "use strict";
  const definition=window.GAME_DEFINITION,$=id=>document.getElementById(id);
  let pauseRequest="",frameTimer=false,autoSaving=false,model,running=false,finishing=false,command=false,agentMoving=false,jumpRequested=false,needsRender=true,frameId=0,saveTime=0,last=performance.now(),flushPromise=Promise.resolve();
  const showError=error=>{const text=String(error?.message||error).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,"");$("message").textContent=text;$("settingsStatus").textContent=text;};
  async function boot(){
    if(!window.THREE||!window.RAPIER||!window.ZhibianInput||!window.ZhibianAudio||!window.ZhibianGameAssets)throw Error("内置 3D 模块未完整加载");
    await window.RAPIER.init();
    const THREE=window.THREE,RAPIER=window.RAPIER,assets=window.ZhibianGameAssets;
    const viewport=$("viewport"),overlay=$("overlay");document.title=definition.name;$("title").textContent=definition.name;$("description").textContent=definition.description;$("instructions").textContent=definition.instructions;
    $("genre").textContent=({collector:"收集挑战",maze:"3D 迷宫",runner:"障碍跑酷"})[definition.genre];
    const info=await room.getInfo(),persistent=info.grantedPermissions?.database==="private",memory=new Map();
    const storage=persistent?room.storage:{get:async key=>memory.get(key),set:async(key,value)=>memory.set(key,value)};
    model=await CrystalGame.create({storage,definition}).init();
    $("storageNotice").textContent=persistent?"进度自动保存在本房间，重开后可继续。切换窗口会自动暂停。":"当前房间未授权保存，关闭后进度和成绩不会保留。";
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(definition.palette.background);
    scene.fog = new THREE.Fog(definition.palette.background, 22, 70);
    const camera = new THREE.PerspectiveCamera(58, 1, 0.1, 120);
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2)); renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap; renderer.outputColorSpace = THREE.SRGBColorSpace; viewport.appendChild(renderer.domElement);
    scene.add(new THREE.HemisphereLight(0xdff8ff, 0x30402f, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 2.4); sun.position.set(9, 18, 7); sun.castShadow = true; sun.shadow.mapSize.set(1024, 1024); sun.shadow.camera.left = sun.shadow.camera.bottom = -32; sun.shadow.camera.right = sun.shadow.camera.top = 32; scene.add(sun);
    let input = window.ZhibianInput.create(window); const audio = window.ZhibianAudio.create();
    const world = new RAPIER.World({ x: 0, y: -18, z: 0 }); world.timestep = 1 / 60;
    const arenaX = definition.genre === "runner" ? 12 : definition.level.size;
    const arenaZ = definition.genre === "runner" ? definition.level.size * 2 : definition.level.size;
    const start = { x: 0, y: 1.1, z: definition.genre === "runner" ? arenaZ / 2 - 3 : arenaZ / 2 - 3.5 };
    const ground = new THREE.Mesh(new THREE.BoxGeometry(arenaX, .3, arenaZ), assets.material(definition.palette.ground)); ground.position.y = -.15; ground.receiveShadow = true; scene.add(ground);
    const groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -.15, 0)); world.createCollider(RAPIER.ColliderDesc.cuboid(arenaX / 2, .15, arenaZ / 2).setFriction(1), groundBody);
    const blocked=[];
    function staticBox(x, y, z, w, h, d, color = definition.palette.obstacle, track = false) { const mesh = assets.obstacle(w, h, d, color); mesh.position.set(x, y, z); scene.add(mesh); const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(x, y, z)); world.createCollider(RAPIER.ColliderDesc.cuboid(w/2,h/2,d/2).setFriction(.8), body); if(track)blocked.push({x,z,r:Math.hypot(w,d)/2,width:w,depth:d,height:h}); return mesh; }
    staticBox(-arenaX/2-.35,1.2,0,.7,2.4,arenaZ+1); staticBox(arenaX/2+.35,1.2,0,.7,2.4,arenaZ+1); staticBox(0,1.2,-arenaZ/2-.35,arenaX+1,2.4,.7); staticBox(0,1.2,arenaZ/2+.35,arenaX+1,2.4,.7);
    let seed = 2166136261; for (const char of definition.seed) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619); const random = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
    const safePosition = (margin = 2, fixedZ = null) => { for (let attempt=0; attempt<80; attempt++) { const x=(random()-.5)*(arenaX-margin*2), z=fixedZ ?? (random()-.5)*(arenaZ-margin*2); if (Math.hypot(x-start.x,z-start.z)>4 && blocked.every((item)=>Math.hypot(x-item.x,z-item.z)>item.r+1.2)) return {x,z}; } for(let z=-arenaZ/2+margin;z<=arenaZ/2-margin;z+=1.5){for(let x=-arenaX/2+margin;x<=arenaX/2-margin;x+=1.5){const zz=fixedZ??z;if(Math.hypot(x-start.x,zz-start.z)>4&&blocked.every(item=>Math.hypot(x-item.x,zz-item.z)>item.r+1.2))return {x,z:zz};}}return null; };
    for (let i=0;i<definition.level.obstacleCount;i++) { let p; if (definition.genre === "maze") { const columns=Math.max(3,Math.floor(arenaX/5)); p={x:((i%columns)/(columns-1)-.5)*(arenaX-5),z:(Math.floor(i/columns)%5/4-.5)*(arenaZ-7)}; } else p=safePosition(2.5); if(!p)continue; const w=definition.genre === "maze" ? 3.6 : 1.3+random()*2.5, d=definition.genre === "maze" ? .65 : 1.3+random()*2.5, h=1+random()*2.2; staticBox(p.x,h/2,p.z,w,h,d,definition.palette.obstacle,true); }
    const playerMesh = assets.player(definition.palette.primary); scene.add(playerMesh);
    const playerBody = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(start.x,start.y,start.z).lockRotations().setLinearDamping(1.8).setCcdEnabled(true)); world.createCollider(RAPIER.ColliderDesc.ball(.55).setFriction(.25).setRestitution(0), playerBody);
    const collectibles=[]; for(let i=0;i<definition.level.collectibleCount;i++){const runnerZ=definition.genre==="runner"?arenaZ/2-7-(i/(Math.max(1,definition.level.collectibleCount-1)))*(arenaZ-14):null;const p=safePosition(2,runnerZ); if(!p)throw Error("关卡没有足够空间放置晶体，请降低障碍数量后重试"); const mesh=assets.collectible(definition.palette.accent); mesh.position.set(p.x,.85,p.z); scene.add(mesh); collectibles.push({mesh,collected:false,phase:random()*Math.PI*2});blocked.push({x:p.x,z:p.z,r:.1});}
    function resetInput(){input.dispose();input=window.ZhibianInput.create(window);jumpRequested=false;}
    function tone(kind){if(model.snapshot().settings.sound)void audio.tone(kind).catch(()=>{});}
    function applyQuality(){const quality=model.snapshot().settings.quality;renderer.setPixelRatio(quality==="low"?1:Math.min(devicePixelRatio||1,quality==="high"?2:1.5));renderer.shadowMap.enabled=quality!=="low";resize();}
    function syncWorld(){const current=model.snapshot().current,position=current?.position||start;playerBody.setTranslation(position,true);playerBody.setLinvel({x:0,y:0,z:0},true);playerMesh.position.set(position.x,position.y,position.z);for(const [index,item] of collectibles.entries()){item.collected=current?.collected.includes(index)||false;item.mesh.visible=!item.collected;}needsRender=true;}
    function refresh(){const state=model.snapshot(),current=state.current,status=current?.status||"ready",count=current?.collected.length||0;
      $("score").textContent=`${count} / ${collectibles.length}`;$("time").textContent=String(Math.ceil(Math.max(0,(current?.limit||definition.level.timeLimitSeconds)-(current?.elapsed||0))));
      overlay.hidden=running;$("pause").disabled=!running;$("settingsButton").disabled=$("settingsFromOverlay").disabled=command||agentMoving;$("start").disabled=command||finishing;$("restart").hidden=status!=="paused";$("restart").disabled=command||finishing;
      const titles={ready:"一场小小的晶体探险",paused:"先歇一会儿",won:"全部收集完成！",lost:"时间到了",abandoned:"来一场新挑战"};
      $("overlayTitle").textContent=titles[status]||"正在挑战";$("start").textContent=status==="paused"?"继续挑战":status==="ready"?"开始挑战":"再玩一次";
      $("progressNotice").textContent=status==="paused"?`${current.reason} · 已收集 ${count} / ${collectibles.length}，剩余 ${Math.ceil(current.limit-current.elapsed)} 秒。`:status==="won"?`本次用时 ${current.elapsed.toFixed(1)} 秒，成绩已记录。`:status==="lost"?`本次收集 ${count} / ${collectibles.length}，换个路线再试试。`:"沿着空隙探索，用跳跃越过低矮障碍。";
      $("message").textContent=state.savingError?`自动保存失败：${state.savingError}。请暂停后重试保存，关闭前不要清理房间。`:running?`还剩 ${collectibles.length-count} 枚晶体 · Esc 暂停`:(current?.reason||"准备就绪");
      $("totals").textContent=`开始 ${state.stats.started} 次 · 完成 ${state.stats.wins} 次 · 超时 ${state.stats.losses} 次 · 重新开始 ${state.stats.abandoned} 次${state.stats.bestSeconds===null?"":` · 最快 ${state.stats.bestSeconds.toFixed(1)} 秒`}`;
      $("history").replaceChildren();if(!state.history.length){const p=document.createElement("p");p.textContent="完成一次挑战后，成绩会显示在这里。";$("history").append(p);}for(const game of state.history){const p=document.createElement("p");p.textContent=`${new Date(game.startedAt).toLocaleString()} · ${{won:"完成",lost:"超时",abandoned:"重新开始"}[game.status]||game.status} · ${game.elapsed.toFixed(1)} 秒 · ${game.collected.length} 枚 · ${{easy:"轻松",normal:"标准",hard:"挑战"}[game.difficulty]}${game.reason?` · ${game.reason}`:""}`;$("history").append(p);}
    }
    async function exclusive(operation){if(command||agentMoving)throw Error("游戏正在处理其他操作，请稍后重试");command=true;refresh();try{return await operation();}finally{command=false;refresh();}}
    async function pause(reason="手动暂停"){pauseRequest=reason;const wasRunning=running;running=false;resetInput();needsRender=true;if(!wasRunning&&!command)return model.snapshot();try{return await model.pause(reason);}finally{refresh();}}
    async function startGame(restart=false){await exclusive(async()=>{pauseRequest="";if(restart||model.snapshot().current?.status!=="paused")await model.start(start,restart);else await model.resume();syncWorld();if(pauseRequest){await model.pause(pauseRequest);running=false;}else running=true;last=performance.now();saveTime=0;resetInput();scheduleFrame(true);});return gameInfo();}
    async function finish(won){if(finishing)return;running=false;finishing=true;resetInput();needsRender=true;try{await model.finish(won);tone(won?"win":"fail");}catch(error){showError(error);await model.pause("成绩保存失败，请检查存储后重试").catch(showError);}finally{finishing=false;refresh();}}
    async function configure(values){await pause("设置中");await model.configure(values);applyQuality();refresh();return gameInfo();}
    function gameInfo(){const state=model.snapshot();return {name:definition.name,genre:definition.genre,status:state.current?.status||"ready",persistent,settings:state.settings,stats:state.stats,current:state.current,savingError:state.savingError,controls:{forward:"减小 z",back:"增大 z",left:"减小 x",right:"增大 x",jump:"跳过低矮障碍",pause:"失焦或切换页面自动暂停"},arena:{width:arenaX,depth:arenaZ},targets:collectibles.map((item,index)=>({index,x:item.mesh.position.x,z:item.mesh.position.z,collected:item.collected})),obstacles:blocked.slice(0,blocked.length-collectibles.length)};}
    async function movePlayer(inputValue,context){if(!running)throw Error("先开始或继续挑战，再操控移动");if(command||agentMoving)throw Error("已有操作正在执行");const {direction,durationMs=500,jump=false}=inputValue;
      if(!["forward","back","left","right","idle"].includes(direction)||!Number.isInteger(durationMs)||durationMs<100||durationMs>2000||typeof jump!=="boolean")throw Error("移动方向或时长无效，时长为100–2000毫秒");
      agentMoving=true;const code={forward:"ArrowUp",back:"ArrowDown",left:"ArrowLeft",right:"ArrowRight"}[direction];if(code)input.setVirtual(code,true);jumpRequested=jump;const until=performance.now()+durationMs;
      try{while(performance.now()<until&&running){context.throwIfCancelled();await new Promise(resolve=>setTimeout(resolve,30));}context.throwIfCancelled();await model.flush();return gameInfo();}finally{if(code)input.setVirtual(code,false);jumpRequested=false;agentMoving=false;refresh();}}
    async function exportRecords(){await model.flush();const state=model.snapshot(),data=JSON.stringify({name:definition.name,exportedAt:new Date().toISOString(),settings:state.settings,stats:state.stats,recentRuns:state.history,current:state.current},null,2);const saved=await room.artifacts.put("晶体挑战成绩.json",data,{mimeType:"application/json"});return {summary:"已导出统计与最近20次成绩",artifact:saved};}
    async function register(){const ids=new Set((info.actions||[]).map(action=>action.id));const handlers={
      "get-game":()=>gameInfo(),"start-game":()=>startGame(),"pause-game":()=>pause("管家暂停"),"restart-game":()=>startGame(true),
      "set-settings":inputValue=>exclusive(()=>configure(inputValue)),"move-player":movePlayer,
      "list-runs":()=>({stats:model.snapshot().stats,runs:model.snapshot().history,retention:"保留最近20次明细，累计统计不受此限制"}),
      "clear-records":()=>exclusive(async()=>{await model.clearRecords();return {cleared:true};}),
      "export-records":async()=>{const result=await exportRecords();return {summary:result.summary,artifacts:[result.artifact.id]};}
    };for(const [name,handler] of Object.entries(handlers))if(ids.has(name))await room.actions.register(name,handler);}
    function guarded(operation){return async()=>{try{await operation();}catch(error){showError(error);}};}
    $("start").onclick=guarded(async()=>{await startGame();viewport.focus();void audio.resume().catch(()=>{});});$("pause").onclick=guarded(()=>pause());
    let confirmation;
    function confirm(title,text,operation){confirmation=operation;$("confirmTitle").textContent=title;$("confirmText").textContent=text;$("confirmDialog").showModal();}
    $("restart").onclick=guarded(async()=>{await pause();confirm("重新开始挑战？","当前收集进度将记为一次重新开始，已完成的成绩不受影响。",()=>startGame(true));});
    $("confirmCancel").onclick=()=>$("confirmDialog").close();$("confirmAccept").onclick=guarded(async()=>{if(command)return;$("confirmAccept").disabled=true;try{await confirmation?.();$("confirmDialog").close();}finally{$("confirmAccept").disabled=false;}});
    $("settingsButton").onclick=guarded(async()=>{await pause("设置与成绩");const state=model.snapshot();for(const key of ["difficulty","quality"])$(key).value=state.settings[key];for(const key of ["sound","motion"])$(key).checked=state.settings[key];$("settingsStatus").textContent="";$("settingsDialog").showModal();});
    $("settingsFromOverlay").onclick=$("settingsButton").onclick;
    $("closeSettings").onclick=()=>$("settingsDialog").close();$("settingsForm").onsubmit=event=>{event.preventDefault();void guarded(()=>exclusive(async()=>{await configure({difficulty:$("difficulty").value,quality:$("quality").value,sound:$("sound").checked,motion:$("motion").checked});$("settingsStatus").textContent="设置已保存，返回后点击继续挑战。";}))();};
    $("clearRecords").onclick=()=>confirm("清空成绩？","将清空累计统计与最近成绩，当前关卡进度保留。此操作无法撤销。",()=>exclusive(()=>model.clearRecords()));
    $("export").disabled=!persistent||!info.grantedPermissions?.files?.includes("export");$("export").onclick=guarded(()=>exclusive(async()=>{const result=await exportRecords(),bytes=await room.blobs.read(result.artifact.id),saved=await room.files.exportBinary("晶体挑战成绩.json",bytes.data);$("settingsStatus").textContent=saved?"成绩已导出":"已取消另存，结果仍保存在本房间，可由管家导出。";}));
    for(const button of document.querySelectorAll("[data-code]")){const code=button.dataset.code;button.addEventListener("pointerdown",event=>{event.preventDefault();if(!running)return;button.setPointerCapture?.(event.pointerId);if(code==="Space")jumpRequested=true;else input.setVirtual(code,true);});const release=()=>input.setVirtual(code,false);button.addEventListener("pointerup",release);button.addEventListener("pointercancel",release);button.addEventListener("lostpointercapture",release);}
    globalThis.addEventListener("blur",()=>{if(!agentMoving)void pause("切换了窗口，已自动暂停").catch(showError);});document.addEventListener("visibilitychange",()=>{if(document.hidden)void pause("房间已隐藏，已自动暂停").catch(showError);});
    document.addEventListener("keydown",event=>{if(event.code==="Escape"&&!$("settingsDialog").open&&!$("confirmDialog").open){event.preventDefault();void pause().catch(showError);}});
    function resize(){const width=Math.max(1,viewport.clientWidth),height=Math.max(1,viewport.clientHeight);renderer.setSize(width,height,false);camera.aspect=width/height;camera.updateProjectionMatrix();needsRender=true;}new ResizeObserver(resize).observe(viewport);
    renderer.domElement.addEventListener("webglcontextlost",event=>{event.preventDefault();void pause("显卡画面中断，已保留最近进度").catch(showError);$("fatal").hidden=false;$("fatal").textContent="显卡画面中断。请重载房间，继续已保存的挑战；也可调低画质。";});
    const target=new THREE.Vector3();let renderCount=0;
    function scheduleFrame(immediate=false){
      if(frameTimer)clearTimeout(frameId);else cancelAnimationFrame(frameId);
      frameTimer=document.hidden;
      frameId=frameTimer?setTimeout(()=>frame(performance.now()),immediate?0:running?32:500):requestAnimationFrame(frame);
    }
    function frame(now){scheduleFrame();const dt=Math.max(0,Math.min(.05,(now-last)/1000)),live=model.live();last=now;
      if(running&&!command){const current=live.current,x=input.axis("KeyA","KeyD")+input.axis("ArrowLeft","ArrowRight"),z=input.axis("KeyW","KeyS")+input.axis("ArrowUp","ArrowDown"),length=Math.max(1,Math.hypot(x,z)),velocity=playerBody.linvel();
        playerBody.setLinvel({x:x/length*definition.player.speed,y:velocity.y,z:z/length*definition.player.speed},true);const position=playerBody.translation();
        if((input.consume("Space")||jumpRequested)&&position.y<1.2&&Math.abs(velocity.y)<1.2){playerBody.setLinvel({x:x/length*definition.player.speed,y:definition.player.jumpForce,z:z/length*definition.player.speed},true);tone("jump");}jumpRequested=false;
        world.timestep=Math.max(.001,Math.min(dt,1/30));world.step();let next=playerBody.translation();if(next.y< -5){playerBody.setTranslation(start,true);playerBody.setLinvel({x:0,y:0,z:0},true);next=playerBody.translation();}playerMesh.position.set(next.x,next.y,next.z);
        for(const item of collectibles){if(item.collected)continue;if(live.settings.motion){item.mesh.rotation.y+=dt*2.4;item.mesh.position.y=.85+Math.sin(now*.003+item.phase)*.15;}if(Math.hypot(next.x-item.mesh.position.x,next.y-item.mesh.position.y,next.z-item.mesh.position.z)<1.1){item.collected=true;item.mesh.visible=false;tone("collect");}}
        model.progress({elapsed:current.elapsed+dt,position:{x:next.x,y:next.y,z:next.z},collected:collectibles.flatMap((item,index)=>item.collected?[index]:[])});
        const updated=model.live().current;if(updated.collected.length===collectibles.length)void finish(true);else if(updated.elapsed>=updated.limit)void finish(false);
        if(now-saveTime>1000&&!autoSaving){saveTime=now;autoSaving=true;flushPromise=model.flush().catch(showError).finally(()=>autoSaving=false);}needsRender=true;refreshHud();
      }
      if(needsRender&&(!document.hidden||renderCount===0)){const p=playerBody.translation();target.set(p.x+8,p.y+8.5,p.z+11);if(live.settings.motion&&running)camera.position.lerp(target,.09);else camera.position.copy(target);camera.lookAt(p.x,p.y,p.z);renderer.render(scene,camera);renderCount++;needsRender=running;}
      document.documentElement.dataset.gameFrames=String(renderCount);
    }
    function refreshHud(){const current=model.live().current;if(!model.live().savingError){const text=`还剩 ${collectibles.length-current.collected.length} 枚晶体 · Esc 暂停`;if($("message").textContent!==text)$("message").textContent=text;}$("score").textContent=`${current.collected.length} / ${collectibles.length}`;$("time").textContent=String(Math.ceil(Math.max(0,current.limit-current.elapsed)));}
    syncWorld();applyQuality();refresh();await register();$("settingsButton").disabled=false;document.documentElement.dataset.roomReady="true";scheduleFrame(true);
    globalThis.addEventListener("beforeunload",()=>{running=false;if(frameTimer)clearTimeout(frameId);else cancelAnimationFrame(frameId);input.dispose();audio.dispose();renderer.dispose();world.free();},{once:true});
  }
  boot().catch(error=>{document.documentElement.dataset.roomError=error.message;$("fatal").hidden=false;$("fatal").textContent="3D 房间启动失败："+error.message+"。请检查设备是否支持 WebGL，并尝试重载房间。";});
})();
