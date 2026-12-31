import { rowsOf, type ToolModule } from "../types.ts";

// tasks (tasktools.ts): the conversation's own task list, promises and waiting-on items, in its assistant.db. All of it is the conversation's OWN data, so nothing is asked: an add or a change is a
// journal line and a row in the item's history, never an approval. An unattended run (a look, the mail handler) has the same tools: its changes are
// attributed to "assistant (look)", it adds at most 10 items a day (the store), and each change is journalled and undone with reopen. Nothing here deletes.
// `task_page` posts or replaces the secret link of the list's web page (pageserver.ts). It has its own provider, so the journal never quotes its reply: the reply holds the link.
const tasks = rowsOf("mcp__tasks__", "tasks", "tasks");
const TASK_WRITES = "update_task complete_task drop_task snooze_task";
export const tasksModule: ToolModule = {
  name: "tasks",
  connection: {
    kind: "in-process",
    name: "tasks",
    // A conversation to keep the list in: every run of the owner's, a group's or a friend's conversation has its own.
    when: (ctx) => !!ctx.key && ctx.offers("mcp__tasks__add_task"),
  },
  rows: [...tasks("read", "list_tasks"), ...tasks("task-add", "add_task"), ...tasks("task-write", TASK_WRITES), ...rowsOf("mcp__tasks__", "taskpage", "tasks")("task-page", "task_page")],
  free: true,
};
