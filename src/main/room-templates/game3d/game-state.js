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
