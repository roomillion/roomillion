"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const Core = require("../examples/ai-debate/app/debate-core.js");
const { RoomStore } = require("../src/main/room-store.cjs"), { RoomDatabaseService } = require("../src/main/database.cjs");
const config = () => ({ positive: { type: "ai", profileId: "positive", label: "正方原模型", model: "p" }, negative: { type: "ai", profileId: "negative", label: "反方原模型", model: "n" }, judge: { type: "ai", profileId: "judge", label: "原裁判", model: "j" } });
const input = () => ({ topic: "学校是否需要更多户外课程", maxTurns: 2, speechLength: 200, config: config() });
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "debate-refine-")), store = await new RoomStore(root).init();
  const room = await store.installPackage(path.resolve(__dirname, "../resources/examples/ai-debate.room"), { source: "builtin" }), service = await new RoomDatabaseService(store).init();
  const db = { query: (sql, values) => service.query(room.id, sql, values), run: (sql, values) => service.run(room.id, sql, values) }, storage = { get: key => service.storageGet(room.id,key), set: (key,value) => service.storageSet(room.id,key,value) }, options = { db, storage }, model = await Core.create(options).init();
  t.after(async () => { await service.closeAll(); assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^debate-refine-/); await fs.rm(root, { recursive: true, force: true }); });
  return { model, options, db };
}
test("a saved speech and its progress are one SQLite transaction and failed progress writes roll back the speech", async t => {
  const { model, db } = await fixture(t), row = await model.create(input());
  await db.run("CREATE TRIGGER test_progress_failure BEFORE UPDATE OF turn_count ON debates BEGIN SELECT RAISE(ABORT,'simulated disk failure'); END");
  await assert.rejects(model.append(row.id,0,"positive","未能保存"), /simulated disk failure/);
  assert.equal((await model.get(row.id)).messages.length,0); assert.equal((await model.get(row.id)).turnCount,0);
  await db.run("DROP TRIGGER test_progress_failure"); const saved = await model.append(row.id,0,"positive","已保存"); assert.equal(saved.turnCount,1); assert.equal(saved.currentTurn,"negative");
  assert.equal((await db.query("SELECT turn_count FROM debates WHERE id=?",[row.id]))[0].turn_count,1);
});
test("simultaneous human submissions and replayed judge responses cannot duplicate turns", async t => {
  const { model, options } = await fixture(t), settings=input();settings.config.positive={type:"human"};const row=await model.create(settings);
  const otherWriter = Core.create(options);
  const results=await Promise.allSettled([model.append(row.id,0,"human-positive","用户观点"),otherWriter.append(row.id,0,"human-positive","重复点击")]); assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  await assert.rejects(model.append(row.id,1,"judge","提前评审"), /进度/);
  await model.append(row.id,1,"skip-negative","反方跳过");const final=await model.append(row.id,2,"judge","平局");assert.equal(final.status,"finished");assert.equal(final.turnCount,2);
  await assert.rejects(model.append(row.id,2,"judge","重复评审"), /进度/);assert.equal((await model.get(row.id)).messages.length,3);
});
test("legacy split writes and interrupted judging recover from actual saved messages without replay", async t => {
  const { model, options, db } = await fixture(t), row=await model.create(input()); await model.append(row.id,0,"positive","旧发言");
  await db.run("UPDATE debates SET turn_count=0,current_turn='positive',status='running' WHERE id=?",[row.id]);
  let restored=await Core.create(options).init(), saved=await restored.get(row.id); assert.equal(saved.turnCount,1);assert.equal(saved.currentTurn,"negative");assert.equal(saved.status,"paused");assert.match(saved.error,/中断/);
  await restored.append(row.id,1,"negative","反方");await restored.append(row.id,2,"judge","裁判已保存");await db.run("UPDATE debates SET status='judging',completed_at=NULL WHERE id=?",[row.id]);
  restored=await Core.create(options).init();saved=await restored.get(row.id);assert.equal(saved.status,"finished");assert.ok(saved.completedAt);assert.equal(saved.messages.filter(m=>m.role==="judge").length,1);
});
test("model snapshots survive later choices and replacements do not rewrite previous speaker attribution", async t => {
  const { model }=await fixture(t), row=await model.create(input());await model.append(row.id,0,"positive","原观点",{profileId:"positive",model:"p",label:"正方原模型"});await model.status(row.id,"paused");
  const next=config();next.positive={type:"ai",profileId:"replacement",label:"替代正方",model:"p2"};await model.replaceModels(row.id,next);
  const saved=await model.get(row.id);assert.equal(saved.config.positive.profileId,"replacement");assert.equal(saved.initialConfig.positive.profileId,"positive");assert.equal(saved.messages[0].profileId,"positive");assert.equal(saved.messages[0].label,"正方原模型");
  next.positive.type="human";await assert.rejects(model.replaceModels(row.id,next),/不能改变/);await model.status(row.id,"running");await assert.rejects(model.replaceModels(row.id,config()),/暂停/);
});
test("unfinished streaming drafts persist honestly, stale saves cannot overwrite the next completed turn", async t => {
  const { model, options }=await fixture(t), row=await model.create(input());await model.saveDraft(row.id,0,"positive","部分发言");await model.status(row.id,"paused","网络断开");
  const restored=await Core.create(options).init();assert.equal((await restored.get(row.id)).draft.content,"部分发言");assert.equal((await restored.get(row.id)).turnCount,0);
  const draft=await restored.readMessage(row.id,{section:"draft"});assert.equal(draft.complete,false);assert.equal(draft.content,"部分发言");
  await restored.append(row.id,0,"positive","重试后的完整发言");await restored.saveDraft(row.id,0,"positive","旧异步写入");assert.equal((await restored.get(row.id)).draft,null);
  await restored.append(row.id,1,"negative","反方");await restored.append(row.id,2,"judge","结论");await restored.saveDraft(row.id,2,"judge","过期草稿");assert.equal((await restored.get(row.id)).draft,null);
});
test("long complete messages remain available through bounded tool summaries and character pages", async t => {
  const { model }=await fixture(t), settings=input();settings.maxTurns=10;const row=await model.create(settings), long="完整论点".repeat(5000);
  await model.append(row.id,0,"system","开始");for(let i=0;i<10;i++)await model.append(row.id,i,i%2?"negative":"positive",long);await model.append(row.id,10,"judge","裁判");
  const first=await model.summary(row.id);assert.equal(first.messages.length,10);assert.equal(first.totalMessages,12);assert.equal(first.nextMessageOffset,10);assert.ok(JSON.stringify(first).length<24000);
  assert.equal(first.messages[1].characters,long.length);assert.equal(first.messages[1].content.length,1000);let read="",offset=0;for(;;){const part=await model.readMessage(row.id,{sequence:2,offset});read+=part.content;if(part.nextOffset===null)break;offset=part.nextOffset;}assert.equal(read,long);
  assert.equal((await model.summary(row.id,{messageOffset:10})).messages.length,2);await assert.rejects(model.readMessage(row.id,{sequence:999}),/不存在/);await assert.rejects(model.readMessage(row.id,{sequence:2,limit:16001}),/无效/);
  const escaped="\u0000".repeat(16000), partial=Core.chunk(escaped,{limit:16000});assert.ok(JSON.stringify(partial).length<20000);assert.equal(partial.nextOffset,partial.content.length);assert.equal(partial.content+Core.chunk(escaped,{offset:partial.nextOffset,limit:16000}).content,escaped.slice(0,partial.content.length*2));
});
test("search and history pagination retain all records, deleting a record atomically deletes its messages", async t => {
  const { model, db }=await fixture(t);for(let i=0;i<24;i++){const row=await model.create({...input(),topic:i===23?"特殊 % ' OR 1=1 --":`历史${i}`});await model.append(row.id,0,"system","记录");}
  const first=await model.list({limit:12});assert.equal(first.total,24);assert.equal(first.nextOffset,12);assert.equal((await model.list({offset:12,limit:12})).rows.length,12);
  const found=await model.list({query:"' OR 1=1 --"});assert.equal(found.total,1);const id=found.rows[0].id;await model.remove(id);assert.equal((await db.query("SELECT COUNT(*) n FROM debate_messages WHERE debate_id=?",[id]))[0].n,0);await assert.rejects(model.get(id),/不存在/);
  await assert.rejects(model.list({limit:0}),/无效/);await assert.rejects(model.create({...input(),maxTurns:3}),/无效/);await assert.rejects(model.append(1,0,"constructor","错误"),/角色/);
});
