"use strict";
const string = description => ({ type: "string", description });
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const scheduleTools = [
  { name: "list_schedules", description: "查看工作台全部定时任务、启停状态、下次时间及最近执行记录。", parameters: object({}) },
  { name: "create_schedule", description: "保存用户要求的定时任务。支持一次、间隔分钟、每天或每周；到时运行助手需求，或指定房间已声明的 action。返回计划不代表已经执行。当前设备必须保持工作台运行，安卓后台可能延迟；错过多次只补一次。", parameters: object({
    title: string("简短任务名称"),
    rule: { type: "object", description: '时间规则：{kind:"once",at:"2026-10-22T09:00:00+08:00"}；{kind:"interval",minutes:60,startAt?:带时区ISO时间}；{kind:"daily",time:"09:00",timezone:"Asia/Shanghai"}；{kind:"weekly",time:"09:00",timezone:"Asia/Shanghai",days:[1,3,5]}，1=周一、7=周日。', additionalProperties: true },
    target: { type: "object", description: '执行内容：{type:"assistant",prompt:"需要完成的完整需求",profileId?:已配置模型ID}，或 {type:"room",roomId,actionId,input:{...}}。先检查房间 action 和参数。每次助手执行使用独立会话；不要依赖当前对话的省略信息、临时附件或文件句柄。', additionalProperties: true },
    enabled: { type: "boolean", description: "默认启用；false 为先保存暂不执行" }
  }, ["title", "rule", "target"]) },
  { name: "update_schedule", description: "修改定时任务，可用 changes.enabled=false 暂停，true 重新启用。修改前先查询任务；正在执行时先停止再改内容或时间。", parameters: object({ id: string("定时任务 ID"), changes: { type: "object", description: "可修改 title、rule、target、enabled，结构与 create_schedule 相同", additionalProperties: true } }, ["id", "changes"]) },
  { name: "remove_schedule", description: "删除一个定时任务；正在执行时先 cancel_schedule。", parameters: object({ id: string("定时任务 ID") }, ["id"]) },
  { name: "run_schedule_now", description: "立即执行一个已保存任务用于测试；不会同时重复执行同一个任务。", parameters: object({ id: string("定时任务 ID") }, ["id"]) },
  { name: "cancel_schedule", description: "停止当前一次执行并暂停后续定时触发，已完成的写入不会回滚。", parameters: object({ id: string("定时任务 ID") }, ["id"]) }
];
async function scheduleTool(scheduler, name, args, key) {
  if (!scheduler) throw new Error("定时任务服务尚未初始化");
  if (name === "list_schedules") return scheduler.list("workbench");
  if (name === "create_schedule") return scheduler.create("workbench", args, key);
  if (name === "update_schedule") return scheduler.update("workbench", args.id, args.changes);
  if (name === "remove_schedule") return scheduler.remove("workbench", args.id);
  if (name === "run_schedule_now") return scheduler.runNow("workbench", args.id);
  if (name === "cancel_schedule") return scheduler.cancel("workbench", args.id);
  throw new Error("不支持的定时任务工具");
}
module.exports = { scheduleTools, scheduleTool };
