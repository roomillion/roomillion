(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(); else root.DebateCore = factory();
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";
  const labels = { positive: "正方", negative: "反方", "human-positive": "正方 · 人类", "human-negative": "反方 · 人类", "skip-positive": "正方 · 跳过", "skip-negative": "反方 · 跳过", judge: "裁判", system: "系统" };
  const turnRoles = ["positive", "negative", "human-positive", "human-negative", "skip-positive", "skip-negative"];
  const integer = (value, low, high, label) => { if (!Number.isSafeInteger(value) || value < low || value > high) throw Error(`${label}无效`); return value; };
  function text(value, label, maximum) { if (typeof value !== "string" || !value.trim() || (maximum && value.length > maximum)) throw Error(`${label}不能为空${maximum ? `，最多${maximum}字` : ""}`); return value.trim(); }
  function chunk(value, input = {}) { const offset = integer(input.offset ?? 0, 0, Number.MAX_SAFE_INTEGER, "正文偏移"), limit = integer(input.limit ?? 8000, 1, 16000, "读取字数"); let end=Math.min(value.length,offset+limit);if(JSON.stringify(value.slice(offset,end)).length>18000){let low=offset,high=end;while(low<high){const mid=Math.ceil((low+high)/2);if(JSON.stringify(value.slice(offset,mid)).length<=18000)low=mid;else high=mid-1;}end=low;}return { content: value.slice(offset,end), characters: value.length, nextOffset: end < value.length ? end : null }; }
  function config(value) {
    if (!value || typeof value !== "object") throw Error("辩手配置无效"); const output = {};
    for (const role of ["positive", "negative", "judge"]) { const source = value[role]; if (!source || !["ai", "human"].includes(source.type) || (role === "judge" && source.type !== "ai")) throw Error("辩手类型无效"); output[role] = { type: source.type, profileId: source.type === "human" ? null : text(source.profileId, "模型配置ID", 200), label: typeof source.label === "string" ? source.label.slice(0, 200) : "", model: typeof source.model === "string" ? source.model.slice(0, 200) : "" }; }
    return output;
  }
  function create({ db, storage, now = () => new Date().toISOString() }) {
    let queue = Promise.resolve(); const serial = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
    const rowConfig = (row,messages=[]) => { const saved = JSON.parse(row.config_json || "{}"); if (saved.positive && saved.negative && saved.judge) return saved; const result={ positive: { type: row.positive_type, profileId: row.positive_profile_id }, negative: { type: row.negative_type, profileId: row.negative_profile_id }, judge: { type: "ai", profileId: row.judge_profile_id } };for(const role of ["positive","negative","judge"]){const message=messages.find(m=>m.role===role&&m.profile_id===result[role].profileId);if(message)Object.assign(result[role],{model:message.model||"",label:message.model_label||""});}return result; };
    async function get(id) {
      if (id !== undefined) integer(id, 1, Number.MAX_SAFE_INTEGER, "辩论编号");
      const row = (await db.query(id === undefined ? "SELECT * FROM debates ORDER BY id DESC LIMIT 1" : "SELECT * FROM debates WHERE id=?", id === undefined ? [] : [id]))[0];
      if (!row) { if (id !== undefined) throw Error("辩论记录不存在"); return null; }
      const messages = await db.query("SELECT * FROM debate_messages WHERE debate_id=? ORDER BY sequence ASC,id ASC", [row.id]);
      return { id: row.id, topic: row.topic, status: row.status, turnCount: Number(row.turn_count), maxTurns: Number(row.max_turns), speechLength: Number(row.speech_length), currentTurn: row.current_turn, createdAt: row.created_at, completedAt: row.completed_at, error: row.last_error || "", config: rowConfig(row,messages), initialConfig: row.initial_config_json && row.initial_config_json!=="{}" ? JSON.parse(row.initial_config_json) : null, draft: JSON.parse(row.draft_json || "null"), messages: messages.map(m => ({ id: m.id, sequence: m.sequence, role: m.role, content: m.content, model: m.model, label: m.model_label || "", profileId: m.profile_id, durationMs: m.duration_ms, createdAt: m.created_at })) };
    }
    const api = {
      async init() {
        await db.run("CREATE TABLE IF NOT EXISTS debates(id INTEGER PRIMARY KEY AUTOINCREMENT,topic TEXT NOT NULL,status TEXT NOT NULL,max_turns INTEGER NOT NULL,speech_length INTEGER NOT NULL,positive_type TEXT NOT NULL,negative_type TEXT NOT NULL,positive_profile_id TEXT,negative_profile_id TEXT,judge_profile_id TEXT NOT NULL,current_turn TEXT NOT NULL,turn_count INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,completed_at TEXT)");
        await db.run("CREATE TABLE IF NOT EXISTS debate_messages(id INTEGER PRIMARY KEY AUTOINCREMENT,debate_id INTEGER NOT NULL,sequence INTEGER NOT NULL,role TEXT NOT NULL,content TEXT NOT NULL,model TEXT,profile_id TEXT,duration_ms INTEGER,created_at TEXT NOT NULL)");
        for (const [table, fields] of [["debates", { config_json: "TEXT NOT NULL DEFAULT '{}'", initial_config_json: "TEXT NOT NULL DEFAULT '{}'", last_error: "TEXT NOT NULL DEFAULT ''", draft_json: "TEXT NOT NULL DEFAULT 'null'" }], ["debate_messages", { model_label: "TEXT NOT NULL DEFAULT ''", counts_turn: "INTEGER NOT NULL DEFAULT 0", turn_role: "TEXT" }]]) {
          const columns = await db.query(`PRAGMA table_info(${table})`); for (const [key, type] of Object.entries(fields)) if (!columns.some(c => c.name === key)) await db.run(`ALTER TABLE ${table} ADD COLUMN ${key} ${type}`);
        }
        await db.run("CREATE INDEX IF NOT EXISTS debate_message_order ON debate_messages(debate_id,sequence,id)");
        await db.run("UPDATE debate_messages SET counts_turn=1,turn_role=CASE WHEN role IN ('positive','human-positive','skip-positive') OR (role='system' AND content='正方人类辩手跳过了本轮发言。') THEN 'positive' ELSE 'negative' END WHERE role IN ('positive','negative','human-positive','human-negative','skip-positive','skip-negative') OR (role='system' AND content IN ('正方人类辩手跳过了本轮发言。','反方人类辩手跳过了本轮发言。'))");
        // Recover legacy writes that saved a speech but not its separate progress update.
        await db.run("UPDATE debates SET turn_count=(SELECT COUNT(*) FROM debate_messages WHERE debate_id=debates.id AND counts_turn=1)");
        await db.run("UPDATE debates SET current_turn=CASE WHEN (SELECT turn_role FROM debate_messages WHERE debate_id=debates.id AND counts_turn=1 ORDER BY sequence DESC,id DESC LIMIT 1)='positive' THEN 'negative' ELSE 'positive' END");
        await db.run("UPDATE debates SET status='paused',last_error='上次执行中断；已保留完成的发言，可继续当前场次。' WHERE status IN ('running','judging')");
        await db.run("UPDATE debates SET status='finished',completed_at=COALESCE(completed_at,(SELECT created_at FROM debate_messages WHERE debate_id=debates.id AND role='judge' ORDER BY sequence DESC LIMIT 1)),draft_json='null' WHERE EXISTS(SELECT 1 FROM debate_messages WHERE debate_id=debates.id AND role='judge')");
        await db.run("UPDATE debates SET status='paused',last_error='裁判结论未保存，请继续评审。' WHERE status='finished' AND NOT EXISTS(SELECT 1 FROM debate_messages WHERE debate_id=debates.id AND role='judge')");
        // SQLite executes each trigger inside the inserting statement's transaction
        // on both desktop and Android: speech + progress cannot split on a crash.
        await db.run("CREATE TRIGGER IF NOT EXISTS debate_commit_message AFTER INSERT ON debate_messages BEGIN UPDATE debates SET turn_count=turn_count+NEW.counts_turn,current_turn=CASE WHEN NEW.counts_turn=1 THEN CASE WHEN NEW.turn_role='positive' THEN 'negative' ELSE 'positive' END ELSE current_turn END,status=CASE WHEN NEW.role='judge' THEN 'finished' ELSE status END,completed_at=CASE WHEN NEW.role='judge' THEN NEW.created_at ELSE completed_at END,draft_json=CASE WHEN NEW.counts_turn=1 OR NEW.role='judge' THEN 'null' ELSE draft_json END,last_error=CASE WHEN NEW.counts_turn=1 OR NEW.role='judge' THEN '' ELSE last_error END WHERE id=NEW.debate_id; END");
        await db.run("CREATE TRIGGER IF NOT EXISTS debate_remove_messages BEFORE DELETE ON debates BEGIN DELETE FROM debate_messages WHERE debate_id=OLD.id; END");
        return api;
      },
      get: async id => { await queue; return get(id); },
      create: input => serial(async () => {
        const topic = text(input.topic, "辩题", 600), selected = config(input.config);
        if (![2,4,6,8,10].includes(input.maxTurns) || ![200,350,500,700].includes(input.speechLength)) throw Error("发言次数或篇幅无效");
        const result = await db.run("INSERT INTO debates(topic,status,max_turns,speech_length,positive_type,negative_type,positive_profile_id,negative_profile_id,judge_profile_id,current_turn,turn_count,created_at,config_json,initial_config_json) VALUES(?,'running',?,?,?,?,?,?,?,'positive',0,?,?,?)", [topic,input.maxTurns,input.speechLength,selected.positive.type,selected.negative.type,selected.positive.profileId,selected.negative.profileId,selected.judge.profileId,now(),JSON.stringify(selected),JSON.stringify(selected)]);
        await storage.set("debate-active", result.lastInsertId); return get(result.lastInsertId);
      }),
      append: (id, expectedTurn, role, content, meta = {}) => serial(async () => {
        const current = await get(id); integer(expectedTurn,0,10,"发言进度"); if (!Object.prototype.hasOwnProperty.call(labels,role)) throw Error("发言角色无效"); content = text(content,"发言");
        const counts = turnRoles.includes(role) ? 1 : 0, side = counts ? (role.endsWith("positive") ? "positive" : "negative") : null;
        if (current.turnCount !== expectedTurn || current.status === "finished" || (counts && (current.currentTurn !== side || current.turnCount >= current.maxTurns)) || (role === "judge" && current.turnCount < current.maxTurns)) throw Error("发言进度已改变，请重新读取当前记录，不要重复提交");
        const result = await db.run("INSERT INTO debate_messages(debate_id,sequence,role,content,model,profile_id,duration_ms,created_at,model_label,counts_turn,turn_role) SELECT ?,COALESCE((SELECT MAX(sequence) FROM debate_messages WHERE debate_id=?),0)+1,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM debates WHERE id=? AND turn_count=? AND status<>'finished')", [id,id,role,content,meta.model||null,meta.profileId||null,meta.durationMs||null,now(),meta.label||"",counts,side,id,expectedTurn]);
        if (!result.changes) throw Error("发言未保存，请重新读取进度后重试"); return get(id);
      }),
      status: (id,status,error="") => serial(async () => { if (!["running","waiting","paused","judging","finished"].includes(status)) throw Error("辩论状态无效"); const current = await get(id); if (current.status === "finished") return current; if (status === "finished") throw Error("保存裁判结论后才能完成辩论"); await db.run("UPDATE debates SET status=?,last_error=? WHERE id=?",[status,String(error).slice(0,2000),id]); return get(id); }),
      replaceModels: (id,value) => serial(async () => { const current = await get(id); if (!["paused","waiting"].includes(current.status)) throw Error("暂停或等待人工时才能更换模型"); const next=config(value); for(const role of ["positive","negative"]) if(next[role].type!==current.config[role].type) throw Error("已有场次不能改变辩手类型，请新开一场"); await db.run("UPDATE debates SET config_json=?,positive_profile_id=?,negative_profile_id=?,judge_profile_id=? WHERE id=?",[JSON.stringify(next),next.positive.profileId,next.negative.profileId,next.judge.profileId,id]); return get(id); }),
      saveDraft: (id,expectedTurn,role,content) => serial(async () => { if (!Object.prototype.hasOwnProperty.call(labels,role) || typeof content!=="string") throw Error("发言草稿无效"); await db.run("UPDATE debates SET draft_json=? WHERE id=? AND turn_count=? AND status<>'finished'",[JSON.stringify({role,content,updatedAt:now()}),id,expectedTurn]); }),
      async list(input={}) { await queue; const {query="",status="all",offset=0,limit=20}=input; if(typeof query!=="string"||query.length>200||!["all","paused","waiting","finished","running","judging"].includes(status)) throw Error("历史筛选无效"); integer(offset,0,Number.MAX_SAFE_INTEGER,"历史偏移");integer(limit,1,50,"返回条数");const where=" WHERE (?='all' OR status=?) AND instr(lower(topic),lower(?))>0",params=[status,status,query];const total=(await db.query("SELECT COUNT(*) total FROM debates"+where,params))[0].total, rows=await db.query("SELECT id,topic,status,turn_count,max_turns,created_at,last_error FROM debates"+where+" ORDER BY id DESC LIMIT ? OFFSET ?",[...params,limit,offset]); let budget=0;const bounded=[];for(const row of rows){const size=JSON.stringify(row).length;if(bounded.length&&budget+size>12000)break;bounded.push(row);budget+=size;}return {rows:bounded,total,nextOffset:offset+bounded.length<total?offset+bounded.length:null}; },
      async summary(id,input={}) {
        const value=await api.get(id);if(!value)return null;
        const offset=integer(input.messageOffset??0,0,Number.MAX_SAFE_INTEGER,"发言偏移"),limit=integer(input.messageLimit??10,1,10,"发言条数"),messages=[];
        const result={...value,messages,totalMessages:value.messages.length,nextMessageOffset:null,draft:value.draft?{...value.draft,...chunk(value.draft.content,{limit:1000})}:null};
        for(const message of value.messages.slice(offset,offset+limit)){const preview={...message,...chunk(message.content,{limit:1000})};messages.push(preview);if(messages.length>1&&JSON.stringify(result).length>18000){messages.pop();break;}}
        result.nextMessageOffset=offset+messages.length<value.messages.length?offset+messages.length:null;return result;
      },
      async readMessage(id,input) {integer(id,1,Number.MAX_SAFE_INTEGER,"辩论编号");if(input.section!==undefined&&!["message","draft"].includes(input.section))throw Error("读取区段无效");const value=await api.get(id); if(input.section==="draft"){ if(!value.draft)throw Error("没有未完成草稿");return {debateId:id,...value.draft,...chunk(value.draft.content,input),complete:false}; } const sequence=integer(input.sequence,1,Number.MAX_SAFE_INTEGER,"发言序号"),message=value.messages.find(m=>m.sequence===sequence);if(!message)throw Error("发言不存在");return {debateId:id,...message,...chunk(message.content,input),complete:true};},
      remove: id => serial(async()=>{await get(id);await db.run("DELETE FROM debates WHERE id=?",[id]);return {removed:id};}),
      active: () => storage.get("debate-active"), select: id => storage.set("debate-active",id)
    }; return api;
  }
  return {create,chunk,config,labels};
});
